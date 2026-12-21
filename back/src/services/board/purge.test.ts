import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createServer, type AddressInfo } from "node:net";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";

/**
 * DELETING A CARD MUST ERASE THE CARD — the fear this file exists to answer: "eu deleto, ele
 * desaparece da UI, mas os arquivos continuam no servidor e o chat continua no banco".
 *
 * What is pinned here:
 *  - every per-card artifact that vibehub writes is named and deleted: the native chat history, the
 *    provenance log, the interrupted-turn marker, the queued (never delivered) messages, and, in
 *    the runner, the worktree/branch/uploads/browser-profile/gh-token/transcripts;
 *  - the ORDER: every process that could still write is killed, then the card leaves the board (so
 *    an upload or a message in flight can no longer be authorized), and only then are bytes erased;
 *  - a step that FAILS (runner down) does not stop the others, is reported, and is collected later
 *    by the orphan sweep;
 *  - after the purge there is no old address that brings anything back (upload read/write, chat).
 *
 * The board and the data dir are REAL (temp dir); the host executor is mocked — this is about what
 * vibehub does, not about what docker does with it.
 */

const CONTAINER = "vibehub-runner";

vi.mock("../../runtime/host.js", async (orig) => ({
  ...(await orig<typeof import("../../runtime/host.js")>()),
  hostExecutor: vi.fn(),
}));
vi.mock("../github/client.js", () => ({ gitAuthHeaderFor: vi.fn(), tokenFor: vi.fn() }));
// Pass-through, so a test can hand a new card an id whose hashed browser slot collides on purpose.
vi.mock("node:crypto", async (orig) => {
  const actual = await orig<typeof import("node:crypto")>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

let dir = "";
let runScript: ReturnType<typeof vi.fn>;
let reg: typeof import("./registry.js");
let ws: typeof import("./workspace.js");
let purge: typeof import("./purge.js");
let history: typeof import("../sdk/history.js");
let provenance: typeof import("../chat/provenance.js");
let inflight: typeof import("../sdk/inflight.js");
let outbox: typeof import("./outbox.js");
let catalog: typeof import("../sdk/catalog.js");
let lastContext: typeof import("../sdk/lastContext.js");

async function fresh() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "test-key";
  env.config.publicUrl = "http://vibehub:3010";
  env.config.runner.container = CONTAINER;
  const host = await import("../../runtime/host.js");
  runScript = vi.fn(async () => ({ stdout: "", stderr: "" }));
  (host.hostExecutor as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    kind: "local",
    label: "this machine",
    runScript,
    scriptArgs: vi.fn(() => ["bash", "-s"]),
  });
  reg = await import("./registry.js");
  ws = await import("./workspace.js");
  purge = await import("./purge.js");
  history = await import("../sdk/history.js");
  provenance = await import("../chat/provenance.js");
  inflight = await import("../sdk/inflight.js");
  outbox = await import("./outbox.js");
  catalog = await import("../sdk/catalog.js");
  lastContext = await import("../sdk/lastContext.js");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-purge-"));
  await fresh();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const scripts = (): string[] => runScript.mock.calls.map((c) => String(c[0]));
const allScripts = (): string => scripts().join("\n");

const OWN_STATUS_URL = "http://vibehub:3010/api/runner/status";

function spawnCardProcess(cardId: string, ownerStatusUrl: string): void {
  const child = spawn("sleep", ["30"], {
    env: { ...process.env, VIBEHUB_CARD_ID: cardId, VIBEHUB_STATUS_URL: ownerStatusUrl },
    stdio: "ignore",
  });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
}

async function listRunnerOrphans(): Promise<import("./purge.js").OrphanEntry[]> {
  const listing = execFileSync("bash", ["-c", purge.buildOrphanListScript(CONTAINER, OWN_STATUS_URL)], {
    encoding: "utf8",
    env: { ...process.env, PATH: await pathWithFakeDocker() },
  });
  return purge.parseOrphanListing(listing);
}

async function seed() {
  const project = await reg.createProject({
    name: "erp-aux",
    repoFullName: "acme/erp-aux",
    cloneUrl: "https://github.com/acme/erp-aux.git",
  });
  const card = await reg.createCard({ projectId: project.id, title: "Deletar card" });
  return { project, card };
}

/** Gives the card the full set of things a worked-on card accumulates. */
async function fillCard(cardId: string): Promise<void> {
  await history.appendHistory(cardId, { type: "user", text: "segredo do chat", at: 1 });
  await history.appendHistory(cardId, { type: "assistant_text", text: "resposta", at: 2 });
  await provenance.recordOrigin(cardId, "segredo do chat", { kind: "owner", name: "cesar" }, 1);
  await inflight.writeInflightMarker(cardId, { startedAt: 1, preview: "segredo do chat", attempts: 0 });
  await outbox.queueMessage(cardId, "mensagem que nunca foi entregue");
  await catalog.writeCardCatalog(cardId, { type: "catalog", commands: [{ name: "deploy-interno" }] } as never);
  await lastContext.saveLastContext(cardId, { sessionId: "s-1", info: { usedTokens: 84_000, maxTokens: 200_000, percent: 42 } });
}

const dataFiles = async (sub: string): Promise<string[]> => {
  try {
    return await readdir(join(dir, sub));
  } catch {
    return [];
  }
};

describe("purgeCard — the card and everything that belonged to it", () => {
  it("an unknown card is null (the route's 404), and nothing is touched", async () => {
    expect(await purge.purgeCard("de4db33f-0000-0000-0000-000000000000")).toBeNull();
    expect(runScript).not.toHaveBeenCalled();
  });

  it("erases the conversation, the provenance, the marker and the queued messages", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    // Everything is really there before the delete.
    expect(await history.readHistory(card.id)).toHaveLength(2);
    expect(await inflight.readInflightMarker(card.id)).not.toBeNull();
    expect(await outbox.pendingMessages(card.id)).toHaveLength(1);
    expect(await catalog.readCardCatalog(card.id)).not.toBeNull();
    expect(await lastContext.readLastContext(card.id)).not.toBeNull();

    const report = await purge.purgeCard(card.id, "cesar");

    expect(report?.incomplete).toEqual([]);
    expect(await reg.getCard(card.id)).toBeUndefined();
    expect(await history.readHistory(card.id)).toEqual([]);
    expect(await inflight.readInflightMarker(card.id)).toBeNull();
    expect(await outbox.pendingMessages(card.id)).toEqual([]);
    // Not "empty" — GONE. A file left behind with zero bytes is still a file naming a card.
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([]);
    expect(await dataFiles(provenance.PROVENANCE_DIR)).toEqual([]);
    expect(await dataFiles(inflight.SDK_INFLIGHT_DIR)).toEqual([]);
    // The "/" menu the card's driver announced: its skills and commands, keyed by the card id.
    expect(await dataFiles(catalog.SDK_CATALOG_DIR)).toEqual([]);
    expect(await dataFiles(lastContext.SDK_CONTEXT_DIR)).toEqual([]);
  });

  it("apaga as etapas da aba Agentes do card e esquece a etapa viva dele; as de outro card ficam", async () => {
    const { project, card } = await seed();
    const other = await reg.createCard({ projectId: project.id, title: "Outro card" });
    const { workStepStore } = await import("../review/workStep.store.js");
    const { workStepTrackerService } = await import("../review/workStepTracker.service.js");
    await workStepTrackerService.setAuthorFixingRound(card.id, { id: "rev-1", round: 1 });
    await workStepTrackerService.observeEvent(card.id, { type: "tool_use", id: "t-edit", name: "Edit", input: {} }, 10);
    await workStepStore.startStep({ cardId: other.id, flow: { kind: "review", reviewId: "rev-1", side: "reviewer" }, round: 1, kind: "codeReview", startedAt: 5 });

    const report = await purge.purgeCard(card.id, "cesar");

    expect(report?.steps).toContainEqual(expect.objectContaining({ name: "work-steps", ok: true }));
    expect((await workStepStore.listForReview("rev-1")).map((step) => step.cardId)).toEqual([other.id]);
    expect(workStepTrackerService.liveStep(card.id)).toBeUndefined();
    await workStepTrackerService.observeEvent(card.id, { type: "tool_use", id: "t-late", name: "Edit", input: {} }, 20);
    expect((await workStepStore.listForReview("rev-1")).map((step) => step.cardId)).toEqual([other.id]);
  });

  it("apagar o card do revisor mantém as linhas dele na aba Agentes da revisão, como a frota antiga", async () => {
    const { project, card } = await seed();
    const reviewer = await reg.createCard({ projectId: project.id, title: "Revisão: Login" }, {}, { reviewOf: card.id });
    const { workStepStore } = await import("../review/workStep.store.js");
    await workStepStore.startStep({ cardId: reviewer.id, flow: { kind: "review", reviewId: "rev-1", side: "reviewer" }, round: 1, kind: "codeReview", startedAt: 5 });

    await purge.purgeCard(reviewer.id, "cesar");

    expect((await workStepStore.listForReview("rev-1")).map((step) => step.cardId)).toEqual([reviewer.id]);
  });

  it("apagar o card do autor leva junto as linhas do revisor das revisões dele", async () => {
    const { project, card } = await seed();
    const reviewer = await reg.createCard({ projectId: project.id, title: "Revisão: Login" }, {}, { reviewOf: card.id });
    const { insertReview } = await import("../review/store.js");
    const { buildReview } = await import("../../testkit/review.fixture.js");
    await insertReview(buildReview({ id: "rev-author", cardId: card.id, reviewerCardId: reviewer.id }));
    const { workStepStore } = await import("../review/workStep.store.js");
    await workStepStore.startStep({ cardId: reviewer.id, flow: { kind: "review", reviewId: "rev-author", side: "reviewer" }, round: 1, kind: "codeReview", startedAt: 5 });

    await purge.purgeCard(card.id, "cesar");

    expect(await workStepStore.listForReview("rev-author")).toEqual([]);
  });

  it("kills every process of the card and erases its files in the runner", async () => {
    const { card, project } = await seed();
    const cwd = ws.cardWorkPaths(project, card).cwd;
    await purge.purgeCard(card.id, "cesar");
    const s = allScripts();

    // Both tmux sessions, tree-killed (the card's and the Shell button's).
    expect(s).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(s).toContain(`tmux kill-session -t '${card.tmuxSession}-sh'`);
    // The preview servers (they live OUTSIDE the pane's tree on purpose) are looked for by name.
    expect(s).toContain(`preview-${card.id.slice(0, 8)}-`);
    // The live browser: its X display, its VNC and its Chromium.
    expect(s).toContain("remote-debugging-port=");
    // And the bytes.
    expect(s).toContain(`rm -rf '${cwd}'`);
    expect(s).toContain(`rm -rf '/work/.uploads/${card.id}'`);
    expect(s).toContain(`rm -f '/root/.vibehub/gh/${card.id}.token'`);
    expect(s).toContain("$P/projects/");
  });

  it("leva os processos e o /tmp do card, e o relatório diz quanto o runner liberou", async () => {
    const { card } = await seed();
    runScript.mockImplementation(async (script: string) => ({
      stdout: script.includes("VIBEHUB_PURGE") ? "VIBEHUB_PURGE_FREED_KB 3145728\n" : "",
      stderr: "",
    }));

    const report = await purge.purgeCard(card.id, "cesar");

    const purgeScripts = allScripts();
    expect(purgeScripts).toContain(`'VIBEHUB_CARD_ID=${card.id}' /proc/[0-9]*/environ`);
    expect(purgeScripts).toContain(`rm -rf '/tmp/vibehub/${card.id}'`);
    expect(report?.steps.find((done) => done.name === "runner")).toEqual({ name: "runner", ok: true, detail: "3072 MB freed" });
  });

  it("KILLS FIRST, then takes the card off the board, then deletes — nothing can write mid-purge", async () => {
    const { card } = await seed();
    // The board is read inside the purge, so "when did the card leave the board" is observable by
    // watching the removal against the order of the scripts.
    const order: string[] = [];
    runScript.mockImplementation(async (script: string) => {
      // The erase ends the sessions too (in the same exec), so it is told apart by its delimiter.
      order.push(/VIBEHUB_PURGE/.test(script) ? "erase" : /kill-session/.test(script) ? "kill" : "other");
      return { stdout: "", stderr: "" };
    });
    const removeCard = vi.spyOn(reg, "removeCard");
    removeCard.mockImplementation(async (id: string) => {
      order.push("board");
      return (await import("./registry.js")).getCard(id).then(async (c) => {
        removeCard.mockRestore();
        return await reg.removeCard(id).then(() => c);
      });
    });
    await purge.purgeCard(card.id);
    expect(order.indexOf("kill")).toBeLessThan(order.indexOf("board"));
    expect(order.indexOf("board")).toBeLessThan(order.lastIndexOf("erase"));
  });

  it("o card conta como apagado desde a primeira parada, antes de sair do board, e a marca some no fim", async () => {
    const { card } = await seed();
    const { purgeMarkService } = await import("./purgeMark.service.js");
    const liveDuringKill: boolean[] = [];
    runScript.mockImplementation(async (script: string) => {
      if (/kill-session/.test(script) && !/VIBEHUB_PURGE/.test(script)) {
        const onBoard = await reg.getCard(card.id);
        liveDuringKill.push(onBoard !== undefined && purgeMarkService.isLiveCard(onBoard));
      }
      return { stdout: "", stderr: "" };
    });
    await purge.purgeCard(card.id);
    expect(liveDuringKill).toEqual([false]);
    expect(purgeMarkService.isLiveCard({ ...card })).toBe(true);
  });

  it("ONE kill exec per card: the erase ends the sessions in its own exec, right before the files go", async () => {
    // #284: the erase used to fire a second kill exec of its own after the strict one. That second
    // kill is not redundant in a delete — it is the only one after the card left the board, and a
    // terminal pane reconnects in 400 ms and revives the session (`tmux new-session -A`) in between
    // — so it now rides in the purge exec instead of costing one more docker exec.
    const { card, project } = await seed();
    await purge.purgeCard(card.id, "test");

    const killsCard = (s: string) => s.includes(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(scripts().filter((s) => killsCard(s) && !s.includes("VIBEHUB_PURGE"))).toHaveLength(1);
    const erase = scripts().find((s) => s.includes("VIBEHUB_PURGE"))!;
    const cwd = ws.cardWorkPaths(project, card).cwd;
    expect(erase.indexOf(`tmux kill-session -t '${card.tmuxSession}-sh'`)).toBeGreaterThan(-1);
    expect(erase.indexOf(`tmux kill-session -t '${card.tmuxSession}-sh'`)).toBeLessThan(erase.indexOf("worktree remove"));
    expect(erase.indexOf("kill -KILL $PIDS")).toBeLessThan(erase.indexOf(`rm -rf '${cwd}'`));
  });

  it("a card that never ran (no files, no session) purges cleanly — nothing to report", async () => {
    const { card } = await seed();
    const report = await purge.purgeCard(card.id);
    expect(report?.incomplete).toEqual([]);
    expect(await reg.getCard(card.id)).toBeUndefined();
  });

  it("a RUNNER THAT IS DOWN still deletes the card and the data dir — and says what survived", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    runScript.mockRejectedValue(new Error("Cannot connect to the Docker daemon"));

    const report = await purge.purgeCard(card.id);

    // The card is gone from the board (a dead runner must never make a card undeletable)...
    expect(await reg.getCard(card.id)).toBeUndefined();
    // ...the data dir was erased anyway (it does not depend on the runner)...
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([]);
    expect(await outbox.pendingMessages(card.id)).toEqual([]);
    // ...and the answer is HONEST about the runner half instead of claiming a clean deletion.
    expect(report?.incomplete).toContain("runner");
    expect(report?.steps.find((s) => s.name === "runner")?.detail).toMatch(/runner|docker/i);
  });

  it("a card whose PROJECT record is missing still gets killed and erased — and says so", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    // A board where the card's project cannot be resolved: without it there are no runner paths.
    vi.spyOn(reg, "getProject").mockResolvedValue(undefined);

    const report = await purge.purgeCard(card.id);

    expect(await reg.getCard(card.id)).toBeUndefined();
    expect(allScripts()).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([]);
    expect(report?.incomplete).toEqual(["runner"]);
    expect(report?.steps.find((s) => s.name === "runner")?.detail).toMatch(/project for this card not found/);
  });

  it("after the purge there is NO old address that brings the card's content back", async () => {
    const { card } = await seed();
    await purge.purgeCard(card.id);
    // The two halves of the upload feature: nothing can be attached, nothing can be read.
    await expect(ws.uploadCardFile(card.id, "x.png", Readable.from([Buffer.from("x")]), 1)).rejects.toThrow(/card not found/);
    await expect(ws.readCardUpload(card.id, "1790375878344-x.png")).rejects.toThrow(/card not found/);
    // And the queue refuses to accept anything for it.
    await expect(outbox.queueMessage(card.id, "oi")).rejects.toThrow(/card not found/);
  });

  it("a KILL THAT FAILS is reported — the sessions step does not claim ok over a live claude", async () => {
    const { card } = await seed();
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("tmux kill-session")) throw new Error("docker exec timed out");
      return { stdout: "", stderr: "" };
    });

    const report = await purge.purgeCard(card.id);

    expect(report?.incomplete).toContain("sessions");
    expect(report?.steps.find((s) => s.name === "sessions")?.detail).toMatch(/timed out/);
    // The card still leaves the board: a stuck kill must never make a card undeletable.
    expect(await reg.getCard(card.id)).toBeUndefined();
  });

  it("previews that could not even be LISTED are reported, not assumed gone", async () => {
    vi.doMock("../preview/lifecycle.js", () => ({
      stopAllCardPreviews: vi.fn(async () => {
        throw new Error("could not list the card's preview sessions");
      }),
    }));
    try {
      await fresh();
      const { card } = await seed();
      const report = await purge.purgeCard(card.id);
      expect(report?.incomplete).toContain("previews");
      expect(report?.steps.find((s) => s.name === "previews")?.detail).toMatch(/could not list/);
      expect(await reg.getCard(card.id)).toBeUndefined();
    } finally {
      vi.doUnmock("../preview/lifecycle.js");
    }
  });

  it("a card DELETED WHILE ITS WORKSPACE IS BEING PROVISIONED does not leave a claude running forever", async () => {
    const { card } = await seed();
    // The pre-provisioning (fired by the card's creation) is mid-clone when the delete lands.
    let finishClone!: () => void;
    const cloning = new Promise<void>((resolve) => (finishClone = resolve));
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("git") && script.includes("clone") && script.includes("new-session")) await cloning;
      return { stdout: "", stderr: "" };
    });
    const preparing = ws.prepareCard(card.id, "card.create");
    await vi.waitFor(() => expect(runScript).toHaveBeenCalled());

    await purge.purgeCard(card.id);
    const before = runScript.mock.calls.length;
    finishClone(); // the clone finishes AFTER the purge: worktree + tmux session now exist

    await expect(preparing).rejects.toThrow(/card not found/);
    const after = scripts().slice(before).join("\n");
    // The provisioning that outlived its card tears down what it just built.
    expect(after).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(after).toContain(`rm -rf '/work/.uploads/${card.id}'`);
  });

  it("purgeRemovedCards: deleting a PROJECT purges each of its cards (not just the board rows)", async () => {
    const { card, project } = await seed();
    const second = await reg.createCard({ projectId: project.id, title: "Outro card" });
    await fillCard(card.id);
    await fillCard(second.id);

    const removed = await reg.removeProject(project.id);
    const reports = await purge.purgeRemovedCards(removed.cards, removed.project, "cesar");

    expect(reports).toHaveLength(2);
    expect(reports.every((r) => r.incomplete.length === 0)).toBe(true);
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([]);
    expect(await dataFiles(provenance.PROVENANCE_DIR)).toEqual([]);
    expect(allScripts()).toContain(`rm -rf '/work/.uploads/${card.id}'`);
    expect(allScripts()).toContain(`rm -rf '/work/.uploads/${second.id}'`);
    // One kill exec per card here too (#284); the erase of each ends that card's sessions itself.
    for (const c of [card, second]) {
      const killsCard = (s: string) => s.includes(`tmux kill-session -t '${c.tmuxSession}'`);
      expect(scripts().filter((s) => killsCard(s) && !s.includes("VIBEHUB_PURGE"))).toHaveLength(1);
      expect(scripts().filter((s) => killsCard(s) && s.includes("VIBEHUB_PURGE"))).toHaveLength(1);
    }
  });
});

/**
 * PR REVIEW — the reviewer's card is hidden from the board and only exists for the review of an author's
 * card. Deleting the author (button, retention or the whole project) must not leave behind either the
 * active review (relays to a card that does not exist) or the reviewer's card (invisible worktree).
 */
describe("purgeCard — a revisão de PR do card", () => {
  async function withReview(phase: "reviewing" | "merged" = "reviewing") {
    const { project, card } = await seed();
    await reg.createAccount({ name: "Mussa" });
    const reviewer = await reg.createReviewerCard({
      authorCard: card, reviewerAccountSlug: "mussa", prBranch: "card/deletar", title: "Revisão PR #7",
    });
    const store = await import("../review/store.js");
    await store.insertReview({
      id: `r-${phase}`, cardId: card.id, projectId: project.id, prNumber: 7, prUrl: "https://github.com/acme/erp-aux/pull/7",
      prBranch: "card/deletar", base: "dev", reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m",
      reviewerCardId: reviewer.id, round: 1, phase, findings: [], log: [], nudges: 0, createdAt: 1, updatedAt: 1,
    });
    await fillCard(reviewer.id);
    return { project, card, reviewer, store };
  }

  it("excluir o card do autor cancela a revisão ativa e apaga o card do revisor junto", async () => {
    const { card, reviewer, store } = await withReview();

    const report = await purge.purgeCard(card.id, "cesar");

    expect(report?.incomplete).toEqual([]);
    expect(await reg.getCard(card.id)).toBeUndefined();
    expect(await reg.getCard(reviewer.id)).toBeUndefined();
    expect(await store.getReview("r-reviewing")).toMatchObject({ phase: "cancelled" });
    // the reviewer's card went through the same purge: session, runner files and conversation
    expect(allScripts()).toContain(`tmux kill-session -t '${reviewer.tmuxSession}'`);
    expect(allScripts()).toContain(`rm -rf '/work/.uploads/${reviewer.id}'`);
    expect(await history.readHistory(reviewer.id)).toEqual([]);
    expect(report?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "reviews", ok: true }),
      expect.objectContaining({ name: "reviewer-cards", ok: true, detail: "1 reviewer card(s) purged" }),
    ]));
  });

  it("revisão já mergeada fica como está; o card do revisor vai junto do autor", async () => {
    const { card, reviewer, store } = await withReview("merged");
    await purge.purgeCard(card.id, "cesar");
    expect(await reg.getCard(reviewer.id)).toBeUndefined();
    expect(await store.getReview("r-merged")).toMatchObject({ phase: "merged" });
  });

  it("excluir o PROJETO cancela as revisões ativas dos cards dele", async () => {
    const { project, card, reviewer, store } = await withReview();
    const removed = await reg.removeProject(project.id);
    expect(removed.cards.map((c) => c.id).sort()).toEqual([card.id, reviewer.id].sort());

    const reports = await purge.purgeRemovedCards(removed.cards, removed.project, "cesar");

    expect(reports.every((r) => r.incomplete.length === 0)).toBe(true);
    expect(await store.getReview("r-reviewing")).toMatchObject({ phase: "cancelled" });
  });
});

/**
 * A DELETED CARD'S BROWSER SLOT IS NOT FREE UNTIL ITS BROWSER IS DOWN. The slot is what keeps one
 * card's agent off another card's Chromium (and its logged-in sessions). A card leaving the board
 * while its browser could not be stopped (runner down), or before it was (a project's cards leave
 * the board first and are purged after), used to free the slot at once — and the next card handed
 * it found that Chromium already up on its display/CDP port.
 */
describe("browser slots of deleted cards", () => {
  /** An id that hashes to the same preferred slot as `id` (same leading hex) — a forced collision. */
  const collidingWith = (id: string): string => `${id.slice(0, 35)}${id.endsWith("f") ? "e" : "f"}`;
  const failBrowserStop = (): void => {
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("vibehub-browser-down")) throw new Error("the runner is not running");
      return { stdout: "", stderr: "" };
    });
  };

  it("a browser that could not be stopped keeps its slot away from the next card", async () => {
    const { project, card } = await seed();
    failBrowserStop();
    const report = await purge.purgeCard(card.id);
    expect(report?.incomplete).toContain("browser");

    vi.mocked(randomUUID).mockReturnValueOnce(collidingWith(card.id) as ReturnType<typeof randomUUID>);
    const next = await reg.createCard({ projectId: project.id, title: "Novo" });
    expect(next.browserSlot).not.toBe(card.browserSlot);
  });

  it("a deleted project's cards hold their slots until their browsers are stopped — then free them", async () => {
    const { project, card } = await seed();
    const other = await reg.createProject({ name: "outro" });
    const removed = await reg.removeProject(project.id);

    vi.mocked(randomUUID).mockReturnValueOnce(collidingWith(card.id) as ReturnType<typeof randomUUID>);
    const during = await reg.createCard({ projectId: other.id, title: "Durante o purge" });
    expect(during.browserSlot).not.toBe(card.browserSlot);

    await purge.purgeRemovedCards(removed.cards, removed.project);
    // Its browser is down now: a card hashing to that slot gets it back.
    vi.mocked(randomUUID).mockReturnValueOnce(`${collidingWith(card.id).slice(0, 34)}aa` as ReturnType<typeof randomUUID>);
    const after = await reg.createCard({ projectId: other.id, title: "Depois do purge" });
    expect(after.browserSlot).toBe(card.browserSlot);
  });

  it("a hold the purge could not release is retried by the sweep — on the HELD slot, after a restart", async () => {
    const { project, card } = await seed();
    // A card whose slot is NOT its hashed one: after a restart, deriving it from the id would aim
    // the stop at the wrong display and leave the deleted card's Chromium running.
    vi.mocked(randomUUID).mockReturnValueOnce(collidingWith(card.id) as ReturnType<typeof randomUUID>);
    const moved = await reg.createCard({ projectId: project.id, title: "Deslocado" });
    expect(moved.browserSlot).not.toBe(card.browserSlot);
    failBrowserStop();
    expect((await purge.purgeCard(moved.id))?.incomplete).toContain("browser");

    await fresh(); // vibehub restarted; the runner is back
    const summary = await purge.sweepOrphanCardData();

    expect(allScripts()).toContain(`remote-debugging-port=${9222 + (moved.browserSlot ?? -1)}`);
    expect(summary.browserSlots).toBe(1);
    expect(await reg.listBrowserSlotHolds()).toEqual([]);
  });

  it("a hold whose browser still cannot be stopped stays held for the next pass", async () => {
    const { card } = await seed();
    failBrowserStop();
    await purge.purgeCard(card.id);

    const summary = await purge.sweepOrphanCardData();
    expect(summary.browserSlots).toBe(0);
    expect(await reg.listBrowserSlotHolds()).toEqual([{ cardId: card.id, slot: card.browserSlot }]);
  });

  it("once the browser is confirmed down, the slot is free again", async () => {
    const { project, card } = await seed();
    await purge.purgeCard(card.id);

    vi.mocked(randomUUID).mockReturnValueOnce(collidingWith(card.id) as ReturnType<typeof randomUUID>);
    const next = await reg.createCard({ projectId: project.id, title: "Novo" });
    expect(next.browserSlot).toBe(card.browserSlot);
  });
});

/* ---------------------------------------------------------------- the orphan sweep */

describe("planOrphanPurge (the whole safety of the sweep lives here)", () => {
  const live = (over: Partial<import("./purge.js").LiveCardArtifacts> = {}) => ({
    ids: new Set<string>(),
    browserDirs: new Set<string>(),
    slugs: new Set<string>(),
    transcriptDirs: new Set<string>(),
    cwds: new Set<string>(),
    ...over,
  });
  const OLD = 0; // epoch: as old as it gets
  const entry = (kind: import("./purge.js").FileOrphanKind, path: string, mtimeMs = OLD) => ({ kind, path, mtimeMs });
  const processEntry = (cardId: string, startedAtMs = OLD) => ({ kind: "process" as const, cardId, startedAtMs });
  const purgedPaths = (plan: import("./purge.js").OrphanPlan): string[] =>
    plan.purge.flatMap((orphan) => (orphan.kind === "process" ? [] : [orphan.path]));
  const NOW = 10 * 60 * 60_000;

  it("keeps what a LIVE card owns and takes only the rest", () => {
    const mine = "aaaaaaaa-0000-0000-0000-000000000000";
    const gone = "bbbbbbbb-0000-0000-0000-000000000000";
    const plan = purge.planOrphanPurge(
      [
        entry("upload", `/work/.uploads/${mine}`),
        entry("upload", `/work/.uploads/${gone}`),
        entry("gh", `/root/.vibehub/gh/${mine}.token`),
        entry("gh", `/root/.vibehub/gh/${gone}.token`),
        entry("browser", "/work/.browser/card-aaaaaaaa"),
        entry("browser", "/work/.browser/card-bbbbbbbb"),
        entry("worktree", "/work/acme--erp-aux-worktrees/vivo"),
        entry("worktree", "/work/acme--erp-aux-worktrees/morto"),
        entry("transcript", "/root/.claude/projects/-work-acme--erp-aux-worktrees-vivo"),
        entry("transcript", "/root/.claude/projects/-work-acme--erp-aux-worktrees-morto"),
      ],
      live({
        ids: new Set([mine]),
        browserDirs: new Set(["card-aaaaaaaa"]),
        slugs: new Set(["vivo"]),
        transcriptDirs: new Set(["-work-acme--erp-aux-worktrees-vivo"]),
      }),
      { now: NOW },
    );
    expect(purgedPaths(plan)).toEqual([
      `/work/.uploads/${gone}`,
      `/root/.vibehub/gh/${gone}.token`,
      "/work/.browser/card-bbbbbbbb",
      "/work/acme--erp-aux-worktrees/morto",
      "/root/.claude/projects/-work-acme--erp-aux-worktrees-morto",
    ]);
  });

  it("the git include of a card that is gone is swept too — it names who worked it", () => {
    const mine = "aaaaaaaa-0000-0000-0000-000000000000";
    const gone = "bbbbbbbb-0000-0000-0000-000000000000";
    const plan = purge.planOrphanPurge(
      [
        entry("git", `/root/.vibehub/git/${mine}.gitconfig`),
        entry("git", `/root/.vibehub/git/${gone}.gitconfig`),
        entry("git", `/root/.vibehub/git/${mine}.gitconfig.Ab12Cd`),
        entry("git", "/root/.vibehub/git/notes.gitconfig"),
      ],
      live({ ids: new Set([mine]) }),
      { now: NOW },
    );
    expect(purgedPaths(plan)).toEqual([`/root/.vibehub/git/${gone}.gitconfig`]);
    expect(purge.buildOrphanListScript("vibehub-runner", OWN_STATUS_URL)).toContain("/root/.vibehub/git");
  });

  it("o /tmp de um card que não existe mais e as saídas de tarefa de um card morto saem; os de card vivo e os de fora ficam", () => {
    const mine = "aaaaaaaa-0000-0000-0000-000000000000";
    const gone = "bbbbbbbb-0000-0000-0000-000000000000";
    const plan = purge.planOrphanPurge(
      [
        entry("tmp", `/tmp/vibehub/${mine}`),
        entry("tmp", `/tmp/vibehub/${gone}`),
        entry("tmp", "/tmp/vibehub/*"),
        entry("task-output", "/tmp/claude-0/-work-acme--erp-aux-worktrees-vivo"),
        entry("task-output", "/tmp/claude-0/-work-acme--erp-aux-worktrees-vivo-back"),
        entry("task-output", "/tmp/claude-0/-work-acme--erp-aux-worktrees-morto"),
        entry("task-output", "/tmp/claude-0/-tmp-acexp"),
      ],
      live({ ids: new Set([mine]), transcriptDirs: new Set(["-work-acme--erp-aux-worktrees-vivo"]) }),
      { now: NOW },
    );
    expect(purgedPaths(plan)).toEqual([
      `/tmp/vibehub/${gone}`,
      "/tmp/claude-0/-work-acme--erp-aux-worktrees-morto",
    ]);
    const listing = purge.buildOrphanListScript("vibehub-runner", OWN_STATUS_URL);
    expect(listing).toContain("-printf 'tmp\\t%p\\t%T@\\n'");
    expect(listing).toContain("find /tmp/claude-[0-9]* -mindepth 1 -maxdepth 1 -type d -printf 'task-output");
    expect(purge.parseOrphanListing(`tmp\t/tmp/vibehub/${gone}\t1.5\ntask-output\t/tmp/claude-0/x\t2\n`).map((orphan) => orphan.kind)).toEqual(["tmp", "task-output"]);
  });

  it("os processos de um card que não existe mais saem; os do card vivo ficam", () => {
    const mine = "aaaaaaaa-0000-0000-0000-000000000000";
    const gone = "bbbbbbbb-0000-0000-0000-000000000000";
    const plan = purge.planOrphanPurge(
      [processEntry(mine), processEntry(gone), processEntry("nao e id")],
      live({ ids: new Set([mine]) }),
      { now: NOW },
    );
    expect(plan.purge).toEqual([processEntry(gone)]);
  });

  it("a conversation started in a SUBDIRECTORY of a live card's worktree is the live card's too", () => {
    // `cd back && claude` in the card's shell: Claude names the transcript after that cwd.
    const plan = purge.planOrphanPurge(
      [
        entry("transcript", "/root/.claude/projects/-work-acme--erp-aux-worktrees-vivo-back"),
        entry("transcript", "/root/.claude/projects/-work-acme--erp-aux-worktrees-morto-back"),
      ],
      live({ transcriptDirs: new Set(["-work-acme--erp-aux-worktrees-vivo"]) }),
      { now: NOW },
    );
    expect(purgedPaths(plan)).toEqual(["/root/.claude/projects/-work-acme--erp-aux-worktrees-morto-back"]);
  });

  it("NEVER touches what is not recognisably a card artifact", () => {
    const plan = purge.planOrphanPurge(
      [
        // Another cwd's conversation: the login terminal, a directory someone used by hand.
        entry("transcript", "/root/.claude/projects/-root"),
        entry("transcript", "/root/.claude/projects/-home-cesar-meus-projetos"),
        entry("transcript", "/root/.claude-profiles/mussa/projects/-work-acme--erp-aux"),
        // Things whose names are not ids/slugs at all.
        entry("upload", "/work/.uploads/README"),
        entry("browser", "/work/.browser/Default"),
        entry("gh", "/root/.vibehub/gh/notes.token"),
        entry("worktree", "/work/scratch/Not A Slug"),
      ],
      live(),
      { now: NOW },
    );
    expect(plan.purge).toEqual([]);
  });

  it.each([
    ["upload", entry("upload", "/work/.uploads/bbbbbbbb-0000-0000-0000-000000000000", NOW - 60_000)],
    ["process", processEntry("bbbbbbbb-0000-0000-0000-000000000000", NOW - 60_000)],
  ] as const)("respects the GRACE window — a card being created right now cannot be swept (%s)", (_kind, youngEntry) => {
    const plan = purge.planOrphanPurge([youngEntry], live(), {
      now: NOW,
      graceMs: purge.SWEEP_GRACE_MS,
    });
    expect(plan.purge).toEqual([]);
    expect(plan.young).toBe(1);
  });

  it("caps a pass and SAYS how much it left behind (a sweep is never a silent mass deletion)", () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry("upload", `/work/.uploads/cccccccc-0000-0000-0000-00000000000${i}`),
    );
    const plan = purge.planOrphanPurge(entries, live(), { now: NOW, max: 3 });
    expect(plan.purge).toHaveLength(3);
    expect(plan.truncated).toBe(4);
  });
});

describe("the sweep's scripts", () => {
  it("drops from .claude.json the prompt history of DEAD card cwds — and nothing else", async () => {
    const f = join(dir, ".claude.json");
    const live = "/work/acme--erp-aux-worktrees/vivo-1a2b";
    const projects = {
      "/work/acme--erp-aux-worktrees/morto-3c4d": { history: [{ display: "segredo do card morto" }] },
      "/work/scratch/morto-5e6f": { history: [] },
      [live]: { history: [{ display: "card vivo" }] },
      // A worktree-looking path outside /work: never card-shaped, kept.
      [join(dir, "x-worktrees", "existe")]: { history: [] },
      // Not a card cwd at all: the login terminal, a hand-made directory.
      "/work/acme--erp-aux": { history: [] },
      "/root": { history: [] },
      "/work/acme--erp-aux-worktrees/morto-3c4d/back": { history: [] },
    };
    await mkdir(join(dir, "x-worktrees", "existe"), { recursive: true });
    await writeFile(f, JSON.stringify({ userID: "u", projects }), "utf8");

    const out = execFileSync("node", ["-e", purge.CLAUDE_JSON_SWEEP_JS, f, JSON.stringify([live])], { encoding: "utf8" });

    const after = JSON.parse(await readFile(f, "utf8"));
    expect(out.trim()).toBe("2");
    expect(after.userID).toBe("u");
    expect(Object.keys(after.projects).sort()).toEqual(
      [live, join(dir, "x-worktrees", "existe"), "/work/acme--erp-aux", "/root", "/work/acme--erp-aux-worktrees/morto-3c4d/back"].sort(),
    );
  });

  it("the .claude.json sweep is a no-op on a missing or broken file — never throws, never rewrites", async () => {
    const f = join(dir, ".claude.json");
    expect(execFileSync("node", ["-e", purge.CLAUDE_JSON_SWEEP_JS, f, "[]"], { encoding: "utf8" }).trim()).toBe("0");
    await writeFile(f, "{ torto", "utf8");
    expect(execFileSync("node", ["-e", purge.CLAUDE_JSON_SWEEP_JS, f, "[]"], { encoding: "utf8" }).trim()).toBe("0");
    expect(await readFile(f, "utf8")).toBe("{ torto");
  });

  it("the .claude.json sweep script runs in every profile and carries the live cwds quoted", () => {
    const s = purge.buildClaudeJsonSweepScript(CONTAINER, ["/work/acme--erp-aux-worktrees/vivo-1a2b"]);
    expect(s).toContain("/root/.claude.json");
    expect(s).toContain("/root/.claude-profiles/*");
    expect(s).toContain(`'["/work/acme--erp-aux-worktrees/vivo-1a2b"]'`);
  });

  it("lists every candidate and tolerates every missing root", () => {
    const s = purge.buildOrphanListScript(CONTAINER, OWN_STATUS_URL);
    expect(s).toContain("/work/.uploads");
    expect(s).toContain("/work/.browser");
    expect(s).toContain("/root/.vibehub/gh");
    expect(s).toContain("/root/.claude/projects /root/.claude-profiles/*/projects");
    expect(s).toContain("/work/*-worktrees /work/scratch");
    expect(s.match(/\|\| true/g)?.length).toBeGreaterThanOrEqual(5);
    expect(s).toContain("-printf 'upload\\t%p\\t%T@\\n'");
  });

  it("parses the listing and skips anything malformed", () => {
    const parsed = purge.parseOrphanListing(
      [
        "upload\t/work/.uploads/aaa\t1790000000.5",
        "browser\t/work/.browser/card-aa\t1790000001",
        "nonsense\t/etc/passwd\t1790000002", // unknown kind
        "upload\trelative/path\t1790000003", // not absolute
        "upload\t/work/.uploads/bbb\tnot-a-number",
        "garbage",
        "process\tbbbbbbbb-0000-0000-0000-000000000000\t1790000005",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { kind: "upload", path: "/work/.uploads/aaa", mtimeMs: 1790000000500 },
      { kind: "browser", path: "/work/.browser/card-aa", mtimeMs: 1790000001000 },
      { kind: "process", cardId: "bbbbbbbb-0000-0000-0000-000000000000", startedAtMs: 1790000005000 },
    ]);
  });

  it("a listagem acha o processo de um card deste vibehub pelo VIBEHUB_CARD_ID e diz quando o mais antigo nasceu", async () => {
    const cardId = randomUUID();
    spawnCardProcess(cardId, OWN_STATUS_URL);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const youngerSpawnedAt = Date.now();
    spawnCardProcess(cardId, OWN_STATUS_URL);

    const found = (await listRunnerOrphans()).flatMap((orphan) =>
      orphan.kind === "process" && orphan.cardId === cardId ? [orphan] : [],
    );

    expect(found).toHaveLength(1);
    expect(found[0]?.startedAtMs).toBeLessThan(youngerSpawnedAt - 1_500);
  });

  it("a listagem deixa de fora o processo de card sem o endereço do vibehub que o abriu", async () => {
    const cardId = randomUUID();
    const child = spawn("sleep", ["30"], { env: { ...process.env, VIBEHUB_CARD_ID: cardId }, stdio: "ignore" });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });

    const listedCards = (await listRunnerOrphans()).flatMap((orphan) => (orphan.kind === "process" ? [orphan.cardId] : []));

    expect(listedCards).not.toContain(cardId);
  });

  it("a listagem só traz processo de card deste vibehub ou de um vibehub de teste que já morreu", async () => {
    const liveTestBack = createServer();
    await new Promise<void>((resolve) => liveTestBack.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      liveTestBack.close();
    });
    const liveTestBackPort = (liveTestBack.address() as AddressInfo).port;
    const deadTestBack = createServer();
    await new Promise<void>((resolve) => deadTestBack.listen(0, "127.0.0.1", resolve));
    const deadTestBackPort = (deadTestBack.address() as AddressInfo).port;
    await new Promise<void>((resolve) => deadTestBack.close(() => resolve()));
    const ownCard = randomUUID();
    const deadTestCard = randomUUID();
    const liveTestCard = randomUUID();
    const otherInstallationCard = randomUUID();
    spawnCardProcess(ownCard, OWN_STATUS_URL);
    spawnCardProcess(deadTestCard, `http://127.0.0.1:${deadTestBackPort}/api/runner/status`);
    spawnCardProcess(liveTestCard, `http://127.0.0.1:${liveTestBackPort}/api/runner/status`);
    spawnCardProcess(otherInstallationCard, "http://outro.vibehub/api/runner/status");

    const listedCards = (await listRunnerOrphans()).flatMap((orphan) => (orphan.kind === "process" ? [orphan.cardId] : []));

    expect(listedCards).toContain(ownCard);
    expect(listedCards).toContain(deadTestCard);
    expect(listedCards).not.toContain(liveTestCard);
    expect(listedCards).not.toContain(otherInstallationCard);
  });

  it("mata os processos do card morto antes de apagar os arquivos dele", () => {
    const gone = "bbbbbbbb-0000-0000-0000-000000000000";
    const sweepScript = purge.buildOrphanPurgeScript(CONTAINER, [
      { kind: "upload", path: `/work/.uploads/${gone}`, mtimeMs: 0 },
      { kind: "process", cardId: gone, startedAtMs: 0 },
    ]);
    expect(sweepScript).toContain(`'VIBEHUB_CARD_ID=${gone}'`);
    expect(sweepScript.indexOf("VIBEHUB_CARD_ID=")).toBeLessThan(sweepScript.indexOf("rm -rf"));
  });

  it("o script mata de verdade o processo do card morto e deixa o do card vivo", async () => {
    const gone = randomUUID();
    const mine = randomUUID();
    const orphan = spawn("sleep", ["30"], { env: { ...process.env, VIBEHUB_CARD_ID: gone }, stdio: "ignore" });
    const alive = spawn("sleep", ["30"], { env: { ...process.env, VIBEHUB_CARD_ID: mine }, stdio: "ignore" });
    onTestFinished(() => {
      orphan.kill("SIGKILL");
      alive.kill("SIGKILL");
    });
    const orphanExit = new Promise<NodeJS.Signals | null>((resolve) => orphan.once("exit", (_code, signal) => resolve(signal)));

    execFileSync("bash", ["-c", purge.buildOrphanPurgeScript(CONTAINER, [{ kind: "process", cardId: gone, startedAtMs: 0 }])], {
      env: { ...process.env, PATH: await pathWithFakeDocker() },
    });

    expect(await orphanExit).toBe("SIGTERM");
    expect(alive.exitCode).toBeNull();
    expect(alive.signalCode).toBeNull();
  });

  it("recusa um processo cujo id não tem a forma de um id de card", () => {
    expect(() =>
      purge.buildOrphanPurgeScript(CONTAINER, [{ kind: "process", cardId: "bbbbbbbb'; reboot; '", startedAtMs: 0 }]),
    ).toThrow(/invalid/);
  });

  it("deletes a transcript with its todos, and a worktree with its registration and branch", () => {
    const s = purge.buildOrphanPurgeScript(CONTAINER, [
      { kind: "transcript", path: "/root/.claude-profiles/mussa/projects/-work-r-worktrees-x", mtimeMs: 0 },
      { kind: "worktree", path: "/work/acme--erp-aux-worktrees/morto", mtimeMs: 0 },
      { kind: "worktree", path: "/work/scratch/ideia", mtimeMs: 0 },
      { kind: "upload", path: "/work/.uploads/aaaaaaaa-0000-0000-0000-000000000000", mtimeMs: 0 },
    ]);
    expect(s).toContain(`rm -rf '/root/.claude-profiles/mussa/todos'/"$S"*`);
    expect(s).toContain(`rm -rf '/root/.claude-profiles/mussa/projects/-work-r-worktrees-x'`);
    expect(s).toContain(`git -C '/work/acme--erp-aux' worktree remove --force '/work/acme--erp-aux-worktrees/morto'`);
    expect(s).toContain(`git -C '/work/acme--erp-aux' branch -D 'card/morto'`);
    // A scratch directory has no clone behind it: no git, just the directory.
    expect(s).toContain(`rm -rf '/work/scratch/ideia'`);
    expect(s).not.toContain("git -C '/work'");
    expect(s).toContain(`rm -rf '/work/.uploads/aaaaaaaa-0000-0000-0000-000000000000'`);
  });

  it("refuses a path that is not a safe absolute path", () => {
    expect(() =>
      purge.buildOrphanPurgeScript(CONTAINER, [{ kind: "upload", path: "/work/../etc", mtimeMs: 0 }]),
    ).toThrow(/\.\./);
  });
});

describe("purgeCard — o tmp de uma reescrita que o SIGKILL interrompeu", () => {
  it("vai junto com a conversa: o tmp tem o histórico inteiro do card", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    // What is left when the deploy kills the back in the middle of a compaction/rewind/clear: the tmp already
    // has the whole conversation, and the rename never happened.
    await writeFile(join(dir, history.SDK_HISTORY_DIR, `${card.id}.ndjson.4242.0a1b2c3d.tmp`), "segredo do chat", "utf8");

    await purge.purgeCard(card.id, "cesar");

    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([]);
  });
});

describe("sweepOrphanCardData (the backstop: what earlier deletes left behind)", () => {
  /** Writes a data-dir file and back-dates it past the grace window. */
  async function stale(sub: string, name: string, body = "{}"): Promise<string> {
    const path = join(dir, sub, name);
    await mkdir(join(dir, sub), { recursive: true });
    await writeFile(path, body, "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(path, old, old);
    return path;
  }

  it("deletes the files of cards that no longer exist and KEEPS the live card's", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    const ghost = "dddddddd-0000-0000-0000-000000000000";
    await stale(history.SDK_HISTORY_DIR, `${ghost}.ndjson`, '{"type":"user","text":"conversa de um card morto"}\n');
    await stale(provenance.PROVENANCE_DIR, `${ghost}.ndjson`, '{"at":1,"key":"x","origin":{"kind":"owner","name":"c"}}\n');
    await stale(inflight.SDK_INFLIGHT_DIR, `${ghost}.json`, '{"startedAt":1,"attempts":0}');
    await stale(catalog.SDK_CATALOG_DIR, `${ghost}.json`, '{"type":"catalog","commands":[]}');
    await stale(lastContext.SDK_CONTEXT_DIR, `${ghost}.json`, '{"sessionId":"s-1","info":{"usedTokens":1,"maxTokens":2}}');

    const summary = await purge.sweepOrphanCardData();

    expect(summary.dataFiles).toBe(5);
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([`${card.id}.ndjson`]);
    expect(await dataFiles(provenance.PROVENANCE_DIR)).toEqual([`${card.id}.ndjson`]);
    expect(await dataFiles(inflight.SDK_INFLIGHT_DIR)).toEqual([`${card.id}.json`]);
    expect(await dataFiles(catalog.SDK_CATALOG_DIR)).toEqual([`${card.id}.json`]);
    expect(await dataFiles(lastContext.SDK_CONTEXT_DIR)).toEqual([`${card.id}.json`]);
    // The live card's conversation is untouched.
    expect(await history.readHistory(card.id)).toHaveLength(2);
  });

  it("recolhe os tmps de escrita atômica que um SIGKILL deixou — do card vivo, do morto e do board", async () => {
    const { card } = await seed();
    await fillCard(card.id);
    const ghost = "dddddddd-0000-0000-0000-000000000000";
    await stale(history.SDK_HISTORY_DIR, `${card.id}.ndjson.4242.0a1b2c3d.tmp`);
    await stale(history.SDK_HISTORY_DIR, `${ghost}.ndjson.4242.0a1b2c3d.tmp`);
    await stale("", "board.json.4242.0a1b2c3d.tmp");
    // A write IN PROGRESS (mtime of now) is not garbage: it stays.
    await writeFile(join(dir, "users.json.4243.deadbeef.tmp"), "{}", "utf8");

    await purge.sweepOrphanCardData();

    expect(await dataFiles(history.SDK_HISTORY_DIR)).toEqual([`${card.id}.ndjson`]);
    const root = await readdir(dir);
    expect(root).not.toContain("board.json.4242.0a1b2c3d.tmp");
    expect(root).toContain("users.json.4243.deadbeef.tmp");
    expect(await history.readHistory(card.id)).toHaveLength(2);
  });

  it("drops the queued messages of a card that no longer exists", async () => {
    const { card } = await seed();
    await outbox.queueMessage(card.id, "fica");
    // A queue whose card was deleted straight out of board.json (an older delete).
    await reg.removeCard(card.id);

    const summary = await purge.sweepOrphanCardData();
    expect(summary.outboxQueues).toBe(1);
    expect(await outbox.pendingMessages(card.id)).toEqual([]);
  });

  it("does NOTHING when the board cannot be read — every artifact would look like an orphan", async () => {
    await stale(history.SDK_HISTORY_DIR, "dddddddd-0000-0000-0000-000000000000.ndjson", "{}\n");
    vi.spyOn(reg, "listAllCards").mockRejectedValue(new Error("board.json is unreadable"));

    const summary = await purge.sweepOrphanCardData();

    expect(summary).toMatchObject({ dataFiles: 0, runnerArtifacts: 0 });
    expect(await dataFiles(history.SDK_HISTORY_DIR)).toHaveLength(1);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("sweeps the runner from the listing, and a dead runner still lets the data dir be cleaned", async () => {
    const ghost = "dddddddd-0000-0000-0000-000000000000";
    await stale(history.SDK_HISTORY_DIR, `${ghost}.ndjson`, "{}\n");
    const old = (Date.now() - 48 * 60 * 60_000) / 1000;
    runScript
      .mockResolvedValueOnce({ stdout: `upload\t/work/.uploads/${ghost}\t${old}\n`, stderr: "" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const summary = await purge.sweepOrphanCardData();
    expect(summary.dataFiles).toBe(1);
    expect(summary.runnerArtifacts).toBe(1);
    expect(scripts()[1]).toContain(`rm -rf '/work/.uploads/${ghost}'`);
    // And the prompt history of dead card cwds in every profile's .claude.json.
    expect(scripts()[2]).toContain(".claude.json");

    // And now with the runner down.
    await stale(history.SDK_HISTORY_DIR, "eeeeeeee-0000-0000-0000-000000000000.ndjson", "{}\n");
    runScript.mockRejectedValue(new Error("host is down"));
    const second = await purge.sweepOrphanCardData();
    expect(second.runnerFailed).toBe(true);
    expect(second.dataFiles).toBe(1);
  });
});

/**
 * THE CLEANUP MUST NOT TOUCH dev/prod EITHER. What it deletes comes from the orphan folder's NAME
 * (`/work/<repo>-worktrees/<slug>`), and the name only produces `card/<slug>` — never the branch that was
 * inside that worktree.
 */
describe("the sweep never deletes a person's branch", () => {
  it("only ever forms card/<slug> from the directory name", () => {
    const s = purge.buildOrphanPurgeScript(CONTAINER, [
      { kind: "worktree", path: "/work/acme--erp-aux-worktrees/um-card", mtimeMs: 0 },
    ]);
    expect(s).toContain(`branch -D 'card/um-card'`);
    for (const branch of ["'dev'", "'prod'", "'main'", "'master'"]) {
      expect(s).not.toContain(`branch -D ${branch}`);
    }
  });

  it("a worktree that had dev checked out loses the directory, not the branch", () => {
    const s = purge.buildOrphanPurgeScript(CONTAINER, [
      { kind: "worktree", path: "/work/acme--erp-aux-worktrees/dev", mtimeMs: 0 },
    ]);
    // The slug happens to be "dev" — the branch line is still namespaced, and `card/dev` is a
    // vibehub branch, never the real `dev`.
    expect(s).toContain(`branch -D 'card/dev'`);
    expect(s).not.toContain(`branch -D 'dev'`);
    expect(s).toContain(`rm -rf '/work/acme--erp-aux-worktrees/dev'`);
  });
});

/**
 * NEVER `dev`, NEVER `prod` — through the REAL deletion path.
 *
 * The tests above cover the pieces (the caller's rule, the script builder's guard, the cleanup).
 * This one covers what the button does: `purgeCard` on a card pointed at a real branch. If some
 * day someone wires branch deletion back in at another point of the path, this is where it breaks.
 */
describe("purgeCard nunca apaga a branch de uma pessoa", () => {
  const PROTEGIDAS = ["dev", "prod", "main", "master", "release/1.0", "feat/pdv", "hotfix/nfe"];

  it("um card em dev/prod/main perde a worktree e NENHUMA branch", async () => {
    const { project } = await seed();
    for (const branch of PROTEGIDAS) {
      const card = await reg.createCard({ projectId: project.id, title: `card em ${branch}` });
      await reg.updateCard(card.id, { branch });
      runScript.mockClear();

      const report = await purge.purgeCard(card.id, "cesar");

      // The deletion happens in full...
      expect(report?.incomplete).toEqual([]);
      expect(await reg.getCard(card.id)).toBeUndefined();
      const s = allScripts();
      expect(s).toContain("worktree remove --force");
      // ...and no `branch -D` goes out, in any way: neither the protected one nor any other.
      expect(s).not.toContain("branch -D");
      expect(s).not.toContain(`'${branch}'`);
    }
  });

  it("o card comum continua perdendo a SUA branch — a trava não desligou a feature", async () => {
    const { card } = await seed();
    await purge.purgeCard(card.id);
    expect(allScripts()).toContain(`branch -D 'card/${card.worktreeSlug}'`);
  });

  it("nenhum script que a purga manda pro runner pode carregar um `branch -D` fora de card/", async () => {
    const { project } = await seed();
    const emDev = await reg.createCard({ projectId: project.id, title: "em dev" });
    await reg.updateCard(emDev.id, { branch: "dev" });
    const normal = await reg.createCard({ projectId: project.id, title: "normal" });
    runScript.mockClear();
    await purge.purgeCard(emDev.id);
    await purge.purgeCard(normal.id);

    // Sweeps EVERY branch deletion line of ALL the scripts sent: each one has to be
    // in the `card/` namespace. A new line at any point of the path falls into this loop.
    const linhas = allScripts().split("\n").filter((l) => l.includes("branch -D"));
    expect(linhas.length).toBeGreaterThan(0);
    for (const linha of linhas) expect(linha).toMatch(/branch -D 'card\//);
  });
});
