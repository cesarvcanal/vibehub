import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SendOpts, SendResult } from "../maestro/maestro.js";
import type { PublicUser } from "../../auth/users.js";
import type { MergeGate, SubmittedFinding } from "./model.js";
import type { PrReview } from "../maestro/deliver.js";
import type { LogLine } from "../../utils/logger.js";
import { writeInflightOwnerHeartbeat } from "../../testkit/inflightOwner.js";
import { fakeDriverChild } from "../../testkit/fakeDriverChild.js";
import { mockHostExecutor } from "../../testkit/fakeHost.js";
import { installStrictlyIncreasingClock } from "../../testkit/clock.fixture.js";

/**
 * PR REVIEW ORCHESTRATOR — the reviewer <-> author relay. The board, the reviews store and the event log
 * are REAL (temporary directory); what goes out to the runner is mocked at the module's boundary:
 * `sendToTerminal` (typing into the card), `recordCardActor` (the identity that lands on the runner),
 * `resumeCard` (recreating the session) and `deliver` (which can never be called: the AI does not merge).
 *
 * The send mock calls `beforeDeliver` before "delivering", like the real one: it is what proves the
 * order "actor first, text after".
 */

let dir = "";
/** The order of what happened at the boundary: `actor:<user>:<card>`, `resume:<card>`, `send:<card>`. */
const calls: string[] = [];
let sendFailure: Error | null = null;
const failingSend: { cardId: string | null; error: Error } = { cardId: null, error: new Error("paused") };
const injected = {
  usageWaitsReadFailures: 0, openReviewsReadFailures: 0, reviewReadFailures: 0, userGitFailure: null as Error | null, reviewsReadFailure: null as Error | null,
  reviewWriteFailure: null as { skip: number } | null,
};
/** Runs once before the next send (the race "the review moved while the text was going out"). */
let sendHook: (() => Promise<void>) | null = null;
/** The real board, so the mock refuses a paused card like the real `sendToTerminal` (`wake` does not unpause). */
let boardRef: { getCard: (id: string) => Promise<{ title: string; column: string; pausedAt?: number | null } | undefined> } | null = null;
const send = vi.fn(async (cardId: string, _text: string, opts: SendOpts = {}): Promise<SendResult> => {
  const hook = sendHook;
  sendHook = null;
  if (hook) await hook();
  if (sendFailure) throw sendFailure;
  if (failingSend.cardId === cardId) throw failingSend.error;
  const card = await boardRef?.getCard(cardId);
  const { AsleepCardRefusal } = await import("../maestro/maestro.js");
  const { getCard, hasLiveSession } = await import("../board/registry.js");
  if (opts.wake && card && (card.pausedAt || card.column === "paused")) {
    throw new AsleepCardRefusal("paused", `card "${card.title}" was paused on purpose and is not woken by a message`);
  }
  const liveCard = await getCard(cardId);
  if (opts.wake && liveCard?.column === "done" && !hasLiveSession(liveCard)) {
    throw new AsleepCardRefusal("done", `card "${liveCard.title}" is finished and asleep`);
  }
  await opts.beforeDeliver?.();
  calls.push(`send:${cardId}`);
  return { sent: true, cardId, title: "", project: "" };
});
const actor = vi.fn(async (user: PublicUser | null, cardId: string): Promise<void> => {
  calls.push(`actor:${user?.id ?? "null"}:${cardId}`);
  if (user) await (await import("../board/registry.js")).stampCardActor(cardId, user.id);
});
let reopen: ((cardId: string) => Promise<unknown>) | null = null;
const loadedOrchestrator: { module: typeof import("./orchestrator.js") | null } = { module: null };
const resume = vi.fn(async (cardId: string) => {
  calls.push(`resume:${cardId}`);
  return await reopen?.(cardId);
});
const deliverSpy = vi.fn(async () => ({ merged: true }));
let approvalNow: boolean | null = true;
const prApproval = vi.fn(async (_cardId: string, _prUrl: string, _sha: string) => approvalNow);
const githubReviews: { now: PrReview[] | null } = { now: [] };
const prReviews = vi.fn<(cardId: string, prUrl: string) => Promise<PrReview[] | null>>(async () => githubReviews.now);
type MergeOutcome = import("./merge.js").ReviewMergeOutcome;
const REFUSED_NOT_READY: MergeOutcome = { kind: "refused", status: 409, reason: "not_ready", error: "não pronta" };
let mergeAnswer: MergeOutcome = REFUSED_NOT_READY;
const mergeSpy = vi.fn(async (_reviewId: string, _userId: string): Promise<MergeOutcome> => mergeAnswer);
/** The PR on GitHub, as `readPrState` would read it: the head (null = a read that failed) and the state. */
let prHeadNow: string | null = null;
let prStateNow: "OPEN" | "MERGED" | "CLOSED" = "OPEN";
const githubPr: { mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" } = { mergeable: "MERGEABLE" };
const prHead = vi.fn(async () => (prHeadNow ? { state: prStateNow, headSha: prHeadNow, mergeable: githubPr.mergeable } : null));
const prDiff = { unchanged: false };
const prDiffUnchanged = vi.fn<(cardId: string, prUrl: string, base: string, fromSha: string, toSha: string) => Promise<boolean>>(
  async () => prDiff.unchanged,
);
/** O veredito do gate do merge no commit aprovado (`gateAtCommit`); `gateGate` segura a resposta até ser solta. */
const mergeGateVerdict: { answer: { passed: boolean; output: string; noVerifyScript?: true; notRun?: true } } = { answer: { passed: true, output: "" } };
let gateGate: Promise<void> | null = null;
const gateSpy = vi.fn<(cardId: string, prUrl: string, sha: string, base: string) => Promise<typeof mergeGateVerdict.answer>>(async () => {
  if (gateGate) await gateGate;
  return mergeGateVerdict.answer;
});
const afterMerged = vi.fn(async (_cardId: string, _prUrl: string, _base: string, _branch: string) => "deleted" as const);
const prPeople = vi.fn(async (_cardId: string, _prUrl: string, people: { assignee?: string; reviewer?: string }) => ({
  ...(people.assignee ? { assignee: "ok" as const } : {}), ...(people.reviewer ? { reviewer: "ok" as const } : {}),
}));

const USERS: Record<string, PublicUser> = {
  "u-autor": { id: "u-autor", username: "autor", role: "member", createdAt: "" },
  "u-revisor": { id: "u-revisor", username: "revisor", role: "member", createdAt: "" },
  "u-merger": { id: "u-merger", username: "merger", role: "owner", createdAt: "" },
};
let accountOf: Record<string, string | undefined> = {};

async function load() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  vi.doMock("../maestro/maestro.js", async () => ({
    ...(await vi.importActual<typeof import("../maestro/maestro.js")>("../maestro/maestro.js")),
    sendToTerminal: send,
  }));
  vi.doMock("../board/actor.js", async () => ({
    ...(await vi.importActual<typeof import("../board/actor.js")>("../board/actor.js")),
    recordCardActor: actor,
  }));
  vi.doMock("../board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../board/workspace.js")>("../board/workspace.js")),
    resumeCard: resume,
  }));
  vi.doMock("../maestro/deliver.js", async () => {
    const actual = await vi.importActual<typeof import("../maestro/deliver.js")>("../maestro/deliver.js");
    return {
      ...actual,
      deliver: deliverSpy,
      readPrState: prHead,
      readPrDiffUnchanged: prDiffUnchanged,
      readPrApproval: prApproval,
      readPrReviews: prReviews,
      deliverService: { ...actual.deliverService, afterPrMerged: afterMerged },
      gateAtCommit: gateSpy,
      setPrPeople: prPeople,
    };
  });
  vi.doMock("./merge.js", async () => ({
    ...(await vi.importActual<typeof import("./merge.js")>("./merge.js")),
    mergeReviewedPr: mergeSpy,
  }));
  vi.doMock("../../auth/users.js", async () => ({
    ...(await vi.importActual<typeof import("../../auth/users.js")>("../../auth/users.js")),
    findUser: async (id: string) => USERS[id] ?? null,
  }));
  vi.doMock("../../auth/userGit.js", async () => ({
    ...(await vi.importActual<typeof import("../../auth/userGit.js")>("../../auth/userGit.js")),
    linkedAccountSlug: async (id: string | undefined) => (id ? accountOf[id] : undefined),
    getUserGit: async (id: string) => {
      if (injected.userGitFailure) throw injected.userGitFailure;
      return (await vi.importActual<typeof import("../../auth/userGit.js")>("../../auth/userGit.js")).getUserGit(id);
    },
  }));
  vi.doMock("./store.js", async () => {
    const actual = await vi.importActual<typeof import("./store.js")>("./store.js");
    return {
      ...actual,
      listReviewsForCards: async (cardIds: string[]) => {
        if (injected.reviewsReadFailure) throw injected.reviewsReadFailure;
        return await actual.listReviewsForCards(cardIds);
      },
      listOpenReviews: async () => {
        if (injected.openReviewsReadFailures > 0) {
          injected.openReviewsReadFailures -= 1;
          throw new Error("store unreadable");
        }
        return await actual.listOpenReviews();
      },
      mutateReview: async (...args: Parameters<typeof actual.mutateReview>) => {
        const writeFailure = injected.reviewWriteFailure;
        if (writeFailure && writeFailure.skip > 0) writeFailure.skip -= 1;
        else if (writeFailure) {
          injected.reviewWriteFailure = null;
          throw new Error("store unwritable");
        }
        return await actual.mutateReview(...args);
      },
      getReview: async (reviewId: string) => {
        if (injected.reviewReadFailures > 0) {
          injected.reviewReadFailures -= 1;
          throw new Error("store unreadable");
        }
        return await actual.getReview(reviewId);
      },
      listReviewsWaitingUsageLimit: async () => {
        if (injected.usageWaitsReadFailures > 0) {
          injected.usageWaitsReadFailures -= 1;
          throw new Error("store unreadable");
        }
        return await actual.listReviewsWaitingUsageLimit();
      },
    };
  });
  const registry = await import("../board/registry.js");
  registry.resetForTesting();
  reopen = (cardId) => registry.applyOpenTerminal(cardId);
  boardRef = registry;
  const events = await import("../events/cardEvents.js");
  const store = await import("./store.js");
  const orch = await import("./orchestrator.js");
  loadedOrchestrator.module = orch;
  const maestro = await import("../maestro/maestro.js");
  return { registry, events, store, orch, maestro };
}
type Loaded = Awaited<ReturnType<typeof load>>;

const PR = { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "dev", branch: "card/login-ab12" };
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
const BLOCKER: SubmittedFinding = {
  severity: "blocking",
  title: "token vaza no log",
  file: "src/auth.ts",
  line: 42,
  proof: { kind: "failing_test", ref: "src/auth.test.ts:12" },
  problem: "o token da sessão sai inteiro no log de login",
  fix: "tirar o token do logger.info",
  scope: "pr",
};
const SUGGESTION: SubmittedFinding = { severity: "suggestion", title: "nome de variável confuso" };
const QUESTION: SubmittedFinding = { severity: "question", title: "a sessão expira no meio do checkout?" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-review-orch-"));
  calls.length = 0;
  sendFailure = null;
  failingSend.cardId = null;
  sendHook = null;
  prReviews.mockClear();
  githubReviews.now = [];
  injected.usageWaitsReadFailures = 0;
  injected.openReviewsReadFailures = 0;
  injected.reviewReadFailures = 0;
  injected.reviewWriteFailure = null;
  injected.reviewsReadFailure = null;
  injected.userGitFailure = null;
  accountOf = { "u-revisor": "mussa" };
  send.mockClear();
  actor.mockClear();
  resume.mockClear();
  deliverSpy.mockClear();
  mergeSpy.mockClear();
  mergeAnswer = REFUSED_NOT_READY;
  prApproval.mockClear();
  approvalNow = true;
  prHead.mockClear();
  prHeadNow = null;
  prStateNow = "OPEN";
  githubPr.mergeable = "MERGEABLE";
  prDiffUnchanged.mockClear();
  prDiff.unchanged = false;
  afterMerged.mockClear();
  prPeople.mockClear();
  gateSpy.mockClear();
  mergeGateVerdict.answer = { passed: true, output: "" };
  gateGate = null;
});
afterEach(async () => {
  loadedOrchestrator.module?.cancelHumanDecisionsNotices();
  loadedOrchestrator.module?.cancelMergeGateChecks();
  loadedOrchestrator.module = null;
  for (const m of [
    "../maestro/maestro.js", "../board/actor.js", "../board/workspace.js", "../maestro/deliver.js",
    "../../auth/users.js", "../../auth/userGit.js", "./merge.js", "./store.js",
  ]) vi.doUnmock(m);
  // Closing a review sends the reviewer's card to done, and its "completed" is recorded in a
  // microtask: one of those writes may arrive together with the rm.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

async function seed(o: Loaded) {
  const project = await o.registry.createProject({
    name: "widgets", repoFullName: "acme/widgets", cloneUrl: "https://github.com/acme/widgets.git", baseBranch: "main",
  });
  await o.registry.createAccount({ name: "Mussa" });
  const author = await o.registry.createCard({ projectId: project.id, title: "Login" });
  await o.registry.recordCardPr(author.id, PR);
  return { project, author: (await o.registry.getCard(author.id))! };
}

/** A started review, with round 1's send already out of the counters. */
async function started(o: Loaded) {
  const { author } = await seed(o);
  const review = await o.orch.startReview({
    cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
  });
  send.mockClear();
  calls.length = 0;
  return { author, review };
}

const lastText = (): string => String(send.mock.calls.at(-1)?.[1] ?? "");
const isReviewNewsAlone = (text: string): boolean =>
  text.includes("A revisão deste PR tem novidade que você ainda não respondeu") && !text.includes("Lista fechada");
const readTextsSentTo = (cardId: string): string[] => send.mock.calls.filter(([target]) => target === cardId).map(([, text]) => String(text));
const readOrdersSentTo = (cardId: string): string[] =>
  send.mock.calls.filter(([target, text]) => target === cardId && !isReviewNewsAlone(String(text))).map(([, text]) => String(text));
const lastOpts = (): SendOpts => (send.mock.calls.at(-1)?.[2] ?? {}) as SendOpts;

async function messagesOn(o: Loaded, cardId: string) {
  return (await o.events.eventsAfter(0)).events.filter((e) => e.kind === "message" && e.cardId === cardId);
}

describe("iniciar a revisão", () => {
  it("iniciar cria o card do revisor e manda a rodada 1 pra ele", async () => {
    const o = await load();
    const { author } = await seed(o);
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });

    expect(review).toMatchObject({
      cardId: author.id, projectId: author.projectId, prNumber: 7, prUrl: PR.url, prBranch: PR.branch, base: "dev",
      reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger",
      round: 1, phase: "reviewing", findings: [], nudges: 0,
    });
    // the reviewer's card: on the reviewer's account, born from the PR's branch, linked to the author
    const reviewer = await o.registry.getCard(review.reviewerCardId);
    expect(reviewer).toMatchObject({ reviewOf: author.id, accountSlug: "mussa", base: PR.branch, projectId: author.projectId });
    expect(await o.store.getReview(review.id)).toMatchObject({ reviewerCardId: reviewer!.id });

    // round 1 goes to the reviewer's card, with the reviewer as actor before the text
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(reviewer!.id);
    expect(calls).toEqual([`actor:u-revisor:${reviewer!.id}`, `send:${reviewer!.id}`]);
    const text = lastText();
    for (const piece of [
      'skill "code-review"', "PR #7", PR.url, review.id, "rodada 1.", `reset --hard origin/${PR.branch}`,
      "git rev-parse HEAD", `git push origin HEAD:${PR.branch}`, "--comment", "vibehub_review_submit", `card: "${reviewer!.id}"`,
      "Não mergeie o PR por conta própria", "teste que falha", "question",
    ]) expect(text).toContain(piece);
    expect(lastOpts()).toMatchObject({
      wake: true, requireAgent: true, readyWaitMs: o.maestro.SEND_READY_WAIT_MS,
      origin: { kind: "system", name: "revisão de PR" },
    });
    expect(review.log.length).toBeGreaterThan(0);
  });

  it("entregar a rodada com o chat do card revisor vivo não manda ao runner nenhuma sondagem da frota", async () => {
    const hostScripts: string[] = [];
    mockHostExecutor(async (script) => {
      hostScripts.push(script);
      return { stdout: "[]", stderr: "" };
    });
    onTestFinished(() => { vi.doUnmock("../../runtime/host.js"); });
    const o = await load();
    const { review } = await started(o);
    const manager = await import("../sdk/manager.js");
    const driver = fakeDriverChild();
    manager.setDriverSpawnerForTesting(() => driver as never);
    onTestFinished(() => {
      manager.resetSdkSessionsForTesting();
      manager.setDriverSpawnerForTesting(null);
    });
    manager.ensureDriverSession({
      cardId: review.reviewerCardId, label: "revisor", command: { file: "docker", args: ["exec"] }, transcriptDir: "/root/.claude/projects/p",
    });
    driver.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "session", sessionId: "s1" })}\n`));
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(after).toMatchObject({ phase: "fixing", lastSubmitRound: 1 });
    expect(hostScripts.filter((script) => script.includes("subagents/workflows"))).toHaveLength(0);
  });

  it("os textos do revisor mandam chamar a ferramenta mesmo se o gh pr review falhar", async () => {
    const o = await load();
    const { author } = await seed(o);
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    const round1 = lastText();
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2,
    });
    const delta = lastText();
    expect(delta).toContain("rodada 2.");
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed" }], headSha: SHA2, summary: "r2",
    });
    const approve = lastText();
    expect(approve).toContain("--approve");

    // GitHub refuses a review of one's own PR (or permission is missing): an AI that stopped there would lock the round
    for (const text of [round1, delta]) {
      expect(text).toContain("Se o `gh pr review` falhar");
      expect(text).toContain("chame vibehub_review_submit mesmo assim, com o erro no summary");
    }
    expect(approve).toContain("Se o `gh pr review` falhar");
    expect(approve).toContain("chame vibehub_report mesmo assim, com o erro no summary");
  });

  it("o card do revisor nasce do revisor, sem compartilhamento, e o card do autor não ganha nenhum", async () => {
    const o = await load();
    const { author } = await seed(o);

    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", requesterUserId: "u-autor", by: "u-autor",
    });

    expect((await o.registry.getCard(review.reviewerCardId))?.ownerUserId).toBe("u-revisor");
    expect(await o.registry.sharesForTarget("card", review.reviewerCardId)).toEqual([]);
    expect(await o.registry.sharesForTarget("card", author.id)).toEqual([]);
  });

  it("PR mergeado não pode ser revisado", async () => {
    const o = await load();
    const { author } = await seed(o);
    const base = { cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor" };
    await o.registry.markCardPrMerged(author.id, PR.base, 7, Date.now());

    await expect(o.orch.startReview(base)).rejects.toThrow(/pr_mergeado/);
    // refused before creating the reviewer's card, writing the review or talking to any AI
    expect((await o.registry.listAllCards()).filter((c) => c.reviewOf)).toEqual([]);
    expect(await o.store.activeReviewFor(author.id)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    // a new PR in the same base slot is another PR: the merged mark belonged to the old one
    await o.registry.recordCardPr(author.id, { ...PR, number: 8, url: "https://github.com/acme/widgets/pull/8" });
    await expect(o.orch.startReview({ ...base, prNumber: 8 })).resolves.toMatchObject({ prNumber: 8 });
  });

  it("iniciar recusa revisor igual ao autor, card sem o PR, revisão já ativa e revisor sem conta", async () => {
    const o = await load();
    const { author } = await seed(o);
    const base = { cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor" };
    await expect(o.orch.startReview({ ...base, reviewerUserId: "u-autor" })).rejects.toThrow(/revisor_igual_autor/);
    await expect(o.orch.startReview({ ...base, prNumber: 99 })).rejects.toThrow(/sem_pr/);
    accountOf = {};
    await expect(o.orch.startReview(base)).rejects.toThrow(/revisor_sem_conta/);
    // none of this left a reviewer card or a review behind
    expect((await o.registry.listAllCards()).filter((c) => c.reviewOf)).toEqual([]);
    expect(await o.store.activeReviewFor(author.id)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    accountOf = { "u-revisor": "mussa" };
    await o.orch.startReview(base);
    await expect(o.orch.startReview(base)).rejects.toThrow(/revisao_ativa/);
    // two clicks at the same time: only one gets through
    const other = await o.registry.createCard({ projectId: author.projectId, title: "Outro" });
    await o.registry.recordCardPr(other.id, { ...PR, number: 8, url: "https://github.com/acme/widgets/pull/8" });
    const twice = await Promise.allSettled([
      o.orch.startReview({ ...base, cardId: other.id, prNumber: 8 }),
      o.orch.startReview({ ...base, cardId: other.id, prNumber: 8 }),
    ]);
    expect(twice.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(String((twice.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/revisao_ativa/);
    expect((await o.registry.listAllCards()).filter((c) => c.reviewOf === other.id)).toHaveLength(1);
  });
});

describe("PR anexado: a correção roda no card da branch do PR, ou num card de correção na conta do autor", () => {
  const ATTACHED = {
    number: 599, url: "https://github.com/acme/widgets/pull/599", base: "dev", branch: "feat/aviso", author: "albert-gh", title: "Aviso não saiu",
  };
  const ROLES = { prNumber: 599, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", requesterUserId: "u-merger", by: "u-merger" };

  async function seedHub(o: Loaded) {
    const project = await o.registry.createProject({
      name: "widgets", repoFullName: "acme/widgets", cloneUrl: "https://github.com/acme/widgets.git", baseBranch: "main",
    });
    await o.registry.createAccount({ name: "Mussa" });
    await o.registry.createAccount({ name: "Albert" });
    accountOf = { "u-revisor": "mussa", "u-autor": "albert" };
    const hub = await o.registry.createCard({ projectId: project.id, title: "Revisar PRs do Albert" });
    await o.registry.attachCardPrs(hub.id, [ATTACHED]);
    return { project, hub };
  }

  it("cria o card de correção na conta do autor, na branch do PR, e a revisão aponta pra ele com o card que anexou", async () => {
    const o = await load();
    const { project, hub } = await seedHub(o);
    const before = (await o.registry.listCards(project.id)).length;
    const review = await o.orch.startReview({ cardId: hub.id, ...ROLES });

    expect(review.cardId).not.toBe(hub.id);
    expect(review).toMatchObject({ hubCardId: hub.id, prNumber: 599, prBranch: "feat/aviso", base: "dev", prUrl: ATTACHED.url });
    const fix = await o.registry.getCard(review.cardId);
    expect(fix).toMatchObject({
      projectId: project.id, branch: "feat/aviso", base: "dev", accountSlug: "albert", column: "waiting", title: "Correção PR #599 · Aviso não saiu",
    });
    expect(fix?.reviewOf).toBeUndefined();
    // the PR lives on the fix card as delivered by it (it is what deliver and the GitHub check read)
    expect(fix?.prs).toEqual([expect.objectContaining({ number: 599, branch: "feat/aviso", base: "dev" })]);
    expect(fix?.prs?.[0]?.attached).toBeUndefined();
    // the reviewer reviews the fix card, on the PR's branch
    expect(await o.registry.getCard(review.reviewerCardId)).toMatchObject({ reviewOf: fix!.id, base: "feat/aviso", accountSlug: "mussa" });
    // visible on the board: the hub, the fix card (the reviewer's stays hidden)
    expect((await o.registry.listCards(project.id)).length).toBe(before + 2);
    // a rodada 1 sai pro revisor
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    // the author and the merger get work on the fix card (the author is its actor at each relay; the merger merges from there)
    const shared = (await o.registry.sharesForTarget("card", fix!.id)).filter((x) => x.level === "work").map((x) => x.userId);
    expect(shared).toContain("u-autor");
  });

  it("a lista de correção vai ao card de correção, com o autor como ator", async () => {
    const o = await load();
    const { hub } = await seedHub(o);
    const review = await o.orch.startReview({ cardId: hub.id, ...ROLES });
    send.mockClear();
    calls.length = 0;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "1 bloqueante" });
    expect(send.mock.calls.at(-1)![0]).toBe(review.cardId);
    expect(calls).toEqual([`actor:u-autor:${review.cardId}`, `send:${review.cardId}`]);
    // and the fix card answers as the review's author
    const after = await o.orch.submitAuthorResponse(review.cardId, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "abc1234", reply: "tirei" }], headSha: SHA2,
    });
    expect(after).toMatchObject({ phase: "reviewing", round: 2 });
  });

  it("reaproveita o card que já trabalha a branch do PR, sem criar outro", async () => {
    const o = await load();
    const { project, hub } = await seedHub(o);
    const albert = await o.registry.createCard({ projectId: project.id, title: "Aviso" }, { branch: "feat/aviso" });
    const before = (await o.registry.listCards(project.id)).length;
    const review = await o.orch.startReview({ cardId: hub.id, ...ROLES });
    expect(review).toMatchObject({ cardId: albert.id, hubCardId: hub.id });
    expect((await o.registry.listCards(project.id)).length).toBe(before + 1);
    // Albert's card does not get the PR recorded on top of its own delivery slot
    expect((await o.registry.getCard(albert.id))?.prs).toBeUndefined();
  });

  it("card concluído na branch não conta: nasce o card de correção", async () => {
    const o = await load();
    const { project, hub } = await seedHub(o);
    const old = await o.registry.createCard({ projectId: project.id, title: "Aviso velho" }, { branch: "feat/aviso", column: "done" });
    const review = await o.orch.startReview({ cardId: hub.id, ...ROLES });
    expect(review.cardId).not.toBe(old.id);
    expect(review.cardId).not.toBe(hub.id);
  });

  it("o próprio card que anexou, se está na branch do PR, é o do autor (sem hubCardId)", async () => {
    const o = await load();
    const { project } = await seedHub(o);
    const self = await o.registry.createCard({ projectId: project.id, title: "Eu mesmo" }, { branch: "feat/aviso" });
    await o.registry.attachCardPrs(self.id, [ATTACHED]);
    const review = await o.orch.startReview({ cardId: self.id, ...ROLES });
    expect(review.cardId).toBe(self.id);
    expect(review.hubCardId).toBeUndefined();
  });

  it("autor sem conta Claude própria: autor_sem_conta, nenhum card criado", async () => {
    const o = await load();
    const { project, hub } = await seedHub(o);
    accountOf = { "u-revisor": "mussa" };
    const before = (await o.registry.listAllCards()).length;
    await expect(o.orch.startReview({ cardId: hub.id, ...ROLES })).rejects.toThrow(/autor_sem_conta/);
    expect((await o.registry.listAllCards()).length).toBe(before);
    expect(await o.store.listReviewsFollowedBy([hub.id])).toEqual([]);
    expect(project).toBeDefined();
  });

  it("PR com análise aberta não ganha revisão de duas IAs, e um card de análise não é revisado", async () => {
    const o = await load();
    const { author } = await seed(o);
    accountOf = { "u-revisor": "mussa" };
    const base = { cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor" };
    const analysis = await o.registry.createAnalysisCard({ projectId: author.projectId, accountSlug: undefined, prBranch: PR.branch, title: "Análise PR #7" });
    await o.registry.recordCardPr(analysis.id, PR);
    // the analysis pushes onto the PR: a review would see its head move under it
    await expect(o.orch.startReview(base)).rejects.toThrow(/analise_ativa/);
    // and the analysis card has no merge-only, so a review started on it could never be merged
    await expect(o.orch.startReview({ ...base, cardId: analysis.id })).rejects.toThrow(/card_de_analise/);
    expect((await o.registry.listAllCards()).filter((c) => c.reviewOf)).toEqual([]);
    // the analysis done, the PR can be reviewed
    await o.registry.updateCard(analysis.id, { column: "done" });
    await expect(o.orch.startReview(base)).resolves.toMatchObject({ prNumber: 7 });
  });

  it("análise cuja frota não rodou não segura a revisão de duas IAs, mesmo com o card de análise reativado", async () => {
    const o = await load();
    const { author } = await seed(o);
    accountOf = { "u-revisor": "mussa" };
    const base = { cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor" };
    const analysis = await o.registry.createAnalysisCard({ projectId: author.projectId, accountSlug: undefined, prBranch: PR.branch, title: "Análise PR #7" });
    await o.registry.recordCardPr(analysis.id, PR);
    const reportService = await import("./analysisReport.js");
    await reportService.recordAnalysisReport(analysis.id, {
      headSha: "a".repeat(40), stage: "fleet_unavailable", summary: "frota indisponível", dimensions: [], findings: [],
      refutedCount: 0, unavailableReason: "Workflow desligado",
    });
    await o.registry.applyCardStatus(analysis.id, "working");
    expect((await o.registry.getCard(analysis.id))?.column).not.toBe("done");
    await expect(o.orch.startReview(base)).resolves.toMatchObject({ prNumber: 7 });
  });

  it("análise com o relatório analysed gravado segura a revisão de duas IAs", async () => {
    const o = await load();
    const { author } = await seed(o);
    accountOf = { "u-revisor": "mussa" };
    const base = { cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor" };
    const analysis = await o.registry.createAnalysisCard({ projectId: author.projectId, accountSlug: undefined, prBranch: PR.branch, title: "Análise PR #7" });
    await o.registry.recordCardPr(analysis.id, PR);
    const reportService = await import("./analysisReport.js");
    await reportService.recordAnalysisReport(analysis.id, {
      headSha: "a".repeat(40), stage: "analysed", summary: "sem achados", dimensions: [{ key: "codeReview", status: "ran" }], findings: [],
      refutedCount: 0,
    });
    await expect(o.orch.startReview(base)).rejects.toThrow(/analise_ativa/);
  });

  it("o mesmo PR anexado em dois cards não ganha duas revisões", async () => {
    const o = await load();
    const { project, hub } = await seedHub(o);
    const other = await o.registry.createCard({ projectId: project.id, title: "Outro" });
    await o.registry.attachCardPrs(other.id, [ATTACHED]);
    await o.orch.startReview({ cardId: hub.id, ...ROLES });
    await expect(o.orch.startReview({ cardId: other.id, ...ROLES })).rejects.toThrow(/revisao_ativa/);
  });

  it("falha depois de criar o card de correção leva ele junto", async () => {
    const o = await load();
    const { hub } = await seedHub(o);
    // the reviewer's account does not exist: the reviewer's card is not born, and the fix card had already been born
    accountOf = { "u-revisor": "fantasma", "u-autor": "albert" };
    const before = (await o.registry.listAllCards()).length;
    await expect(o.orch.startReview({ cardId: hub.id, ...ROLES })).rejects.toThrow(/does not exist/);
    expect((await o.registry.listAllCards()).length).toBe(before);
  });

  it("o card que anexou recebe os avisos de fase e vê o PR mergeado", async () => {
    const o = await load();
    const { hub } = await seedHub(o);
    const review = await o.orch.startReview({ cardId: hub.id, ...ROLES });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    expect((await messagesOn(o, hub.id)).length).toBe(1);
    await o.orch.markReviewMerged(review.id, "merger");
    expect((await messagesOn(o, hub.id)).length).toBe(2);
    expect((await o.registry.getCard(hub.id))?.prs?.find((p) => p.number === 599)?.mergedAt).toEqual(expect.any(Number));
    expect(await o.store.listReviewsFollowedBy([hub.id])).toEqual([expect.objectContaining({ id: review.id, phase: "merged" })]);
  });

  it("PR entregue pelo próprio card segue o caminho de sempre", async () => {
    const o = await load();
    const { author } = await seed(o);
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    expect(review.cardId).toBe(author.id);
    expect(review.hubCardId).toBeUndefined();
  });
});

async function saveGithubIdentity(o: Loaded, userId: string, login: string, git?: { gitName: string; gitEmail: string }) {
  const conn = await o.registry.addGithubConnection({ label: login, login });
  const { setUserGit } = await import("../../auth/userGit.js");
  await setUserGit(userId, { githubConnectionId: conn.id, ...(git ?? {}) });
}

describe("os papéis no GitHub e o crédito do co-autor", () => {
  it("ao iniciar, o PR ganha o responsável como assignee e o revisor como reviewer pedido, e a conversa conta", async () => {
    const o = await load();
    const { author } = await seed(o);
    await saveGithubIdentity(o, "u-autor", "autor-gh");
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    expect(prPeople).toHaveBeenCalledWith(author.id, PR.url, { assignee: "autor-gh", reviewer: "revisor-gh" });
    expect(review.log.some((e) => e.who === "system" && /assignee autor-gh.*reviewer revisor-gh/.test(e.text))).toBe(true);
  });

  it("responsável sem conexão GitHub própria: só o reviewer é pedido, e a conversa diz por quê", async () => {
    const o = await load();
    const { author } = await seed(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    expect(prPeople).toHaveBeenCalledWith(author.id, PR.url, { reviewer: "revisor-gh" });
    expect(review.log.some((e) => /não tem conexão GitHub própria/.test(e.text))).toBe(true);
  });

  it("com co-autor, os commits da correção levam Co-authored-by com o nome e o e-mail git dele", async () => {
    const o = await load();
    const { author } = await seed(o);
    await saveGithubIdentity(o, "u-merger", "merger-gh", { gitName: "Bia Souza", gitEmail: "bia@acme.dev" });
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", coauthorUserId: "u-merger",
      mergerUserId: "u-merger", by: "u-autor",
    });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(lastText()).toContain("Co-authored-by: Bia Souza <bia@acme.dev>");
  });

  it("sem co-autor, ou co-autor sem identidade git, nenhuma linha de crédito é pedida", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(lastText()).not.toContain("Co-authored-by");
  });
});

describe("rodada do revisor", () => {
  it("submit com bloqueante manda a lista ao autor, com o autor como ator", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "Um bloqueante: o token vaza no log.",
    });

    expect(after).toMatchObject({ phase: "fixing", round: 1, reviewedSha: SHA1, lastSubmitRound: 1, nudges: 0 });
    expect(after.findings.map((f) => [f.id, f.severity, f.status])).toEqual([
      ["f1", "blocking", "open"],
      ["f2", "suggestion", "open"],
    ]);
    // ator do card do autor = o autor, ANTES do texto chegar
    expect(calls).toEqual([`actor:u-autor:${author.id}`, `send:${author.id}`]);
    const text = lastText();
    for (const piece of [
      "f1", "token vaza no log", "src/auth.ts:42", "src/auth.test.ts:12", "receiving-code-review", "gh pr comment",
      "vibehub_review_respond", `card: "${author.id}"`, review.id, "rodada 1.", "Não mergeie o PR por conta própria", PR.branch,
    ]) expect(text).toContain(piece);
    expect(lastOpts()).toMatchObject({ wake: true, requireAgent: true, origin: { kind: "system", name: "revisão de PR" } });
    // the push is git push on the PR's branch; vibehub_deliver is not a path in this review
    expect(text).toContain(`git push origin HEAD:${PR.branch}`);
    expect(text).toContain("O push desta correção é o git push acima, não o vibehub_deliver");
    expect(text).not.toMatch(/SEM authorized|vibehub_deliver com branch/);
    // a conversa das IAs ganhou a fala do revisor
    expect(after.log.some((e) => e.who === "reviewer" && e.text.includes("o token vaza no log"))).toBe(true);
  });

  it("a lista entregue ao autor põe o card dele na rodada em correção, e a ação seguinte vira a linha de correções dela", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    const { workStepTrackerService } = await import("./workStepTracker.service.js");
    const { workStepStore } = await import("./workStep.store.js");
    await workStepTrackerService.observeEvent(author.id, { type: "tool_use", id: "t-edit", name: "Edit", input: {} }, Date.now());
    expect(await workStepStore.listForReview(review.id)).toEqual([
      expect.objectContaining({ kind: "fixes", round: 1, cardId: author.id, flow: { kind: "review", reviewId: review.id, side: "author" } }),
    ]);
  });

  it.each([
    ["resposta aceita fecha a linha de correções como terminada", "done"],
    ["cancelar no meio da rodada fecha a linha de correções como interrompida", undefined],
  ] as const)("%s, e a ação seguinte do card do autor não conta nela", async (_case, outcome) => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    const { workStepTrackerService } = await import("./workStepTracker.service.js");
    const { workStepStore } = await import("./workStep.store.js");
    await workStepTrackerService.observeEvent(author.id, { type: "tool_use", id: "t-edit", name: "Edit", input: {} }, Date.now());
    if (outcome === "done") {
      await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    } else {
      await o.orch.cancelReview(review.id, "u-autor");
    }
    await workStepTrackerService.observeEvent(author.id, { type: "tool_use", id: "t-depois", name: "Bash", input: {} }, Date.now());
    const [fixes, ...others] = await workStepStore.listForReview(review.id);
    expect(others).toEqual([]);
    expect(fixes).toMatchObject({ kind: "fixes", endedAt: expect.any(Number) });
    expect([fixes!.outcome, fixes!.actions]).toEqual([outcome, 1]);
    expect(workStepTrackerService.liveStep(author.id)).toBeUndefined();
  });

  it("achado novo guarda o commit revisado em que nasceu; o que já existia mantém o seu", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [{ ...BLOCKER, title: "a correção quebrou o login", introducedInRound: 2 }], headSha: SHA2, summary: "r2",
    });

    expect(after.findings.map((f) => [f.id, f.introducedAtSha])).toEqual([["f1", SHA1], ["f2", SHA2]]);
  });

  it("submit repetido na mesma rodada não manda de novo", async () => {
    const o = await load();
    const { review } = await started(o);
    const payload = { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante" };
    const first = await o.orch.submitReviewerRound(review.reviewerCardId, payload);
    const again = await o.orch.submitReviewerRound(review.reviewerCardId, payload);
    expect(send).toHaveBeenCalledTimes(1);
    expect(again.findings).toHaveLength(1);
    expect(again.updatedAt).toBe(first.updatedAt);
    // a wrong round does not touch anything either
    const wrong = await o.orch.submitReviewerRound(review.reviewerCardId, { ...payload, round: 2 });
    expect(wrong.findings).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("dois submits simultâneos da mesma rodada viram um relay só", async () => {
    const o = await load();
    const { review } = await started(o);
    const payload = { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante" };
    await Promise.all([
      o.orch.submitReviewerRound(review.reviewerCardId, payload),
      o.orch.submitReviewerRound(review.reviewerCardId, payload),
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await o.store.getReview(review.id))?.findings).toHaveLength(1);
  });

  it("autor pausado é tirado de Paused e recebe a lista", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.registry.applyOpenTerminal(author.id);
    await o.registry.pauseCard(author.id, { effective: true });
    expect(await o.registry.getCard(author.id)).toMatchObject({ column: "paused" });

    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });

    const card = await o.registry.getCard(author.id);
    expect(card?.column).toBe("waiting");
    expect(card?.pausedAt).toBeFalsy();
    expect(calls).toEqual([`resume:${author.id}`, `actor:u-autor:${author.id}`, `send:${author.id}`]);
    expect(lastText()).toContain("token vaza no log");
  });

  it("autor parado (nunca aberto) só recebe com wake: o envio acorda", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    expect(resume).not.toHaveBeenCalled();
    expect(send.mock.calls[0]![0]).toBe(author.id);
    expect(lastOpts().wake).toBe(true);
  });

  it("rodada 3 com bloqueante vira impasse: o autor recebe a revisão, sem ordem de correção", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "contested", reply: "o logger já redige o token (src/log.ts:5)" }], headSha: SHA2,
    });
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "o redator não cobre esse campo" }], headSha: SHA2, summary: "r2",
    });
    await o.orch.submitAuthorResponse(author.id, {
      round: 2, items: [{ id: "f1", status: "contested", reply: "cobre: src/log.test.ts:30 passa" }], headSha: SHA3,
    });
    send.mockClear();

    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "o teste não exercita o campo" }], headSha: SHA3, summary: "r3",
    });
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas", round: 3, reviewedSha: SHA3 });
    const [news, ...more] = readTextsSentTo(author.id);
    expect(more).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(news).toContain("Situação: impasse");
    expect(news).not.toContain("Lista fechada");
    expect(after.log.some((e) => e.who === "system" && /impasse/i.test(e.text))).toBe(true);
    const notices = await messagesOn(o, author.id);
    expect(notices.map((e) => e.text)).toEqual([expect.stringMatching(/PR #7.*impasse/i)]);
  });

  it("ready manda o revisor aprovar no GitHub e nunca chama merge", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "só uma sugestão",
    });
    expect(after.phase).toBe("ready");
    expect(send).toHaveBeenCalledTimes(2);
    expect(readOrdersSentTo(author.id)).toEqual([]);
    expect(calls).toEqual([
      `actor:u-autor:${author.id}`, `send:${author.id}`, `actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`,
    ]);
    const text = lastText();
    expect(text).toContain("gh pr review 7 --approve");
    expect(text).toMatch(/Não mergeie por conta própria/);
    expect(deliverSpy).not.toHaveBeenCalled();
  });

  /**
   * The reviewer ends the Approve turn declaring `ready` (step 3 of the Approve prompt), as in
   * production: the turn starts (clears the declaration), `vibehub_report` records it on the card, the turn ends.
   */
  const approveTurnEnds = async (o: Loaded, reviewerCardId: string, state: "ready" | "working" = "ready") => {
    await o.registry.applyCardStatus(reviewerCardId, "working");
    await o.events.observeCardStatus(reviewerCardId, "waiting", "working");
    await o.registry.reportCardState(reviewerCardId, state, "PR #7 aprovado no GitHub");
    await o.registry.applyCardStatus(reviewerCardId, "waiting");
    await o.events.observeCardStatus(reviewerCardId, "working", "waiting", { state });
  };

  it("pronta com sugestão em aberto: o merge segue humano, nem depois do Approve", async () => {
    const o = await load();
    const { review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
      await approveTurnEnds(o, review.reviewerCardId);
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("pronta sem nada em aberto: o submit NÃO mergeia (nem espera CI); o merge sai quando o revisor termina o Approve", async () => {
    const o = await load();
    const { review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      expect(after.phase).toBe("ready");
      // the reviewer's tool returns right away: the merge does not run inside it, and the Approve has not gone out yet
      expect(mergeSpy).not.toHaveBeenCalled();
      expect(lastText()).toContain("o PAINEL mergeia sozinho");
      // a turn ending that does not report ready (the submit's own) fires nothing
      await approveTurnEnds(o, review.reviewerCardId, "working");
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).not.toHaveBeenCalled();
      // the Approve turn ends with ready: the merge goes out, automatically, on behalf of the owner
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
      expect(mergeSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("revisor reporta ready mas o GitHub recusou o Approve: nada é mergeado, a rodada vai pro botão (f9)", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      approvalNow = false;
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.autoMergeFailedRound).toBe(1));
      expect(prApproval).toHaveBeenCalledWith(author.id, PR.url, SHA1);
      expect(mergeSpy).not.toHaveBeenCalled();
      const after = (await o.store.getReview(review.id))!;
      expect(after.phase).toBe("ready");
      expect(after.log.at(-1)!.text).toMatch(/o Approve do revisor não está no GitHub no commit revisado/);
      // The notice is recorded AFTER the mark on the review: wait for it, do not read it on the same tick (it raced on CI).
      await vi.waitFor(async () => expect((await messagesOn(o, author.id)).map((e) => e.text))
        .toContainEqual(expect.stringMatching(/PR #7: o merge automático não saiu \(o Approve do revisor não está no GitHub/)));
    } finally {
      off();
    }
  });

  it("leitura das reviews que falha conta como sem Approve: não mergeia", async () => {
    const o = await load();
    const { review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      approvalNow = null;
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.autoMergeFailedRound).toBe(1));
      expect(mergeSpy).not.toHaveBeenCalled();
      expect((await o.store.getReview(review.id))!.log.at(-1)!.text).toMatch(/não consegui ler as reviews do PR/);
    } finally {
      off();
    }
  });

  it("Approve que não chegou (approvePending) segura o merge automático", async () => {
    const o = await load();
    const { review } = await started(o);
    sendFailure = new Error("card do revisor fora do ar");
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    expect(after).toMatchObject({ phase: "ready", approvePending: true });
    sendFailure = null;
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await approveTurnEnds(o, review.reviewerCardId);
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("merge automático recusado por conflito com a base: não avisa 'mergeie pelo painel', porque o botão ficou preso e o autor já tem a ordem", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      mergeAnswer = { kind: "refused", status: 409, reason: "conflict", error: "o PR tem conflito com dev" };
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 40));
      const after = (await o.store.getReview(review.id))!;
      expect(after.autoMergeFailedRound).toBeUndefined();
      expect(after.log.some((e) => /Merge automático não saiu/.test(e.text))).toBe(false);
      expect((await messagesOn(o, author.id)).some((e) => /merge automático não saiu/.test(e.text))).toBe(false);
    } finally {
      off();
    }
  });

  it("merge automático recusado (CI vermelho): nota e aviso curtos, a rodada não tenta de novo e os textos voltam ao botão", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      mergeAnswer = { kind: "refused", status: 409, reason: "gate", error: `checks vermelhos ${"log ".repeat(200)}` };
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.autoMergeFailedRound).toBe(1));
      const after = (await o.store.getReview(review.id))!;
      expect(after.phase).toBe("ready");
      const failed = after.log.find((e) => e.who === "system" && /Merge automático não saiu \(checks vermelhos/.test(e.text));
      expect(failed).toBeDefined();
      expect(failed!.text.length).toBeLessThan(300);
      const noticeOf = async () => (await messagesOn(o, author.id)).map((e) => e.text).find((t) => /merge automático não saiu/.test(t));
      await vi.waitFor(async () => expect(await noticeOf()).toBeDefined());
      const notice = await noticeOf();
      expect(notice).toMatch(/^PR #7: o merge automático não saiu \(checks vermelhos/);
      expect(notice!.length).toBeLessThan(300);
      // the same round does not try again, and the tools' answer no longer promises the merge on its own
      expect(o.orch.reviewToolAnswer(after, "reviewer", 1).next).toMatch(/merge humano/);
      await approveTurnEnds(o, review.reviewerCardId);
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("dúvida retirada pelo humano deixa a revisão limpa: o merge sai depois do Approve", async () => {
    const o = await load();
    const { review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      const waiting = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "d" });
      expect(waiting.phase).toBe("reviewing");
      const after = await o.orch.decideQuestion(review.id, waiting.findings[0]!.id, "drop", "revisor");
      expect(after.phase).toBe("ready");
      expect(mergeSpy).not.toHaveBeenCalled();
      await approveTurnEnds(o, review.reviewerCardId);
      await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
    } finally {
      off();
    }
  });

  it("'não fazer' a última sugestão de uma revisão já aprovada: o merge sai sozinho", async () => {
    const o = await load();
    const { review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      const ready = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
      await approveTurnEnds(o, review.reviewerCardId);
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).not.toHaveBeenCalled();
      await o.orch.decideSuggestions(review.id, { skip: [ready.findings[0]!.id] }, "revisor");
      await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
    } finally {
      off();
    }
  });

  it("'não fazer' a última sugestão ANTES do Approve terminar: espera o fim de turno do revisor", async () => {
    const o = await load();
    const { review } = await started(o);
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
    await o.orch.decideSuggestions(review.id, { skip: [ready.findings[0]!.id] }, "revisor");
    await new Promise((r) => setTimeout(r, 40));
    expect(mergeSpy).not.toHaveBeenCalled();
  });

  it("mudança pra ready grava aviso no card do autor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    expect(after.phase).toBe("ready");
    const notices = await messagesOn(o, author.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ messageType: "info", cardId: author.id, id: `message:${author.id}:review:${review.id}:ready:1:author` });
    expect(notices[0]!.text).toMatch(/PR #7/);
    expect(notices[0]!.text).toMatch(/pront/i);
    // the reviewer's card gets the same notice, with its own key
    const theirs = await messagesOn(o, review.reviewerCardId);
    expect(theirs.map((e) => e.id)).toEqual([`message:${review.reviewerCardId}:review:${review.id}:ready:1:reviewer`]);
    // announcing again (replay) does not duplicate
    await o.orch.announcePhase(after);
    expect(await messagesOn(o, author.id)).toHaveLength(1);
    expect(await messagesOn(o, review.reviewerCardId)).toHaveLength(1);
  });

  it("veredito do revisor fora de fixed|open|dropped é recusado sem mexer na revisão", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "contested", reply: "prova" }], headSha: SHA2 });
    const before = await o.store.getReview(review.id);
    await expect(o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "accepted_risk" }], headSha: SHA2, summary: "r2",
    })).rejects.toThrow(/fixed.*open.*dropped/);
    expect(await o.store.getReview(review.id)).toEqual(before);
  });

  it("sha inválido é recusado", async () => {
    const o = await load();
    const { review } = await started(o);
    await expect(o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: "abc123", summary: "x" }))
      .rejects.toThrow(/headSha/);
    expect((await o.store.getReview(review.id))?.lastSubmitRound).toBeUndefined();
  });
});

describe("resposta do autor", () => {
  it("resposta do autor abre a rodada 2 só com o diff", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    send.mockClear();
    calls.length = 0;

    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c0ffee1", reply: "token removido, teste novo" }], headSha: SHA2,
    });
    expect(after).toMatchObject({ round: 2, phase: "reviewing", lastRespondRound: 1, nudges: 0, reviewedSha: SHA1 });
    expect(after.findings[0]).toMatchObject({ id: "f1", status: "fixed", commit: "c0ffee1", authorReply: "token removido, teste novo" });
    expect(calls).toEqual([`actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`]);
    const text = lastText();
    for (const piece of [
      `reset --hard origin/${PR.branch}`, SHA1, "rodada 2.", "f1", "token removido", "c0ffee1",
      "verdicts", "vibehub_review_submit", `card: "${review.reviewerCardId}"`, "Não mergeie o PR por conta própria",
    ]) expect(text).toContain(piece);
    expect(after.log.some((e) => e.who === "author" && /1 corrigido/.test(e.text))).toBe(true);

    // repetir a resposta é idempotente
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [], headSha: SHA2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await o.store.getReview(review.id))?.round).toBe(2);
  });

  it("caso real (PR #259): palavra reservada na fala do autor não chega como palavra reservada ao revisor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [{ ...BLOCKER, problem: "o ultrathink some da barra" }], headSha: SHA1, summary: "r1",
    });
    send.mockClear();

    const reply = "a barra tira o \"esforço alto\" nesse aviso e mantém o ultracode. Saiu a comparação";
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c0ffee1", reply }], headSha: SHA2,
    });
    const text = lastText();
    // Claude Code reads both as a request of the turn: the reviewer went up to max with multi-agent orchestration and
    // each delta round started taking 12 to 14 minutes in a Workflow.
    expect(text).not.toMatch(/ultracode|ultrathink/i);
    expect(text).toContain("mantém o ultra-code");
    expect(text).toContain("o ultra-think some da barra");
    // The record keeps what the author wrote: only the text typed into the card is defused.
    expect(after.findings[0]?.authorReply).toBe(reply);
  });

  it("resposta a sugestão vale junto da rodada: a sugestão fecha com o commit, sem pesar na fase", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [
        { id: "f1", status: "fixed", commit: "c1", reply: "feito" },
        { id: "f2", status: "fixed", commit: "c2", reply: "renomeei" },
      ],
      headSha: SHA2,
    });
    expect(after).toMatchObject({ round: 2, phase: "reviewing" });
    expect(after.findings.find((f) => f.id === "f2")).toMatchObject({ status: "fixed", commit: "c2", authorReply: "renomeei" });
    expect(after.log.find((e) => e.who === "author")?.items?.map((i) => i.id)).toEqual(["f1", "f2"]);
  });

  it("resposta a item fechado (corrigido, retirado) é ignorada com nota no log", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, QUESTION], headSha: SHA1, summary: "r1" });
    await o.orch.decideQuestion(review.id, "f2", "drop", "mussa");
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }, { id: "f2", status: "fixed", reply: "também" }],
      headSha: SHA2,
    });
    expect(after.findings.find((f) => f.id === "f2")).toMatchObject({ status: "dropped" });
    expect(after.log.some((e) => e.who === "system" && e.text.includes("f2"))).toBe(true);
  });

  it("depois do pronto, o autor fecha as sugestões que aplicou: corrigida, contestada ou não vai aplicar — sem abrir rodada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION, { severity: "suggestion", title: "extrair helper" }, { severity: "suggestion", title: "trocar lib" }],
      headSha: SHA1, summary: "só sugestões",
    });
    expect(ready.phase).toBe("ready");
    send.mockClear();
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [
        { id: "f1", status: "fixed", commit: "8159653", reply: "renomeado" },
        { id: "f2", status: "contested", reply: "o helper só tem um uso" },
        { id: "f3", status: "wontfix", reply: "fora do escopo deste PR" },
      ],
      headSha: SHA2,
    });
    expect(after).toMatchObject({ phase: "ready", round: 1 });
    expect(after.findings.map((f) => [f.id, f.status])).toEqual([["f1", "fixed"], ["f2", "contested"], ["f3", "wontfix"]]);
    expect(after.findings[0]).toMatchObject({ commit: "8159653", authorReply: "renomeado" });
    const said = after.log.filter((e) => e.who === "author");
    expect(said).toHaveLength(1);
    expect(said[0]!.items?.map((i) => [i.id, i.status])).toEqual([["f1", "fixed"], ["f2", "contested"], ["f3", "wontfix"]]);
    // opens no round and sends nothing to anybody: the push, if there was one, is caught by the GitHub check
    expect(send).not.toHaveBeenCalled();

    // the same answer again does not record another message
    const again = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "8159653", reply: "renomeado" }], headSha: SHA2,
    });
    expect(again.log.filter((e) => e.who === "author")).toHaveLength(1);
  });

  it("wontfix só vale para sugestão, e contestar ou não aplicar exigem o motivo", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await expect(o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "wontfix", reply: "não quero" }], headSha: SHA2,
    })).rejects.toThrow(/wontfix.*sugestão/);
    await expect(o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f2", status: "wontfix", reply: "  " }], headSha: SHA2,
    })).rejects.toThrow(/exige uma resposta/);
    expect((await o.store.getReview(review.id))).toMatchObject({ phase: "fixing", round: 1 });
  });

  it("resposta mal formada a um item que seria ignorado (fechado) não derruba as respostas válidas", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "ok" }], headSha: SHA2 });
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed" }], headSha: SHA2, summary: "ok",
    });
    expect(ready.phase).toBe("ready");
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 2, items: [{ id: "f2", status: "fixed", reply: "renomeei" }, { id: "f1", status: "wontfix", reply: "" }], headSha: SHA3,
    });
    expect(after.findings.find((f) => f.id === "f2")).toMatchObject({ status: "fixed" });
    expect(after.findings.find((f) => f.id === "f1")).toMatchObject({ status: "fixed" });
  });

  it("sugestão que o revisor já tinha respondido volta ao delta quando o autor responde de novo", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "ok" }], headSha: SHA2 });
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [],
      verdicts: [{ id: "f1", status: "open", reviewerReply: "ainda vaza" }, { id: "f2", status: "open", reviewerReply: "não aplicou" }],
      headSha: SHA2, summary: "r2",
    });
    send.mockClear();
    await o.orch.submitAuthorResponse(author.id, {
      round: 2, items: [{ id: "f1", status: "fixed", reply: "agora sim" }, { id: "f2", status: "wontfix", reply: "fora do escopo" }], headSha: SHA3,
    });
    expect(lastText()).toContain("rodada 3.");
    expect(lastText()).toContain("nome de variável confuso");
    expect(lastText()).toContain("fora do escopo");
  });

  it("fora da rodada, resposta só a itens que não esperam o autor fica registrada como ignorada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "ok" }], headSha: SHA2 });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed" }], headSha: SHA2, summary: "ok" });
    const after = await o.orch.submitAuthorResponse(author.id, { round: 2, items: [{ id: "f1", status: "fixed", reply: "de novo" }], headSha: SHA2 });
    expect(after.log.at(-1)).toMatchObject({ who: "system" });
    expect(after.log.at(-1)?.text).toMatch(/ignoradas: f1/);
  });

  it("revisão encerrada não aceita resposta a sugestão", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "ok" });
    await o.orch.markReviewMerged(review.id, "merger");
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", reply: "feito" }], headSha: SHA2, reviewId: review.id,
    });
    expect(after.findings[0]).toMatchObject({ status: "open" });
  });

  it("o delta mostra ao revisor as sugestões que o autor respondeu, pra conferir", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    send.mockClear();
    await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", reply: "feito" }, { id: "f2", status: "fixed", commit: "c2", reply: "renomeei" }], headSha: SHA2,
    });
    expect(lastText()).toContain("nome de variável confuso");
    expect(lastText()).toContain("renomeei");
  });

  it("resposta a id desconhecido é ignorada com nota, sem derrubar o resto", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }, { id: "f99", status: "fixed", reply: "?" }],
      headSha: SHA2,
    });
    expect(after).toMatchObject({ round: 2, phase: "reviewing" });
    expect(after.findings).toHaveLength(1);
    expect(after.findings[0]).toMatchObject({ id: "f1", status: "fixed" });
    expect(after.log.some((e) => e.who === "system" && e.text.includes("f99"))).toBe(true);
  });

  it("só o card do revisor submete e só o card do autor responde", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await expect(o.orch.submitReviewerRound(author.id, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" }))
      .rejects.toThrow(/revisor/);
    expect((await o.store.getReview(review.id))?.lastSubmitRound).toBeUndefined();

    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    await expect(o.orch.submitAuthorResponse(review.reviewerCardId, {
      round: 1, items: [{ id: "f1", status: "fixed", reply: "x" }], headSha: SHA2,
    })).rejects.toThrow(/autor/);
    expect((await o.store.getReview(review.id))?.phase).toBe("fixing");
  });
});

describe("decisão humana com a resposta de quem decidiu", () => {
  it("a resposta escolhida chega à IA do autor como ordem e fica na conversa", async () => {
    const orchestratorHarness = await load();
    const { review } = await started(orchestratorHarness);
    await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });

    const after = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "block", "u-revisor", "Renovar a sessão a cada passo do checkout");
    expect(after.findings[0]).toMatchObject({ humanDecision: "block", humanAnswer: "Renovar a sessão a cada passo do checkout" });
    expect(lastText()).toContain("resposta de quem decidiu (faça o que ela diz): Renovar a sessão a cada passo do checkout");
    const humanNote = after.log.find((event) => event.who === "human");
    expect(humanNote?.items).toEqual([{ id: "f1", status: "open", reply: "Renovar a sessão a cada passo do checkout" }]);
  });

  it("a mesma decisão com outra resposta grava a resposta nova; decidir de novo sem resposta apaga a anterior", async () => {
    const orchestratorHarness = await load();
    const { review } = await started(orchestratorHarness);
    await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    await orchestratorHarness.orch.decideQuestion(review.id, "f1", "block", "u-revisor", "Renovar a sessão");

    const changed = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "block", "u-revisor", "Avisar antes de expirar");
    expect(changed.findings[0]?.humanAnswer).toBe("Avisar antes de expirar");
    const dropped = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "drop", "u-revisor");
    expect(dropped.findings[0]).toMatchObject({ humanDecision: "drop", status: "dropped" });
    expect(dropped.findings[0]).not.toHaveProperty("humanAnswer");
  });

  it("repetir a mesma decisão com a mesma resposta não grava nada de novo", async () => {
    const orchestratorHarness = await load();
    const { review } = await started(orchestratorHarness);
    await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    const first = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "block", "u-revisor", "Renovar a sessão");
    const again = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "block", "u-revisor", "Renovar a sessão");
    expect(again.log).toHaveLength(first.log.length);
  });
});

describe("decisão humana", () => {
  it("dúvida que a pessoa manda corrigir vai ao revisor, na conta dele", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const waiting = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    expect(waiting.phase).toBe("reviewing");
    expect(readTextsSentTo(author.id)).toHaveLength(1);
    expect(readOrdersSentTo(author.id)).toEqual([]);
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([]);
    send.mockClear();
    calls.length = 0;

    const after = await o.orch.decideQuestion(review.id, "f1", "block", "u-revisor");
    expect(after.findings[0]).toMatchObject({ humanDecision: "block", status: "open" });
    expect(after).toMatchObject({ phase: "reviewing", round: 2 });
    expect(calls).toEqual([`actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`]);
    expect(lastText()).toContain("a sessão expira no meio do checkout?");
    expect(after.log.some((e) => e.who === "human")).toBe(true);
  });

  it("submit que deixa dúvida pendente avisa o card do revisor, uma vez por rodada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const payload = { round: 1, findings: [BLOCKER, QUESTION], headSha: SHA1, summary: "um bloqueante e uma dúvida" };
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, payload);
    // the blocking one goes on to the author; the question waits for the human reviewer, who learns about it on their card
    expect(after.phase).toBe("fixing");
    const notices = await messagesOn(o, review.reviewerCardId);
    expect(notices).toEqual([
      expect.objectContaining({
        id: `message:${review.reviewerCardId}:review:${review.id}:question:1:reviewer`,
        text: "PR #7: dúvida esperando sua decisão no painel",
        messageType: "info",
      }),
    ]);
    // the reviewer's card is hidden from the board: the notice also goes to the author's card, where people
    // look, saying who decides
    const onAuthor = (await messagesOn(o, author.id)).filter((e) => /dúvida/.test(e.text ?? ""));
    expect(onAuthor).toEqual([expect.objectContaining({ text: "PR #7: 1 dúvida esperando a decisão de revisor no painel da revisão" })]);
    // the repeated submit (an AI retry) does not duplicate
    await o.orch.submitReviewerRound(review.reviewerCardId, payload);
    expect(await messagesOn(o, review.reviewerCardId)).toHaveLength(1);
    expect((await messagesOn(o, author.id)).filter((e) => /dúvida/.test(e.text ?? ""))).toHaveLength(1);
  });

  it("submit sem dúvida pendente não avisa o revisor", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    expect((await messagesOn(o, review.reviewerCardId)).some((e) => /dúvida/.test(e.text ?? ""))).toBe(false);
  });

  it("dúvida retirada pelo humano libera o ready; aceitar risco no impasse também", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    const ready = await o.orch.decideQuestion(review.id, "f1", "drop", "u-revisor");
    expect(ready.phase).toBe("ready");
    expect(ready.findings[0]).toMatchObject({ humanDecision: "drop", status: "dropped" });
    expect(lastText()).toContain("--approve");
    await expect(o.orch.decideQuestion(review.id, "f1", "block", "u-revisor")).rejects.toThrow();
  });

  it("impasse com dois itens: mandar corrigir um espera a decisão do outro (o clique repetido não grava de novo), e deixar os dois como estão libera o ready", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const two = [BLOCKER, { ...BLOCKER, title: "sql sem bind", line: 80 }];
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: two, headSha: SHA1, summary: "r1" });
    for (const round of [1, 2]) {
      await o.orch.submitAuthorResponse(author.id, {
        round, items: [{ id: "f1", status: "contested", reply: "prova" }, { id: "f2", status: "contested", reply: "prova" }], headSha: SHA2,
      });
      await o.orch.submitReviewerRound(review.reviewerCardId, {
        round: round + 1, findings: [], verdicts: [{ id: "f1", status: "open" }, { id: "f2", status: "open" }], headSha: SHA2, summary: "segue",
      });
    }
    expect((await o.store.getReview(review.id))?.phase).toBe("impasse");
    send.mockClear();

    const kept = await o.orch.decideQuestion(review.id, "f1", "keep", "u-revisor");
    expect(kept.phase).toBe("impasse");
    const keptAgain = await o.orch.decideQuestion(review.id, "f1", "keep", "u-revisor");
    expect(keptAgain.log.filter((event) => event.text.includes("f1: manda corrigir"))).toHaveLength(1);
    const half = await o.orch.decideQuestion(review.id, "f1", "accept_risk", "u-revisor");
    expect(half.phase).toBe("impasse");
    expect(half.findings[0]).toMatchObject({ status: "accepted_risk", humanDecision: "accept_risk" });
    expect(send).not.toHaveBeenCalled();
    const done = await o.orch.decideQuestion(review.id, "f2", "accept_risk", "u-revisor");
    expect(done.phase).toBe("ready");
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining("--approve")]);
    expect(readOrdersSentTo(author.id)).toEqual([]);
  });

  it("impasse por rodadas: o comentário de quem decide vai ao revisor como ordem, e a correção dele deixa a revisão pronta", async () => {
    const orchestratorHarness = await load();
    const { author, review } = await started(orchestratorHarness);
    await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    for (const round of [1, 2]) {
      await orchestratorHarness.orch.submitAuthorResponse(author.id, { round, items: [{ id: "f1", status: "contested", reply: "prova" }], headSha: SHA2 });
      await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, {
        round: round + 1, findings: [], verdicts: [{ id: "f1", status: "open" }], headSha: SHA2, summary: "segue",
      });
    }
    expect((await orchestratorHarness.store.getReview(review.id))?.phase).toBe("impasse");
    send.mockClear();

    const ordered = await orchestratorHarness.orch.decideQuestion(review.id, "f1", "keep", "u-revisor", "Corrija com o teto de 500");
    expect(ordered).toMatchObject({ phase: "reviewing", round: 4 });
    expect(ordered.impasseReason).toBeUndefined();
    expect(readTextsSentTo(review.reviewerCardId))
      .toEqual([expect.stringContaining("resposta de quem decidiu (faça o que ela diz): Corrija com o teto de 500")]);

    const checked = await orchestratorHarness.orch.submitReviewerRound(review.reviewerCardId, {
      round: 4, findings: [], verdicts: [{ id: "f1", status: "fixed", commit: "abc1234" }], headSha: SHA3, summary: "ok",
    });
    expect(checked.phase).toBe("ready");
  });

  describe("revisão que o deploy pegou com a correção no autor, na última rodada", () => {
    const FIRST_ANSWER = { id: "f1", status: "fixed", commit: "abc1234", reply: "teto de 500" } as const;

    const leaveOrderWithAuthor = (loaded: Loaded, reviewId: string, findingId: string, humanAnswer: string) =>
      loaded.store.mutateReview(reviewId, (stored) => {
        const ordered = stored.findings.find((finding) => finding.id === findingId)!;
        Object.assign(ordered, { status: "open", humanDecision: "keep", humanAnswer });
        Object.assign(stored, { phase: "fixing", round: 3, lastSubmitRound: 3, impasseReason: undefined });
      });

    async function orderedTwiceInLastRound(loaded: Loaded, orderedAgain: "f1" | "f2" = "f2", checkedSha = SHA2) {
      const { author, review } = await started(loaded);
      await loaded.store.mutateReview(review.id, (stored) => {
        stored.round = 3;
      });
      await loaded.orch.submitReviewerRound(review.reviewerCardId, {
        round: 3, findings: [BLOCKER], headSha: SHA1, summary: "bloqueante",
      });
      await leaveOrderWithAuthor(loaded, review.id, "f1", "Corrija com o teto de 500");
      await loaded.orch.submitAuthorResponse(author.id, { round: 3, items: [FIRST_ANSWER], headSha: SHA2 });
      await loaded.orch.submitReviewerRound(review.reviewerCardId, {
        round: 3, headSha: checkedSha, summary: "ainda bloqueia",
        findings: orderedAgain === "f2" ? [{ ...BLOCKER, title: "teto sem teste" }] : [],
        verdicts: [{ id: "f1", status: orderedAgain === "f1" ? "open" : "fixed" }],
      });
      const ordered = await leaveOrderWithAuthor(loaded, review.id, orderedAgain, "Cubra o teto com teste");
      send.mockClear();
      return { author, review: ordered };
    }

    it("a resposta do autor vale e o revisor é chamado de volta", async () => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded);
      expect(await loaded.orch.listStandingFindingsForAuthor(author.id)).toMatchObject({
        inFixingRound: true, findings: [{ id: "f2", acceptsAnswerNow: true }],
      });

      const answered = await loaded.orch.submitAuthorResponse(author.id, {
        round: 3, items: [{ id: "f2", status: "fixed", commit: "def5678", reply: "teste do teto" }], headSha: SHA3,
      });
      expect(answered).toMatchObject({ phase: "reviewing", round: 3 });
      expect(answered.findings[1]).toMatchObject({ id: "f2", status: "fixed", commit: "def5678" });
      expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(1);

      const checked = await loaded.orch.submitReviewerRound(review.reviewerCardId, {
        round: 3, findings: [], verdicts: [{ id: "f2", status: "fixed" }], headSha: SHA3, summary: "ok",
      });
      expect(checked.phase).toBe("ready");
    });

    it.each([
      { orderedAgain: "f2", reason: "not_awaiting_author", checkedSha: SHA2, when: "a ordem nova é em outro item" },
      { orderedAgain: "f1", reason: "repeated_answer", checkedSha: SHA2, when: "a ordem nova é no mesmo item" },
      { orderedAgain: "f1", reason: "repeated_answer", checkedSha: SHA3, when: "o revisor já conferiu um push posterior a ela" },
    ] as const)("a resposta antiga reenviada não encerra a vez do autor quando $when", async ({ orderedAgain, reason, checkedSha }) => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded, orderedAgain, checkedSha);

      const repeated = await loaded.orch.submitAuthorResponse(author.id, { round: 3, items: [FIRST_ANSWER], headSha: SHA2 });
      expect(repeated).toMatchObject({ phase: "fixing", round: 3 });
      expect(repeated.findings.find((finding) => finding.id === orderedAgain)?.status).toBe("open");
      expect(repeated.log.at(-1)).toMatchObject({ who: "system", ignored: [{ id: "f1", reason }] });
      expect(loaded.orch.reviewToolAnswer(repeated, "author", 3)).toMatchObject({
        registered: false, next: expect.stringContaining("a vez é sua"),
      });
      expect(readTextsSentTo(review.reviewerCardId)).toEqual([]);

      const answered = await loaded.orch.submitAuthorResponse(author.id, {
        round: 3, items: [{ id: orderedAgain, status: "fixed", commit: "def5678", reply: "teste do teto" }], headSha: SHA3,
      });
      expect(answered).toMatchObject({ phase: "reviewing", round: 3 });
      expect(loaded.orch.reviewToolAnswer(answered, "author", 3)).toMatchObject({ registered: true });
      expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(1);
    });

    it.each([
      { news: "há código novo no PR", status: "fixed", headSha: SHA3 },
      { news: "o autor passa de corrigido a contestado", status: "contested", headSha: SHA2 },
    ] as const)("a resposta com o mesmo texto da anterior encerra a vez quando $news", async ({ status, headSha }) => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded, "f1");
      const answered = await loaded.orch.submitAuthorResponse(author.id, {
        round: 3, items: [{ id: "f1", status, reply: FIRST_ANSWER.reply }], headSha,
      });
      expect(answered).toMatchObject({ phase: "reviewing", round: 3, findings: [{ id: "f1", status }] });
      expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(1);
    });

    it("a pessoa retira o item enquanto o autor corrige: a resposta dele ainda encerra a vez", async () => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded);
      await loaded.orch.decideQuestion(review.id, "f2", "drop", "u-revisor");
      const answered = await loaded.orch.submitAuthorResponse(author.id, {
        round: 3, items: [{ id: "f2", status: "fixed", commit: "def5678", reply: "teste do teto" }], headSha: SHA3,
      });
      expect(answered.phase).toBe("reviewing");
      expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(1);
    });

    it("o autor que termina o turno sem responder recebe o lembrete", async () => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded);
      const stopOrchestrator = loaded.orch.startReviewOrchestrator({ graceMs: 0 });
      onTestFinished(stopOrchestrator);
      await loaded.events.observeCardStatus(author.id, "waiting", "working");
      await loaded.events.observeCardStatus(author.id, "working", "waiting");
      await vi.waitFor(() => expect(readTextsSentTo(author.id)).toEqual([expect.stringMatching(/sem chamar/)]));
      expect((await loaded.store.getReview(review.id))?.nudges).toBe(1);
    });

    it("'Tentar de novo' reenvia a correção ao autor", async () => {
      const loaded = await load();
      const { author, review } = await orderedTwiceInLastRound(loaded);
      expect(await loaded.orch.retryReview(review.id, "u-revisor")).toMatchObject({ phase: "fixing", round: 3 });
      expect(readTextsSentTo(author.id)).toEqual([expect.stringContaining("Cubra o teto com teste")]);
    });
  });

  it("decidir item em impasse por falha, com a rodada do revisor entregue, recalcula a fase", async () => {
    const o = await load();
    const { review } = await started(o);
    // the reviewer's round 1 landed, but the list does not reach the author: impasse with the round's check done
    sendFailure = new Error("no agent running");
    const stuck = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(stuck).toMatchObject({ phase: "impasse", round: 1, lastSubmitRound: 1 });
    sendFailure = null;
    send.mockClear();

    const after = await o.orch.decideQuestion(review.id, "f1", "accept_risk", "u-revisor");
    expect(after.phase).toBe("ready");
    expect(after.impasseReason).toBeUndefined();
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining("--approve")]);
    expect(readTextsSentTo(review.cardId)).toEqual([expect.stringContaining("f1: risco aceito (u-revisor)")]);
  });

  it("decidir em impasse sem a conferência da rodada não vai pra ready", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const two = [BLOCKER, { ...BLOCKER, title: "sql sem bind", line: 80 }];
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: two, headSha: SHA1, summary: "r1" });
    // the author says they fixed f1 and disputes f2; the delta does not reach the reviewer: nobody checked the "fixed"
    sendFailure = new Error("no agent running");
    const stuck = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }, { id: "f2", status: "contested", reply: "o bind é do ORM (src/db.ts:5)" }],
      headSha: SHA2,
    });
    expect(stuck).toMatchObject({ phase: "impasse", round: 2, lastSubmitRound: 1 });
    sendFailure = null;
    send.mockClear();

    // the human releases the only "stuck" item: the decision is recorded, but the phase does not leave the impasse
    const decided = await o.orch.decideQuestion(review.id, "f2", "accept_risk", "u-revisor");
    expect(decided.phase).toBe("impasse");
    expect(decided.impasseReason).toBe("no agent running");
    expect(decided.findings[1]).toMatchObject({ status: "accepted_risk", humanDecision: "accept_risk" });
    expect(send).not.toHaveBeenCalled();

    // the way out is "tentar de novo": the turn goes back to the reviewer, who checks f1 in the diff
    const retried = await o.orch.retryReview(review.id, "u-revisor");
    expect(retried).toMatchObject({ phase: "reviewing", round: 2 });
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("rodada 2.");
    expect(lastText()).toContain("f1");

    // the reviewer's submit honours the human decision (the AI's open on f2 is ignored)
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed" }, { id: "f2", status: "open" }], headSha: SHA2, summary: "r2",
    });
    expect(ready.phase).toBe("ready");
    expect(ready.findings[1]).toMatchObject({ status: "accepted_risk" });
  });

  it("veredito da IA não passa por cima de decisão humana", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const RISK: SubmittedFinding = { severity: "question", title: "cache sem limite de memória?" };
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER, QUESTION, RISK], headSha: SHA1, summary: "r1",
    });
    await o.orch.decideQuestion(review.id, "f2", "block", "u-revisor");
    await o.orch.decideQuestion(review.id, "f3", "accept_risk", "u-revisor");
    await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }, { id: "f2", status: "fixed", commit: "c2", reply: "ttl novo" }],
      headSha: SHA2,
    });

    // round 2: the reviewer refuses the author's "fixed" on an item a human blocked -> it counts
    const r2 = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [],
      verdicts: [
        { id: "f1", status: "fixed" },
        { id: "f2", status: "open", reviewerReply: "o ttl novo não cobre o refresh" },
        { id: "f3", status: "open" },
      ],
      headSha: SHA2, summary: "r2",
    });
    expect(r2.findings.find((f) => f.id === "f2")).toMatchObject({ status: "open", humanDecision: "block", reviewerReply: "o ttl novo não cobre o refresh" });
    // risk accepted by a human is final: the AI's open is ignored
    expect(r2.findings.find((f) => f.id === "f3")).toMatchObject({ status: "accepted_risk", humanDecision: "accept_risk" });
    expect(r2).toMatchObject({ phase: "reviewing", round: 3, lastSubmitRound: 2 });
    expect(r2.log.some((e) => e.who === "system" && e.text.includes("f3 (open)") && /decisão humana/.test(e.text))).toBe(true);
    await expect(o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f2", status: "dropped" }], headSha: SHA3, summary: "r3",
    })).rejects.toThrow(/ordem_sem_resposta: f2/);
    expect((await o.store.getReview(review.id))?.findings[1]).toMatchObject({ status: "open", humanDecision: "block" });
  });

  it("sugestão não espera decisão e keep não vale para dúvida", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION, SUGGESTION], headSha: SHA1, summary: "x" });
    await expect(o.orch.decideQuestion(review.id, "f2", "block", "u-revisor")).rejects.toThrow(/f2/);
    await expect(o.orch.decideQuestion(review.id, "f1", "keep", "u-revisor")).rejects.toThrow(/keep/);
    await expect(o.orch.decideQuestion(review.id, "f9", "block", "u-revisor")).rejects.toThrow(/f9/);
    expect((await o.store.getReview(review.id))?.findings[0]?.humanDecision).toBeUndefined();
  });
});

describe("dúvidas resolvidas pelas IAs (o autor corrige ou explica, o revisor confere)", () => {
  /** Round 1 with just one question: the review is left waiting for a decision. */
  async function waitingDoubt(o: Loaded) {
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    expect(after).toMatchObject({ phase: "reviewing", lastSubmitRound: 1 });
    send.mockClear();
    calls.length = 0;
    return { author, review: after };
  }

  it("o autor responde a dúvida: a revisão vai à rodada seguinte e o revisor recebe a dúvida pra conferir", async () => {
    const o = await load();
    const { author, review } = await waitingDoubt(o);
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "a sessão agora renova no checkout" }], headSha: SHA2,
    });
    expect(after).toMatchObject({ phase: "reviewing", round: 2 });
    expect(after.findings[0]).toMatchObject({ status: "fixed", authorReply: "a sessão agora renova no checkout" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("a sessão expira no meio do checkout?");
    expect(lastText()).toContain("a sessão agora renova no checkout");
  });

  it("o revisor confere e dá fixed: a dúvida deixa de esperar gente e a revisão fica pronta", async () => {
    const o = await load();
    const { author, review } = await waitingDoubt(o);
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "resolvido" }], headSha: SHA2 });
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed", reviewerReply: "conferido" }], headSha: SHA2, summary: "ok",
    });
    expect(after.phase).toBe("ready");
  });

  it("o revisor mantém a dúvida aberta: ela volta a esperar a decisão humana", async () => {
    const o = await load();
    const { author, review } = await waitingDoubt(o);
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "contested", reply: "não expira" }], headSha: SHA2 });
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "ainda não sei" }], headSha: SHA2, summary: "ok",
    });
    expect(after).toMatchObject({ phase: "reviewing", lastSubmitRound: 2 });
  });

  it("dúvida que um humano já decidiu não aceita resposta do autor", async () => {
    const o = await load();
    const { author, review } = await waitingDoubt(o);
    await o.orch.decideQuestion(review.id, "f1", "accept_risk", "mussa");
    send.mockClear();
    const after = await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "x" }], headSha: SHA2 });
    expect(after.findings[0]).toMatchObject({ status: "accepted_risk" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("pedir ao revisor aplicar as sugestões escolhidas", () => {
  it("manda ao card do revisor só as sugestões escolhidas, com o que fazer e como responder, e a conversa conta", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION, { severity: "suggestion", title: "extrair helper", fix: "mover pra lib" }, { severity: "suggestion", title: "trocar lib" }],
      headSha: SHA1, summary: "só sugestões",
    });
    send.mockClear();
    calls.length = 0;
    const after = await o.orch.requestSuggestions(review.id, ["f1", "f2"], "mussa");
    expect(calls).toEqual([`actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`]);
    for (const piece of ["nome de variável confuso", "extrair helper", "mover pra lib", "vibehub_review_submit", `git push origin HEAD:${PR.branch}`, "mussa"]) {
      expect(lastText()).toContain(piece);
    }
    expect(lastText()).not.toContain("trocar lib");
    expect(after.log.findLast((event) => event.who === "human")).toMatchObject({ who: "human", by: "mussa", items: [{ id: "f1" }, { id: "f2" }] });
  });

  it("'não fazer' tira a sugestão da lista por decisão de uma pessoa; 'fazer' vai ao revisor, na mesma chamada", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION, { severity: "suggestion", title: "extrair helper" }, { severity: "suggestion", title: "trocar lib" }],
      headSha: SHA1, summary: "só sugestões",
    });
    send.mockClear();
    const after = await o.orch.decideSuggestions(review.id, { apply: ["f2"], skip: ["f1", "f3"] }, "mussa");
    expect(after.findings.map((f) => [f.id, f.status, f.humanDecision])).toEqual([
      ["f1", "dropped", "drop"], ["f2", "open", undefined], ["f3", "dropped", "drop"],
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("extrair helper");
    expect(lastText()).not.toContain("trocar lib");
    const human = after.log.filter((e) => e.who === "human");
    expect(human.map((e) => e.text)).toEqual(["Não fazer as sugestões f1, f3.", "Pediu ao revisor aplicar a sugestão f2."]);
    // only 'não fazer': nothing goes to the author
    send.mockClear();
    const o2 = await o.orch.decideSuggestions(review.id, { skip: ["f2"] }, "mussa");
    expect(o2.findings[1]).toMatchObject({ status: "dropped" });
    expect(send).not.toHaveBeenCalled();
  });

  it("sugestão pedida fica marcada e não vai ao autor de novo enquanto ele não responde; 'não fazer' ainda vale", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION, { severity: "suggestion", title: "extrair helper" }], headSha: SHA1, summary: "só sugestões",
    });
    const after = await o.orch.requestSuggestions(review.id, ["f1", "f2"], "mussa");
    expect(after.findings.map((f) => f.requested?.by)).toEqual(["mussa", "mussa"]);
    send.mockClear();
    await expect(o.orch.requestSuggestions(review.id, ["f1"], "mussa")).rejects.toThrow(/ja_pedida: f1/);
    expect(send).not.toHaveBeenCalled();
    const dropped = await o.orch.decideSuggestions(review.id, { skip: ["f2"] }, "mussa");
    expect(dropped.findings[1]).toMatchObject({ status: "dropped" });
    // withdrawn, it is no longer with the author: the mark goes with it
    expect(dropped.findings[1]?.requested).toBeUndefined();
  });

  it("resposta do autor que deixa de fora uma sugestão pedida é recusada, sem gravar nada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [SUGGESTION, { severity: "suggestion", title: "extrair helper" }], headSha: SHA1, summary: "só sugestões",
    });
    await o.orch.requestSuggestions(review.id, ["f1", "f2"], "mussa");
    await expect(o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "renomeei" }], headSha: SHA2, reviewId: review.id,
    })).rejects.toThrow(/sugestao_sem_resposta: f2 .*\(fixed com o commit, ou wontfix com o motivo de não dar para fazer exatamente o que ela mostra\)/);
    const untouched = await o.store.getReview(review.id);
    expect(untouched?.findings.map((f) => [f.status, f.requested?.by])).toEqual([["open", "mussa"], ["open", "mussa"]]);
    await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [
        { id: "f1", status: "fixed", commit: "c1", reply: "renomeei" },
        { id: "f2", status: "wontfix", reply: "fora do escopo deste PR" },
      ],
      headSha: SHA2, reviewId: review.id,
    });
    const answered = await o.store.getReview(review.id);
    expect(answered?.findings.map((f) => [f.status, f.requested])).toEqual([["fixed", undefined], ["wontfix", undefined]]);
  });

  it("sugestão pedida que o autor respondeu e o revisor reabriu pode ser pedida de novo (f10)", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "só sugestão" });
    await o.orch.requestSuggestions(review.id, ["f1"], "mussa");
    await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "renomeei" }], headSha: SHA2, reviewId: review.id,
    });
    const answered = await o.store.getReview(review.id);
    expect(answered?.findings[0]?.requested).toBeUndefined();
    // the author's push after ready sends the review back to the reviewer (round 2), which reopens the suggestion
    const back = await o.orch.reopenAfterHeadMoved(review.id, "mussa");
    expect(back).toMatchObject({ phase: "reviewing", round: 2 });
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "o nome segue confuso" }],
      headSha: SHA2, summary: "reabri a sugestão",
    });
    const reopened = await o.store.getReview(review.id);
    expect(reopened?.findings[0]).toMatchObject({ status: "open" });
    expect(reopened?.findings[0]?.requested).toBeUndefined();
    send.mockClear();
    await o.orch.requestSuggestions(review.id, ["f1"], "mussa");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("envio ao revisor que falha para a revisão com o motivo, e 'Tentar de novo' reenvia a mesma sugestão pedida", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "ok" });
    sendFailure = new Error("terminal fora do ar");
    const stuck = await o.orch.decideSuggestions(review.id, { apply: ["f1"] }, "mussa");
    expect(stuck).toMatchObject({ phase: "impasse", impasseReason: expect.stringContaining("terminal fora do ar") });
    sendFailure = null;
    send.mockClear();
    expect(await o.orch.retryReview(review.id, "mussa")).toMatchObject({ phase: "reviewing", round: 2 });
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining("nome de variável confuso")]);
  });

  it("com o merge saindo, pedir uma sugestão é recusado e nada muda", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "ok" });
    expect(o.orch.claimMerge(review.id)).toBe(true);
    onTestFinished(() => o.orch.releaseMerge(review.id));
    await expect(o.orch.requestSuggestions(review.id, ["f1"], "mussa")).rejects.toThrow(/merge_em_andamento/);
    expect((await o.store.getReview(review.id))?.findings[0]?.requested).toBeUndefined();
  });

  it("a mesma sugestão nos dois lados não muda nada", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "ok" });
    await expect(o.orch.decideSuggestions(review.id, { apply: ["f1"], skip: ["f1"] }, "mussa")).rejects.toThrow(/sem_sugestao/);
    expect((await o.store.getReview(review.id))?.findings[0]).toMatchObject({ status: "open" });
    expect((await o.store.getReview(review.id))?.findings[0]?.requested).toBeUndefined();
  });

  it("só sugestão em aberto pode ser pedida; nada escolhido ou revisão encerrada é recusado", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await expect(o.orch.requestSuggestions(review.id, ["f1"], "mussa")).rejects.toThrow(/sem_sugestao/);
    await expect(o.orch.requestSuggestions(review.id, [], "mussa")).rejects.toThrow(/sem_sugestao/);
    await o.orch.cancelReview(review.id, "mussa");
    await expect(o.orch.requestSuggestions(review.id, ["f2"], "mussa")).rejects.toThrow(/revisao_encerrada/);
  });
});

describe("tentar de novo e cancelar", () => {
  it("impasse por falha de relay sai com retry", async () => {
    const o = await load();
    const { author, review } = await started(o);
    sendFailure = new Error("terminal not ready: Claude is still starting");
    const stuck = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(stuck).toMatchObject({ phase: "impasse", impasseReason: expect.stringContaining("terminal not ready") });
    sendFailure = null;
    send.mockClear();
    calls.length = 0;

    const after = await o.orch.retryReview(review.id, "u-autor");
    // the reviewer's round had already been delivered: the turn goes back to the author, with the list
    expect(after).toMatchObject({ phase: "fixing", round: 1, nudges: 0 });
    expect(after.impasseReason).toBeUndefined();
    expect(calls).toEqual([`actor:u-autor:${author.id}`, `send:${author.id}`]);
    expect(lastText()).toContain("token vaza no log");
    expect(after.log.some((e) => e.who === "human")).toBe(true);
    // in fixing, tentar de novo resends the list (the author's AI may have stopped without the tool)
    send.mockClear();
    await expect(o.orch.retryReview(review.id, "u-autor")).resolves.toMatchObject({ phase: "fixing", round: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(author.id);
  });

  it("retry em fixing com o autor parado reenvia a lista, zera os lembretes e não despausa", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    // a reminder already spent: the author's AI finished a turn without answering
    await o.store.mutateReview(review.id, (r) => {
      r.nudges = 1;
    });
    send.mockClear();
    calls.length = 0;
    resume.mockClear();

    const after = await o.orch.retryReview(review.id, "u-merger");
    expect(after).toMatchObject({ phase: "fixing", round: 1, nudges: 0 });
    expect(calls).toEqual([`actor:u-autor:${author.id}`, `send:${author.id}`]);
    expect(lastText()).toContain("token vaza no log");
    expect(lastText()).toContain("vibehub_review_respond");
    expect(after.log.at(-1)).toMatchObject({ who: "human" });
    expect(after.log.at(-1)?.text).toMatch(/autor/);
    // the same path as the reminder: does not take anybody out of Paused
    expect(resume).not.toHaveBeenCalled();

    // the person paused the author's card: the resend is refused and becomes an impasse with the reason
    await o.registry.applyOpenTerminal(author.id);
    await o.registry.pauseCard(author.id, { effective: true });
    const paused = await o.orch.retryReview(review.id, "u-merger");
    expect(paused).toMatchObject({ phase: "impasse", impasseReason: expect.stringMatching(/paused/) });
    expect(resume).not.toHaveBeenCalled();
    expect((await o.registry.getCard(author.id))?.column).toBe("paused");
  });

  it("retry em reviewing reenvia a rodada ao revisor; esperando a decisão humana não há o que tentar", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.store.mutateReview(review.id, (r) => {
      r.nudges = 1;
    });
    const after = await o.orch.retryReview(review.id, "u-revisor");
    expect(after).toMatchObject({ phase: "reviewing", round: 1, nudges: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain('skill "code-review"');

    // the reviewer's round landed and only a question was left: it is the human's turn, who decides on the panel
    const waiting = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    expect(waiting).toMatchObject({ phase: "reviewing", lastSubmitRound: 1 });
    send.mockClear();
    await expect(o.orch.retryReview(review.id, "u-revisor")).rejects.toThrow(/nada_a_tentar/);
    expect(send).not.toHaveBeenCalled();
  });

  it("retry de um impasse sem a rodada do revisor devolve a vez ao revisor; impasse de rodadas não tem retry", async () => {
    const o = await load();
    const { author } = await seed(o);
    sendFailure = new Error("no agent running");
    const review = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    expect(review.phase).toBe("impasse");
    sendFailure = null;
    send.mockClear();
    const after = await o.orch.retryReview(review.id, "u-revisor");
    expect(after).toMatchObject({ phase: "reviewing", round: 1 });
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain('skill "code-review"');

    await o.store.mutateReview(review.id, (r) => {
      r.phase = "impasse";
      r.impasseReason = "rodadas";
    });
    await expect(o.orch.retryReview(review.id, "u-revisor")).rejects.toThrow(/nada_a_tentar/);
  });

  it("cancelar libera nova revisão do mesmo PR", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const cancelled = await o.orch.cancelReview(review.id, "u-autor");
    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.log.at(-1)).toMatchObject({ who: "human" });
    expect(await o.store.activeReviewFor(author.id, 7)).toBeUndefined();
    await expect(o.orch.cancelReview(review.id, "u-autor")).rejects.toThrow(/revisao_encerrada/);
    // a late submit of the cancelled review does nothing
    const late = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    expect(late.phase).toBe("cancelled");

    const again = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    expect(again.id).not.toBe(review.id);
    expect(again.phase).toBe("reviewing");
    expect((await o.store.activeReviewFor(author.id, 7))?.id).toBe(again.id);
  });
});

describe("merge humano: push depois do pronto e mergeado", () => {
  /** A review in `ready` at round `round`, with SHA1 reviewed; sends reset. */
  async function readyAt(o: Loaded, round: 1 | 3) {
    const { author, review } = await started(o);
    if (round === 3) {
      await o.store.mutateReview(review.id, (r) => {
        r.round = 3;
      });
    }
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, { round, findings: [], headSha: SHA1, summary: "ok" });
    expect(ready.phase).toBe("ready");
    send.mockClear();
    calls.length = 0;
    return { author, review: ready };
  }

  it("push depois do pronto reabre a rodada seguinte e manda o diff ao revisor", async () => {
    const o = await load();
    const { review } = await readyAt(o, 1);
    const after = await o.orch.reopenAfterHeadMoved(review.id, "u-merger");
    expect(after).toMatchObject({ phase: "reviewing", round: 2, nudges: 0, reviewedSha: SHA1 });
    expect(after.approvePending).toBeUndefined();
    // it is the reviewer's turn again: the turn ending without a submit is demanded again
    expect(after.lastSubmitRound).toBe(1);
    // through the same path as the relay: reviewer as actor, then the text of round 2's delta
    expect(calls).toEqual([`actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`]);
    const text = lastText();
    for (const piece of ["rodada 2.", `git diff ${SHA1}..HEAD`, "vibehub_review_submit", "push depois do pronto"]) {
      expect(text).toContain(piece);
    }
    expect(after.log.some((e) => e.who === "system" && /push depois do pronto/i.test(e.text))).toBe(true);
    expect(deliverSpy).not.toHaveBeenCalled();
  });

  it("push depois do pronto na rodada 3 ganha uma conferência extra do revisor, não um impasse", async () => {
    const o = await load();
    const { review } = await readyAt(o, 3);
    const after = await o.orch.reopenAfterHeadMoved(review.id, "u-merger");
    expect(after).toMatchObject({ phase: "reviewing", round: 3, lastSubmitRound: 2 });
    expect(after.impasseReason).toBeUndefined();
    // the reviewer gets round 3's delta and can submit again on it
    expect(send).toHaveBeenCalledTimes(1);
    expect(lastText()).toContain("rodada 3.");
    expect(after.log.at(-1)?.text).toMatch(/conferência extra/);
    const checked = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 3, findings: [], headSha: SHA2, summary: "ok" });
    expect(checked).toMatchObject({ phase: "ready", reviewedSha: SHA2 });
  });

  it("bloqueante achado na conferência extra da última rodada vira impasse (o teto de rodadas continua valendo)", async () => {
    const o = await load();
    const { review } = await readyAt(o, 3);
    await o.orch.reopenAfterHeadMoved(review.id, "u-merger");
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [{ ...BLOCKER, introducedInRound: 3 }], headSha: SHA2, summary: "o push quebrou o login",
    });
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
  });

  it("reabrir só vale em ready: revisão que andou ou fechou no meio do merge fica como está", async () => {
    const o = await load();
    const { review } = await readyAt(o, 1);
    await o.orch.cancelReview(review.id, "u-autor");
    const after = await o.orch.reopenAfterHeadMoved(review.id, "u-merger");
    expect(after).toMatchObject({ phase: "cancelled", round: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it("mergeado grava a fase, avisa os dois cards e é idempotente", async () => {
    const o = await load();
    const { author, review } = await readyAt(o, 1);
    const merged = await o.orch.markReviewMerged(review.id, "merger");
    expect(merged.phase).toBe("merged");
    expect(merged.log.at(-1)).toMatchObject({ who: "human" });
    expect((await messagesOn(o, author.id)).at(-1)?.text).toMatch(/PR #7: mergeado em dev/);
    expect((await messagesOn(o, review.reviewerCardId)).at(-1)?.text).toMatch(/PR #7: mergeado em dev/);
    // merged is not active: the card can ask for a review of that PR again
    expect(await o.store.activeReviewFor(author.id, 7)).toBeUndefined();
    const again = await o.orch.markReviewMerged(review.id, "merger");
    expect(again.log).toHaveLength(merged.log.length);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("push do autor depois do pronto (a IA do autor mexeu no PR)", () => {
  /** A review in `ready` at round `round`, with SHA1 reviewed; sends reset and the orchestrator hooked up. */
  async function readyAt(o: Loaded, round: 1 | 3 = 1) {
    const { author, review } = await started(o);
    if (round === 3) {
      await o.store.mutateReview(review.id, (r) => {
        r.round = 3;
      });
    }
    // From round 2 on the list is closed: the suggestion only gets in on round 1.
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round, findings: round === 1 ? [SUGGESTION] : [], headSha: SHA1, summary: "sem bloqueante",
    });
    expect(ready.phase).toBe("ready");
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    send.mockClear();
    prHead.mockClear();
    calls.length = 0;
    return { author, review: ready, off: o.orch.startReviewOrchestrator({ graceMs: 0 }) };
  }
  const endTurn = async (o: Loaded, cardId: string) => {
    await o.events.observeCardStatus(cardId, "waiting", "working");
    await o.events.observeCardStatus(cardId, "working", "waiting");
  };
  /** Deixa o listener (folga 0) e a leitura do head assentarem. */
  const settle = () => new Promise((r) => setTimeout(r, 40));

  it("fim do turno do autor com push novo: a revisão volta ao revisor na rodada seguinte, sem clique de merge", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o);
    try {
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("reviewing"));
      expect(prHead).toHaveBeenCalledWith(author.id, PR.url);
      const after = (await o.store.getReview(review.id))!;
      expect(after).toMatchObject({ round: 2, reviewedSha: SHA1, lastSubmitRound: 1 });
      // the reviewer gets the delta since the approved commit, saying it was the author who pushed
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
      expect(calls).toEqual([`actor:u-revisor:${review.reviewerCardId}`, `send:${review.reviewerCardId}`]);
      for (const piece of ["O autor empurrou commits no PR #7", "rodada 2.", `git diff ${SHA1}..HEAD`, "vibehub_review_submit"]) {
        expect(lastText()).toContain(piece);
      }
      expect(lastText()).not.toContain("Merge recusado");
      expect(after.log.at(-1)).toMatchObject({ who: "system" });
      expect(after.log.at(-1)?.text).toMatch(/O autor empurrou depois do pronto \(head bbbbbbb\).*Rodada 2:/);
      expect(deliverSpy).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("vale com uma pessoa usando o card do autor (é ela quem mandou a IA mexer)", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o);
    try {
      await o.registry.markCardHumanActive(author.id, undefined);
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("reviewing"));
    } finally {
      off();
    }
  });

  it("head igual ao aprovado, ou leitura que falha: a revisão fica pronta e ninguém recebe nada", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o);
    try {
      prHeadNow = SHA1;
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(prHead).toHaveBeenCalledTimes(1));
      await settle();
      prHeadNow = null;
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(prHead).toHaveBeenCalledTimes(2));
      await settle();
      expect(await o.store.getReview(review.id)).toMatchObject({ phase: "ready", round: 1 });
      expect(send).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("dois fins de turno com o mesmo push reabrem uma vez só", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o);
    try {
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("reviewing"));
      await settle();
      expect((await o.store.getReview(review.id))?.round).toBe(2);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("na rodada 3 o push depois do pronto volta ao revisor numa conferência extra (aplicar sugestões não trava o PR)", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o, 3);
    try {
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("reviewing"));
      expect(await o.store.getReview(review.id)).toMatchObject({ round: 3, lastSubmitRound: 2 });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    } finally {
      off();
    }
  });

  it("fim de turno do revisor não lê o PR; o do autor fora de ready lê, mas push em fixing é a resposta, não reabre", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      prHeadNow = SHA2;
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
      await endTurn(o, review.reviewerCardId);
      await settle();
      expect(prHead).not.toHaveBeenCalled();
      // fixing: the author fixes through the list; their push is the answer, not a push after ready
      await o.registry.markCardHumanActive(author.id, undefined);
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(prHead).toHaveBeenCalledTimes(1));
      await settle();
      expect((await o.store.getReview(review.id))?.phase).toBe("fixing");
    } finally {
      off();
    }
  });

  it("uma leitura velha (o head lido já é o aprovado) não reabre", async () => {
    const o = await load();
    const { review, off } = await readyAt(o);
    off();
    const after = await o.orch.reopenAfterHeadMoved(review.id, "teste", { cause: "push", headSha: SHA1 });
    expect(after).toMatchObject({ phase: "ready", round: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  async function roundsImpasse(o: Loaded) {
    const { author, review } = await started(o);
    await o.store.mutateReview(review.id, (r) => {
      r.round = 3;
    });
    const stuck = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [BLOCKER], headSha: SHA1, summary: "bloqueante novo",
    });
    expect(stuck).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    send.mockClear();
    calls.length = 0;
    return { author, review: stuck };
  }

  it("push depois do impasse por rodadas volta ao revisor numa conferência extra, e o fixed dele deixa a revisão pronta", async () => {
    const o = await load();
    const { review } = await roundsImpasse(o);
    prHeadNow = SHA2;
    const reopened = await o.orch.syncReviewWithGithub(review.id);
    expect(reopened).toMatchObject({ phase: "reviewing", round: 3, lastSubmitRound: 2, reviewedSha: SHA1, prHeadSha: SHA2 });
    expect(reopened?.impasseReason).toBeUndefined();
    expect(reopened?.log.at(-1)?.text).toMatch(/O autor empurrou depois do impasse \(head bbbbbbb\).*conferência extra/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("depois do impasse");
    expect(lastText()).toContain(`git diff ${SHA1}..HEAD`);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f1", status: "fixed", reviewerReply: "corrigido no push" }], headSha: SHA2, summary: "ok",
    });
    expect(after).toMatchObject({ phase: "ready", reviewedSha: SHA2 });
  });

  it("no impasse por rodadas, head igual ao revisado não reabre; impasse por outro motivo não reabre com push", async () => {
    const o = await load();
    const { review } = await roundsImpasse(o);
    prHeadNow = SHA1;
    expect(await o.orch.syncReviewWithGithub(review.id)).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    await o.store.mutateReview(review.id, (r) => {
      r.impasseReason = "IA não respondeu";
    });
    prHeadNow = SHA2;
    expect(await o.orch.syncReviewWithGithub(review.id)).toMatchObject({ phase: "impasse", impasseReason: "IA não respondeu" });
    expect(send).not.toHaveBeenCalled();
  });

  it("merge da base sem mudar o diff do PR: a revisão segue pronta no head novo, com Approve e testes do merge de novo", async () => {
    const o = await load();
    const { review, off } = await readyAt(o);
    off();
    await o.store.mutateReview(review.id, (r) => {
      r.autoMergeFailedRound = 1;
    });
    prHeadNow = SHA2;
    prDiff.unchanged = true;
    const after = await o.orch.syncReviewWithGithub(review.id);
    expect(prDiffUnchanged).toHaveBeenCalledWith(review.cardId, PR.url, PR.base, SHA1, SHA2);
    expect(after).toMatchObject({ phase: "ready", round: 1, reviewedSha: SHA2, prHeadSha: SHA2 });
    expect(after?.autoMergeFailedRound).toBeUndefined();
    expect(after?.log.at(-1)?.text).toMatch(/Merge da base dev no PR \(head bbbbbbb\) sem mudar o diff do PR/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("--approve");
    await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledWith(review.cardId, PR.url, SHA2, "dev"));
  });

  it("merge da base sem mudar o diff do PR, no impasse por rodadas: o impasse fica, no head novo, sem chamar ninguém", async () => {
    const o = await load();
    const { review } = await roundsImpasse(o);
    prHeadNow = SHA2;
    prDiff.unchanged = true;
    const after = await o.orch.syncReviewWithGithub(review.id);
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas", reviewedSha: SHA2 });
    expect(send).not.toHaveBeenCalled();
  });

  it("o diff só é comparado quando o head novo pode reabrir: em fixing não vai ao GitHub comparar", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    prHeadNow = SHA2;
    await o.orch.syncReviewWithGithub(review.id);
    expect(prDiffUnchanged).not.toHaveBeenCalled();
  });

  it("no impasse por rodadas, o fim do turno do autor sempre confere o PR: um push logo depois de outra conferência reabre sem esperar o intervalo", async () => {
    const o = await load();
    const { author, review } = await roundsImpasse(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      prHeadNow = SHA1;
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(prHead).toHaveBeenCalledTimes(1));
      await settle();
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("reviewing"));
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    } finally {
      off();
    }
  });

  it("o impasse a que a conferência extra chega depois do push é um aviso novo nos cards do autor e do revisor", async () => {
    const o = await load();
    const { author, review } = await roundsImpasse(o);
    const impasseNotices = async (cardId: string) => (await messagesOn(o, cardId)).filter((e) => String(e.id).includes(":impasse:"));
    expect(await impasseNotices(author.id)).toHaveLength(1);
    expect(await impasseNotices(review.reviewerCardId)).toHaveLength(1);
    prHeadNow = SHA2;
    expect(await o.orch.syncReviewWithGithub(review.id)).toMatchObject({ phase: "reviewing" });
    const again = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "o push não resolveu" }], headSha: SHA2, summary: "segue travado",
    });
    expect(again).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    expect(await impasseNotices(author.id)).toHaveLength(2);
    expect(await impasseNotices(review.reviewerCardId)).toHaveLength(2);
  });

  it("merge recusado não reabre impasse por rodadas: só o push do autor reabre o impasse", async () => {
    const o = await load();
    const { review } = await roundsImpasse(o);
    const after = await o.orch.reopenAfterHeadMoved(review.id, "u-merger");
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    expect(send).not.toHaveBeenCalled();
  });

  it("duas conferências do GitHub no mesmo head novo, ao mesmo tempo: a revisão avança uma vez só (uma nota, um Approve, um gate)", async () => {
    const o = await load();
    const { review, off } = await readyAt(o);
    off();
    const compare = { release: null as ((same: boolean) => void) | null };
    prDiffUnchanged.mockImplementationOnce(() => new Promise<boolean>((r) => { compare.release = r; }));
    prDiffUnchanged.mockImplementationOnce(async () => true);
    gateSpy.mockClear();
    prHeadNow = SHA2;
    const first = o.orch.syncReviewWithGithub(review.id, "painel aberto");
    await vi.waitFor(() => expect(prDiffUnchanged).toHaveBeenCalledTimes(1));
    await o.orch.syncReviewWithGithub(review.id, "fim do turno do autor");
    compare.release?.(true);
    await first;
    const after = await o.store.getReview(review.id);
    expect(after).toMatchObject({ phase: "ready", reviewedSha: SHA2 });
    expect(after?.log.filter((l) => l.text.startsWith("Merge da base"))).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledWith(review.cardId, PR.url, SHA2, "dev"));
    await new Promise((r) => setTimeout(r, 40));
    expect(gateSpy.mock.calls.filter((c) => c[2] === SHA2)).toHaveLength(1);
  });

  it("revisão cancelada enquanto o diff é comparado fica cancelada: a comparação que volta depois não avança o commit revisado", async () => {
    const o = await load();
    const { review, off } = await readyAt(o);
    off();
    const compare = { release: null as ((same: boolean) => void) | null };
    prDiffUnchanged.mockImplementationOnce(() => new Promise<boolean>((r) => { compare.release = r; }));
    prHeadNow = SHA2;
    const sync = o.orch.syncReviewWithGithub(review.id);
    await vi.waitFor(() => expect(prDiffUnchanged).toHaveBeenCalledTimes(1));
    await o.orch.cancelReview(review.id, "mussa");
    compare.release?.(true);
    await sync;
    expect(await o.store.getReview(review.id)).toMatchObject({ phase: "cancelled", reviewedSha: SHA1 });
    expect(send.mock.calls.filter((c) => String(c[1]).includes("--approve"))).toHaveLength(0);
  });

  it("o delta lista as sugestões em aberto, e o fixed do revisor numa sugestão aplicada vale", async () => {
    const o = await load();
    const { author, review, off } = await readyAt(o);
    try {
      prHeadNow = SHA2;
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(lastText()).toContain("Sugestões (não bloqueiam)");
      expect(lastText()).toContain("nome de variável confuso");
      const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
        round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed", reviewerReply: "renomeado no diff" }], headSha: SHA2, summary: "ok",
      });
      expect(after).toMatchObject({ phase: "ready", round: 2, reviewedSha: SHA2 });
      expect(after.findings[0]).toMatchObject({ id: "f1", severity: "suggestion", status: "fixed", reviewerReply: "renomeado no diff" });
    } finally {
      off();
    }
  });
});

describe("o PR mudou no GitHub fora do painel (merge à mão, PR fechado)", () => {
  const endTurn = async (o: Loaded, cardId: string) => {
    await o.events.observeCardStatus(cardId, "waiting", "working");
    await o.events.observeCardStatus(cardId, "working", "waiting");
  };
  async function readyReview(o: Loaded) {
    const { author, review } = await started(o);
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "ok" });
    send.mockClear();
    calls.length = 0;
    return { author, review: ready };
  }

  it("mergeado direto no GitHub: no fim do turno do autor a revisão fecha como mergeada, o PR do card é marcado e a branch sai", async () => {
    const o = await load();
    const { author, review } = await readyReview(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      prHeadNow = SHA2;
      prStateNow = "MERGED";
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("merged"));
      const after = (await o.store.getReview(review.id))!;
      expect(after.log.at(-1)).toMatchObject({ who: "system" });
      expect(after.log.at(-1)?.text).toMatch(/Mergeado em dev fora do painel/);
      // the same post-merge as deliver: the card's PR marked and the branch off GitHub
      await vi.waitFor(() => expect(afterMerged).toHaveBeenCalledWith(author.id, PR.url, "dev", PR.branch));
      // the reviewer's card goes along, as with the button
      await vi.waitFor(async () => expect((await o.registry.getCard(review.reviewerCardId))?.column).toBe("done"));
      expect(send).not.toHaveBeenCalled();
      expect(deliverSpy).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("mergeado no GitHub no meio da correção também fecha (qualquer fase aberta)", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    prHeadNow = SHA2;
    prStateNow = "MERGED";
    const after = await o.orch.syncReviewWithGithub(review.id);
    expect(after?.phase).toBe("merged");
    expect(afterMerged).toHaveBeenCalledWith(author.id, PR.url, "dev", PR.branch);
  });

  it("o head atual do PR fica gravado (o painel mostra revisado x atual); em fixing isso não reabre nada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect((await o.store.getReview(review.id))?.prHeadSha).toBe(SHA1);
    prHeadNow = SHA2;
    const after = await o.orch.syncReviewWithGithub(review.id);
    expect(after).toMatchObject({ phase: "fixing", prHeadSha: SHA2, reviewedSha: SHA1 });
    const answered = await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "ok" }], headSha: SHA3 });
    expect(answered.prHeadSha).toBe(SHA3);
  });

  it("leitura lenta do GitHub não sobrescreve o head mais novo que o autor gravou no meio", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    prHead.mockImplementationOnce(async () => {
      // while gh pr view takes its time, the author answers with the new head
      await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", reply: "ok" }], headSha: SHA3 });
      return { state: "OPEN", headSha: SHA2 };
    });
    await o.orch.syncReviewWithGithub(review.id);
    expect((await o.store.getReview(review.id))?.prHeadSha).toBe(SHA3);
  });

  it("PR fechado sem merge no GitHub: a revisão é cancelada e a branch fica", async () => {
    const o = await load();
    const { review } = await readyReview(o);
    prHeadNow = SHA1;
    prStateNow = "CLOSED";
    const after = await o.orch.syncReviewWithGithub(review.id);
    expect(after?.phase).toBe("cancelled");
    expect(after?.log.at(-1)?.text).toMatch(/fechado no GitHub sem merge/);
    expect(afterMerged).not.toHaveBeenCalled();
    expect(await o.store.activeReviewFor(review.cardId, 7)).toBeUndefined();
  });

  it("com o merge do botão em andamento, a conferência do GitHub não fecha a revisão como 'fora do painel'", async () => {
    const o = await load();
    const { review } = await readyReview(o);
    prHeadNow = SHA1;
    prStateNow = "MERGED";
    expect(o.orch.claimMerge(review.id)).toBe(true);
    try {
      expect((await o.orch.syncReviewWithGithub(review.id))?.phase).toBe("ready");
      expect(afterMerged).not.toHaveBeenCalled();
      // a second merge at the same time does not get the turn
      expect(o.orch.claimMerge(review.id)).toBe(false);
    } finally {
      o.orch.releaseMerge(review.id);
    }
    expect((await o.orch.syncReviewWithGithub(review.id))?.phase).toBe("merged");
  });

  it("revisão já encerrada não vai ao GitHub; leitura que falha não muda nada", async () => {
    const o = await load();
    const { review } = await readyReview(o);
    prHeadNow = null;
    expect((await o.orch.syncReviewWithGithub(review.id))?.phase).toBe("ready");
    await o.orch.markReviewMerged(review.id, "merger");
    prHead.mockClear();
    prHeadNow = SHA2;
    prStateNow = "CLOSED";
    expect((await o.orch.syncReviewWithGithub(review.id))?.phase).toBe("merged");
    expect(prHead).not.toHaveBeenCalled();
  });

  it("a leitura do painel tem freio: duas leituras no mesmo minuto vão ao GitHub uma vez só", async () => {
    const o = await load();
    const { review } = await readyReview(o);
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    prHead.mockClear();
    prHeadNow = SHA1;
    prHead.mockClear();
    await o.orch.reviewForRead(review);
    await o.orch.reviewForRead(review);
    expect(prHead).toHaveBeenCalledTimes(1);
  });
});

describe("conversa das IAs: cada fala leva os achados de que trata", () => {
  it("revisor, autor e humano: itens com a resposta daquele momento, e quem fez na fala humana", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const r1 = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER, QUESTION], headSha: SHA1, summary: "um bloqueante e uma dúvida",
    });
    expect(r1.log.find((e) => e.who === "reviewer")).toMatchObject({
      round: 1, text: "um bloqueante e uma dúvida",
      items: [{ id: "f1", status: "open", isNew: true }, { id: "f2", status: "open", isNew: true }],
    });

    const decided = await o.orch.decideQuestion(review.id, "f2", "drop", "mussa");
    expect(decided.log.at(-1)).toMatchObject({ who: "human", by: "mussa", items: [{ id: "f2", status: "dropped" }] });

    const r2 = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c0ffee1", reply: "token fora do log" }], headSha: SHA2,
    });
    expect(r2.log.find((e) => e.who === "author")).toMatchObject({
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c0ffee1", reply: "token fora do log" }],
    });

    const r3 = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "ainda vaza no catch" }], headSha: SHA2, summary: "r2",
    });
    const second = r3.log.filter((e) => e.who === "reviewer").at(-1);
    expect(second).toMatchObject({ round: 2, items: [{ id: "f1", status: "open", reply: "ainda vaza no catch" }] });
    // the author's round 1 message keeps the answer from back then, even after round 2
    expect(r3.log.find((e) => e.who === "author")?.items?.[0]?.reply).toBe("token fora do log");
    // system messages carry no items
    expect(r3.log.filter((e) => e.who === "system").every((e) => e.items === undefined)).toBe(true);
  });

  it("resposta longa é cortada com reticências e resposta vazia não vira item com reply", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", reply: "x".repeat(2000) }], headSha: SHA2,
    });
    const reply = after.log.find((e) => e.who === "author")?.items?.[0]?.reply ?? "";
    expect(reply.length).toBe(600);
    expect(reply.endsWith("…")).toBe(true);
    const cancelled = await o.orch.cancelReview(review.id, "kim");
    expect(cancelled.log.at(-1)).toMatchObject({ who: "human", by: "kim" });
    expect(cancelled.log.at(-1)?.items).toBeUndefined();
  });
});

describe("o card do revisor depois da revisão", () => {
  /** Entering `done` records the card's "completed" in a microtask: the test waits for it (and the disk goes quiet). */
  const concluded = async (o: Loaded, cardId: string) =>
    await vi.waitFor(async () =>
      expect((await o.events.eventsAfter(0)).events.some((e) => e.kind === "concluded" && e.cardId === cardId)).toBe(true));

  it("mergeado manda o card do revisor pra done (a retenção recolhe a worktree)", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.registry.applyOpenTerminal(review.reviewerCardId);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "ok" });
    expect((await o.registry.getCard(review.reviewerCardId))?.column).toBe("waiting");

    await o.orch.markReviewMerged(review.id, "merger");
    await concluded(o, review.reviewerCardId);
    const card = await o.registry.getCard(review.reviewerCardId);
    expect(card).toMatchObject({ column: "done", reviewOf: review.cardId });
    expect(card?.doneAt).toBeGreaterThan(0);
    // repeating does not touch anything (nor throw)
    await expect(o.orch.markReviewMerged(review.id, "merger")).resolves.toMatchObject({ phase: "merged" });
    expect((await o.registry.getCard(review.reviewerCardId))?.doneAt).toBe(card?.doneAt);
  });

  it("cancelado manda o card do revisor pra done; o do autor fica onde está", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.cancelReview(review.id, "u-autor");
    await concluded(o, review.reviewerCardId);
    expect((await o.registry.getCard(review.reviewerCardId))?.column).toBe("done");
    expect((await o.registry.getCard(author.id))?.column).toBe(author.column);
  });

  it("card do revisor que sumiu não impede de cancelar nem de marcar mergeado", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.registry.removeCard(review.reviewerCardId);
    await expect(o.orch.cancelReview(review.id, "u-autor")).resolves.toMatchObject({ phase: "cancelled" });
    await expect(o.orch.markReviewMerged(review.id, "merger")).resolves.toMatchObject({ phase: "merged" });
  });

  it("card excluído: revisão ativa em que ele é autor ou revisor é cancelada; devolve os cards de revisor do autor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    // an old review of the same card, already merged, also left a reviewer card
    const old = await o.store.mutateReview(review.id, (r) => {
      r.phase = "merged";
    });
    const current = await o.orch.startReview({
      cardId: author.id, prNumber: 7, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });

    const reviewerCards = await o.orch.closeReviewsOfRemovedCard(author.id, "u-owner");
    expect(reviewerCards.sort()).toEqual([old.reviewerCardId, current.reviewerCardId].sort());
    expect(await o.store.getReview(current.id)).toMatchObject({ phase: "cancelled" });
    expect((await o.store.getReview(current.id))?.log.at(-1)?.text).toMatch(/excluído/);
    // the merged one stays as it is: the history does not change
    expect(await o.store.getReview(old.id)).toMatchObject({ phase: "merged" });
    // de novo: nada a cancelar
    await expect(o.orch.closeReviewsOfRemovedCard(author.id, "u-owner")).resolves.toHaveLength(2);

    // the reviewer's card deleted on its own: its review is cancelled, and there is no reviewer card to take along
    const other = await o.registry.createCard({ projectId: author.projectId, title: "Outro" });
    await o.registry.recordCardPr(other.id, { ...PR, number: 8, url: "https://github.com/acme/widgets/pull/8" });
    const third = await o.orch.startReview({
      cardId: other.id, prNumber: 8, reviewerUserId: "u-revisor", authorUserId: "u-autor", mergerUserId: "u-merger", by: "u-autor",
    });
    await expect(o.orch.closeReviewsOfRemovedCard(third.reviewerCardId, "u-owner")).resolves.toEqual([]);
    expect(await o.store.getReview(third.id)).toMatchObject({ phase: "cancelled" });
  });
});

describe("falha de entrega e fim de turno sem ferramenta", () => {
  it("envio que falha vira impasse com o motivo, sem lançar", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.registry.updateCard(author.id, { column: "done" });
    await o.registry.hibernateCard(author.id);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    expect(after).toMatchObject({ phase: "impasse", impasseReason: expect.stringContaining("finished and asleep") });
    expect((await messagesOn(o, author.id)).map((e) => e.text)).toEqual([expect.stringMatching(/impasse/i)]);
  });

  it.each([
    ["card do autor concluído por uma pessoa não entra na lista de falhas do vibehub", null, 0],
    ["card do autor sem agente entra na lista de falhas do vibehub", new Error("no agent running"), 1],
  ])("envio que falha: %s", async (_case, failure, capturedCount) => {
    const o = await load();
    const { onLogLine } = await import("../../utils/logger.js");
    const { isPlatformFailureLogLine } = await import("../platformFailures/backendError.js");
    const loggedLines: LogLine[] = [];
    onTestFinished(onLogLine("warn", (line) => loggedLines.push(line)));
    const { author, review } = await started(o);
    await o.registry.updateCard(author.id, { column: "done" });
    await o.registry.hibernateCard(author.id);
    sendFailure = failure;
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    expect(after.phase).toBe("impasse");
    expect(loggedLines.filter((line) => isPlatformFailureLogLine(line, undefined, Date.now()))).toHaveLength(capturedCount);
  });

  it("aprovação que não chega ao revisor mantém o ready com approvePending, avisa e o retry reenvia", async () => {
    const o = await load();
    const { author, review } = await started(o);
    sendFailure = new Error("no agent running");
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "x" });
    expect(after).toMatchObject({ phase: "ready", approvePending: true });
    expect(after.log.some((e) => e.text.includes("no agent running"))).toBe(true);
    for (const cardId of [author.id, review.reviewerCardId]) {
      expect((await messagesOn(o, cardId)).map((e) => e.text)).toContain(
        "PR #7: Approve não publicado no GitHub — tente de novo pelo painel.");
    }

    sendFailure = null;
    send.mockClear();
    const retried = await o.orch.retryReview(review.id, "u-revisor");
    expect(retried.phase).toBe("ready");
    expect(retried.approvePending).toBeFalsy();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(lastText()).toContain("--approve");
    // with nothing pending, there is nothing to retry
    await expect(o.orch.retryReview(review.id, "u-revisor")).rejects.toThrow(/nada_a_tentar/);
  });

  it("envio que falha depois que a revisão andou não vira impasse", async () => {
    const o = await load();
    const { review } = await started(o);
    // while the list goes out to the author, their answer lands (round 2); the send then fails
    sendHook = async () => {
      await o.store.mutateReview(review.id, (r) => {
        r.lastRespondRound = 1;
        r.round = 2;
        r.phase = "reviewing";
      });
    };
    sendFailure = new Error("terminal not ready");
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "x" });
    expect(after).toMatchObject({ phase: "reviewing", round: 2 });
    expect(after.impasseReason).toBeUndefined();
  });

  it("turno sem submit: lembra uma vez, depois impasse", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      const turn = async (cardId: string) => {
        await o.events.observeCardStatus(cardId, "waiting", "working");
        await o.events.observeCardStatus(cardId, "working", "waiting");
      };
      // the reviewer finished the turn without calling vibehub_review_submit
      await turn(review.reviewerCardId);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
      expect(lastText()).toMatch(/sem chamar/);
      expect(lastText()).toContain("vibehub_review_submit");
      expect(lastText()).toContain('skill "code-review"');
      expect((await o.store.getReview(review.id))?.nudges).toBe(1);

      // again: impasse "IA não respondeu", with no more sends
      await turn(review.reviewerCardId);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
      expect(await o.store.getReview(review.id)).toMatchObject({ impasseReason: "IA não respondeu" });
      expect(send).toHaveBeenCalledTimes(1);
      // the notice is recorded right after the mutation: wait for it too
      await vi.waitFor(async () =>
        expect((await messagesOn(o, author.id)).map((e) => e.text)).toEqual([expect.stringMatching(/impasse/i)]));
    } finally {
      off();
    }
  });

  it("turno que termina depois do submit não lembra; o lembrete do autor reenvia a lista e o submit zera a conta", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      const turn = async (cardId: string) => {
        await o.events.observeCardStatus(cardId, "waiting", "working");
        await o.events.observeCardStatus(cardId, "working", "waiting");
      };
      // a reminder to the reviewer, then the submit arrives: nudges goes back to 0
      await turn(review.reviewerCardId);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
      expect((await o.store.getReview(review.id))?.nudges).toBe(0);
      expect(send).toHaveBeenCalledTimes(2); // a lista ao autor

      // the turn of the reviewer who submitted ends: nothing to remind
      await turn(review.reviewerCardId);
      await new Promise((r) => setTimeout(r, 20));
      expect(send).toHaveBeenCalledTimes(2);

      // the author finishes without answering: a reminder with the list again
      await turn(author.id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
      expect(send.mock.calls[2]![0]).toBe(author.id);
      expect(lastText()).toMatch(/sem chamar/);
      expect(lastText()).toContain("vibehub_review_respond");
      expect(lastText()).toContain("token vaza no log");
      expect((await o.store.getReview(review.id))?.nudges).toBe(1);

      // a card without a review finishing its turn touches nothing (and the listener does not throw)
      const other = await o.registry.createCard({ projectId: author.projectId, title: "Outro" });
      await turn(other.id);
      await new Promise((r) => setTimeout(r, 20));
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      off();
    }
  });

  /** Author in fixing (the list has already arrived), with the listener hooked up. */
  async function fixing(o: Loaded) {
    const s = await started(o);
    await o.orch.submitReviewerRound(s.review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    send.mockClear();
    calls.length = 0;
    resume.mockClear();
    return { ...s, off: o.orch.startReviewOrchestrator({ graceMs: 0 }) };
  }
  const endTurn = async (o: Loaded, cardId: string, declared?: { state?: "needs_me" | "blocked" }) => {
    await o.events.observeCardStatus(cardId, "waiting", "working");
    await o.events.observeCardStatus(cardId, "working", "waiting", declared);
  };
  /**
   * The turn with the skip condition does not count: the next turn, already without it, is the FIRST reminder
   * (had the first one counted, the second would be an impasse).
   */
  async function expectOnlyTheSecondCounts(o: Loaded, reviewId: string) {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const r = await o.store.getReview(reviewId);
    expect(r).toMatchObject({ phase: "fixing", nudges: 1 });
    expect(lastText()).toMatch(/sem chamar/);
  }

  it("rodada do autor que vira impasse por falta de resposta fecha a linha de correções como interrompida", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    try {
      const { workStepTrackerService } = await import("./workStepTracker.service.js");
      const { workStepStore } = await import("./workStep.store.js");
      await workStepTrackerService.observeEvent(author.id, { type: "tool_use", id: "t-edit", name: "Edit", input: {} }, Date.now());
      await endTurn(o, author.id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await endTurn(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
      await vi.waitFor(() => expect(workStepTrackerService.liveStep(author.id)).toBeUndefined());
      await workStepTrackerService.observeEvent(author.id, { type: "tool_use", id: "t-depois", name: "Bash", input: {} }, Date.now());
      const steps = await workStepStore.listForReview(review.id);
      expect(steps).toEqual([expect.objectContaining({ kind: "fixes", endedAt: expect.any(Number) })]);
      expect(steps[0]!.outcome).toBeUndefined();
    } finally {
      off();
    }
  });

  it("turno com pessoa usando o card não conta", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    try {
      await o.registry.markCardHumanActive(author.id, undefined);
      await endTurn(o, author.id);
      await new Promise((r) => setTimeout(r, 30));
      expect(send).not.toHaveBeenCalled();
      await o.registry.markCardHumanActive(author.id, undefined, 0);
      await endTurn(o, author.id);
      await expectOnlyTheSecondCounts(o, review.id);
    } finally {
      off();
    }
  });

  it("turno em que o agente declarou needs_me ou blocked não conta", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    try {
      await endTurn(o, author.id, { state: "needs_me" });
      await endTurn(o, author.id, { state: "blocked" });
      await new Promise((r) => setTimeout(r, 30));
      expect(send).not.toHaveBeenCalled();
      await endTurn(o, author.id);
      await expectOnlyTheSecondCounts(o, review.id);
    } finally {
      off();
    }
  });

  it("turno que termina com a frota ainda rodando em segundo plano não conta", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    const agentState = await import("../board/agentState.js");
    const fleetRunning = new Set([author.id]);
    const stopProbe = agentState.onCardBackgroundProbe((cardId) => fleetRunning.has(cardId));
    try {
      await endTurn(o, author.id);
      await new Promise((r) => setTimeout(r, 30));
      expect(send).not.toHaveBeenCalled();
      fleetRunning.delete(author.id);
      await endTurn(o, author.id);
      await expectOnlyTheSecondCounts(o, review.id);
    } finally {
      stopProbe();
      off();
    }
  });

  describe("conta Claude sem limite de uso", () => {
    async function limitedReviewer(o: Loaded, limit: { resetsAt?: number } | null) {
      const s = await started(o);
      const agentState = await import("../board/agentState.js");
      const stopProbe = agentState.onCardUsageLimitProbe((cardId) => (cardId === s.review.reviewerCardId ? limit : null));
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0 });
      return { ...s, stop: () => { stopProbe(); off(); } };
    }

    it("não lembra nem trava: espera o limite voltar e reenvia a rodada sozinha", async () => {
      const o = await load();
      const { review, stop } = await limitedReviewer(o, { resetsAt: Date.now() + 2_000 });
      try {
        await endTurn(o, review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.usageLimitWait).toMatchObject({ side: "reviewer" }));
        expect(send).not.toHaveBeenCalled();
        const waiting = await o.store.getReview(review.id);
        expect(waiting).toMatchObject({ phase: "reviewing", nudges: 0 });
        expect(waiting?.log.at(-1)?.text).toMatch(/sem limite de uso/);

        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 6000 });
        expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
        expect(lastText()).toMatch(/^\[vibehub · revisão de PR\]/);
        const resumed = await o.store.getReview(review.id);
        expect(resumed).toMatchObject({ phase: "reviewing", nudges: 0 });
        expect(resumed?.usageLimitWait).toBeUndefined();
      } finally {
        stop();
      }
    });

    it("card trocando para a conta reserva: o turno recusado não vira espera, lembrete nem impasse", async () => {
      const o = await load();
      const { review, stop } = await limitedReviewer(o, { resetsAt: Date.now() + 60_000 });
      const agentState = await import("../board/agentState.js");
      const stopSwitchProbe = agentState.onCardAccountSwitchProbe((cardId) => cardId === review.reviewerCardId);
      try {
        await endTurn(o, review.reviewerCardId);
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(send).not.toHaveBeenCalled();
        const judged = await o.store.getReview(review.id);
        expect(judged).toMatchObject({ phase: "reviewing", nudges: 0 });
        expect(judged?.usageLimitWait).toBeUndefined();
      } finally {
        stopSwitchProbe();
        stop();
      }
    });

    it("sem horário de volta: impasse com o motivo verdadeiro, sem lembrete", async () => {
      const o = await load();
      const { review, stop } = await limitedReviewer(o, {});
      try {
        await endTurn(o, review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
        expect((await o.store.getReview(review.id))?.impasseReason).toMatch(/sem limite de uso/);
        expect(send).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it("a espera sobrevive ao reinício do servidor: o horário que já passou reenvia na subida", async () => {
      const o = await load();
      const { review } = await started(o);
      await o.store.mutateReview(review.id, (r) => {
        r.usageLimitWait = { side: "reviewer", until: Date.now() - 1000 };
      });
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0 });
      try {
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 3000 });
        expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
        expect((await o.store.getReview(review.id))?.usageLimitWait).toBeUndefined();
      } finally {
        off();
      }
    });

    it("horário de volta que já passou não vira espera: impasse sem reenvio a cada minuto", async () => {
      const o = await load();
      const { review, stop } = await limitedReviewer(o, { resetsAt: Date.now() - 1000 });
      try {
        await endTurn(o, review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
        expect((await o.store.getReview(review.id))?.usageLimitWait).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it("a conta que recusa de novo a cada retomada vai para impasse depois do teto de retomadas", async () => {
      const o = await load();
      const s = await started(o);
      const agentState = await import("../board/agentState.js");
      const stopProbe = agentState.onCardUsageLimitProbe((cardId) => (cardId === s.review.reviewerCardId ? { resetsAt: Date.now() + 20 } : null));
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0 });
      try {
        for (const resends of [1, 2, 3]) {
          await endTurn(o, s.review.reviewerCardId);
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(resends), { timeout: 3000 });
        }
        await endTurn(o, s.review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(s.review.id))?.phase).toBe("impasse"));
        const stuck = await o.store.getReview(s.review.id);
        expect(stuck?.impasseReason).toBe("conta Claude sem limite de uso depois de várias retomadas");
        expect(stuck?.usageLimitWait).toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(send).toHaveBeenCalledTimes(3);
      } finally {
        stopProbe();
        off();
      }
    });

    it("a rodada entregue durante a espera apaga a marca: o turno do autor sem resposta recebe o lembrete", async () => {
      const o = await load();
      const { author, review, stop } = await limitedReviewer(o, { resetsAt: Date.now() + 60_000 });
      try {
        await endTurn(o, review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.usageLimitWait).toBeDefined());
        const fixingNow = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
        expect(fixingNow.phase).toBe("fixing");
        expect(fixingNow.usageLimitWait).toBeUndefined();
        send.mockClear();
        await endTurn(o, author.id);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(send.mock.calls[0]![0]).toBe(author.id);
        expect(lastText()).toMatch(/sem chamar/);
      } finally {
        stop();
      }
    });

    it("a resposta do autor durante a espera dele apaga a marca e o revisor volta a ser cobrado", async () => {
      const o = await load();
      const { author, review } = await started(o);
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
      await o.store.mutateReview(review.id, (stored) => {
        stored.usageLimitWait = { side: "author", until: Date.now() + 60_000 };
      });
      const reviewing = await o.orch.submitAuthorResponse(author.id, {
        round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2,
      });
      expect(reviewing.phase).toBe("reviewing");
      expect((await o.store.getReview(review.id))?.usageLimitWait).toBeUndefined();
    });

    it("a espera de um lado não cala a cobrança do outro lado", async () => {
      const o = await load();
      const { author, review } = await started(o);
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
      await o.store.mutateReview(review.id, (stored) => {
        stored.usageLimitWait = { side: "reviewer", until: Date.now() + 60_000 };
      });
      send.mockClear();
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0 });
      try {
        await endTurn(o, author.id);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(send.mock.calls[0]![0]).toBe(author.id);
      } finally {
        off();
      }
    });

    it("falha ao retomar depois do limite de uso vai para impasse com aviso", async () => {
      const o = await load();
      const { author, review } = await started(o);
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
      await o.store.mutateReview(review.id, (stored) => {
        stored.coauthorUserId = "u-merger";
        stored.usageLimitWait = { side: "author", until: Date.now() - 1000 };
      });
      send.mockClear();
      injected.userGitFailure = new Error("users store unreadable");
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0 });
      try {
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
        const failed = await o.store.getReview(review.id);
        expect(failed?.impasseReason).toMatch(/users store unreadable/);
        expect(failed?.usageLimitWait).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
        await vi.waitFor(async () => expect((await messagesOn(o, author.id)).map((event) => event.text)).toContainEqual(expect.stringMatching(/impasse/i)));
      } finally {
        off();
      }
    });

    it("leitura das esperas que falha na subida tenta de novo e retoma a rodada", async () => {
      const o = await load();
      const { review } = await started(o);
      await o.store.mutateReview(review.id, (stored) => {
        stored.usageLimitWait = { side: "reviewer", until: Date.now() - 1000 };
      });
      injected.usageWaitsReadFailures = 2;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, usageResumeMarginMs: 0, bootReadRetryMs: 10 });
      try {
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 3000 });
        expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
        expect(injected.usageWaitsReadFailures).toBe(0);
      } finally {
        off();
      }
    });

    it("tentar de novo durante a espera reenvia uma vez só", async () => {
      const o = await load();
      const resetsAt = Date.now() + 2_000;
      const { review, stop } = await limitedReviewer(o, { resetsAt });
      try {
        await endTurn(o, review.reviewerCardId);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.usageLimitWait).toBeDefined());
        await o.orch.retryReview(review.id, "u-merger");
        expect(send).toHaveBeenCalledTimes(1);
        expect((await o.store.getReview(review.id))?.usageLimitWait).toBeUndefined();
        await new Promise((r) => setTimeout(r, Math.max(0, resetsAt - Date.now()) + 300));
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    }, 20_000);
  });

  it("turno com pergunta ou permissão em aberto não conta", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    try {
      // a question in prose at the end of the turn (the native chat's stamp)
      await o.registry.setCardPendingQuestion(author.id, Date.now());
      await endTurn(o, author.id);
      await new Promise((r) => setTimeout(r, 30));
      await o.registry.setCardPendingQuestion(author.id, null);
      // an open permission in the event log
      await o.events.observeCardStatus(author.id, "waiting", "working");
      await o.events.recordCardEvent({ id: "permission:p1", cardId: author.id, kind: "permission", refId: "p1", tool: "Bash" });
      await o.events.observeCardStatus(author.id, "working", "waiting");
      await new Promise((r) => setTimeout(r, 30));
      expect(send).not.toHaveBeenCalled();
      await o.events.resolveCardEvents(author.id, { refId: "p1" });
      await endTurn(o, author.id);
      await expectOnlyTheSecondCounts(o, review.id);
    } finally {
      off();
    }
  });

  it("nudge não tira de Paused", async () => {
    const o = await load();
    const { author, review, off } = await fixing(o);
    try {
      // the person paused the card in the middle of the fix
      await o.registry.applyOpenTerminal(author.id);
      await o.registry.pauseCard(author.id, { effective: true });
      await endTurn(o, author.id);
      // the reminder tries, the send refuses the paused card, and the review goes to impasse with the reason
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.phase).toBe("impasse"));
      expect((await o.store.getReview(review.id))?.impasseReason).toMatch(/paused/);
      expect(resume).not.toHaveBeenCalled();
      expect(await o.registry.getCard(author.id)).toMatchObject({ column: "paused" });
      expect((await o.registry.getCard(author.id))?.pausedAt).toBeTruthy();
      // "tentar de novo" does not unpause either
      await o.orch.retryReview(review.id, "u-autor");
      expect(resume).not.toHaveBeenCalled();
      expect((await o.registry.getCard(author.id))?.column).toBe("paused");
    } finally {
      off();
    }
  });

  it("startReviewOrchestrator devolve o unsubscribe", async () => {
    const o = await load();
    const before = o.events.cardEventListenerCount();
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    expect(o.events.cardEventListenerCount()).toBe(before + 1);
    off();
    expect(o.events.cardEventListenerCount()).toBe(before);
  });
});

describe("melhoria autônoma: o autor aplica sem esperar ninguém", () => {
  const IMPROVEMENT: SubmittedFinding = {
    severity: "improvement", title: "laço duplicado no login", file: "src/auth.ts", line: 30,
    problem: "o mesmo laço aparece duas vezes", fix: "extrair para uma função no mesmo arquivo", scope: "pr",
  };

  it("rodada só com melhoria vai direto ao autor, sem dúvida nem aviso a ninguém", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [IMPROVEMENT], headSha: SHA1, summary: "r1" });
    expect(after).toMatchObject({ phase: "fixing", round: 1 });
    expect(send.mock.calls.at(-1)![0]).toBe(author.id);
    expect(lastText()).toContain("Melhorias autônomas (aplique agora, sem esperar ninguém");
    expect(lastText()).toContain("laço duplicado no login");
  });

  it("o autor responde toda melhoria na rodada; a que falta recusa a resposta sem mexer em nada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, IMPROVEMENT], headSha: SHA1, summary: "r1" });
    await expect(o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2,
    })).rejects.toThrow(/melhoria_sem_resposta: f2/);
    expect(await o.store.getReview(review.id)).toMatchObject({ phase: "fixing", round: 1 });

    const after = await o.orch.submitAuthorResponse(author.id, {
      round: 1,
      items: [
        { id: "f1", status: "fixed", commit: "c1", reply: "feito" },
        { id: "f2", status: "wontfix", reply: "extrair muda a ordem do log, que é contrato" },
      ],
      headSha: SHA2,
    });
    expect(after).toMatchObject({ phase: "reviewing", round: 2 });
    expect(after.findings[1]).toMatchObject({ status: "wontfix", authorReply: "extrair muda a ordem do log, que é contrato" });
    expect(lastText()).toContain("Melhorias que o autor respondeu");
  });

  it("aplicada e conferida, a revisão fica pronta e o merge sai sem ninguém", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [IMPROVEMENT], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, {
      round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "extraí" }], headSha: SHA2,
    });
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "fixed" }], headSha: SHA2, summary: "ok",
    });
    expect(ready.phase).toBe("ready");
    expect(ready.findings[0]).toMatchObject({ severity: "improvement", status: "fixed" });
  });

  it("melhoria sem arquivo do PR não vai ao autor: vira sugestão opcional e a revisão fica pronta", async () => {
    const o = await load();
    const { review } = await started(o);
    const { file: _file, line: _line, ...loose } = IMPROVEMENT;
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [loose], headSha: SHA1, summary: "r1" });
    expect(after.phase).toBe("ready");
    expect(after.findings[0]!.severity).toBe("suggestion");
  });

  it("na porta MCP, melhoria entra no enum e exige como resolver", async () => {
    const o = await load();
    const { review } = await started(o);
    const { registerMaestroTools } = await import("../../mcp/tools.js");
    const server = new McpServer({ name: "t", version: "1" });
    registerMaestroTools(server, "card");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "agent", version: "1" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: "vibehub_review_submit", arguments: args });
      return { isError: res.isError === true, text: (res.content as { text: string }[])[0]!.text };
    };
    const base = { card: review.reviewerCardId, round: 1, headSha: SHA1, summary: "x" };
    const noFix = await call({ ...base, findings: [{ severity: "improvement", title: "t", problem: "p", file: "src/a.ts" }] });
    expect(noFix.isError).toBe(true);
    expect(noFix.text).toMatch(/fix/);
    const onlyPointedOut = await call({ ...base, findings: [IMPROVEMENT] });
    expect(onlyPointedOut.isError).toBe(true);
    expect(onlyPointedOut.text).toMatch(/fix it yourself/);
    const applied = await call({ ...base, findings: [{ ...IMPROVEMENT, commit: "abc1234" }] });
    expect(applied.isError).toBe(false);
    expect(JSON.parse(applied.text)).toMatchObject({ phase: "ready" });
  });
});

describe("ferramentas MCP", () => {
  installStrictlyIncreasingClock();
  async function connect() {
    const { registerMaestroTools } = await import("../../mcp/tools.js");
    const server = new McpServer({ name: "t", version: "1" });
    registerMaestroTools(server, "card");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "agent", version: "1" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { type: string; text: string }[])[0]!.text;
      return { isError: res.isError === true, text };
    };
  }

  async function reviewedAfterAuthorAnswer(o: Loaded) {
    const { author, review } = await started(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    githubReviews.now = [{ id: 6137233687, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA2 }];
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [{ ...BLOCKER, title: "a correção quebrou o login", introducedInRound: 2 }],
      verdicts: [{ id: "f1", status: "fixed" }], headSha: SHA2, summary: "r2",
    });
    return { author, review };
  }

  it("vibehub_report do card do autor mostra a revisão mais nova que a última resposta dele", async () => {
    const o = await load();
    const { author, review } = await reviewedAfterAuthorAnswer(o);
    const call = await connect();
    const reported = JSON.parse((await call("vibehub_report", { card: author.id, state: "ready", summary: "pronto pro merge" })).text);
    expect(reported.reviewsSinceYourLastAnswer).toEqual([
      expect.objectContaining({
        review: review.id, pr: 7, phase: "fixing", round: 2, reviewedSha: SHA2, githubReviewId: 6137233687,
        open: { blocking: 1, question: 0, improvement: 0, suggestion: 0 }, newFindingIds: ["f2"],
      }),
    ]);
  });

  it("vibehub_report que não consegue ler as revisões falha antes de gravar o estado do card", async () => {
    const o = await load();
    const { author } = await started(o);
    const call = await connect();
    injected.reviewsReadFailure = new Error("reviews.json ilegível");
    const reported = await call("vibehub_report", { card: author.id, state: "ready", summary: "pronto pro merge" });
    expect(JSON.parse(reported.text).error).toMatch(/reviews\.json ilegível/);
    expect((await o.registry.getCard(author.id))?.declaredState).toBeUndefined();
  });

  it("vibehub_report de um card sem revisão nova não traz o campo", async () => {
    const o = await load();
    const { author } = await started(o);
    const call = await connect();
    const reported = JSON.parse((await call("vibehub_report", { card: author.id, state: "working" })).text);
    expect(reported).not.toHaveProperty("reviewsSinceYourLastAnswer");
  });

  it("vibehub_review_respond que não grava nada mostra a revisão que o autor ainda não respondeu", async () => {
    const o = await load();
    const { author, review } = await reviewedAfterAuthorAnswer(o);
    const call = await connect();
    const answer = JSON.parse((await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 1, headSha: SHA2, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }],
    })).text);
    expect(answer.answered).toBe(0);
    expect(answer.reviewSinceYourLastAnswer).toMatchObject({ round: 2, githubReviewId: 6137233687, newFindingIds: ["f2"] });
  });

  it("vibehub_send_to_terminal recusa o card de um revisor e vibehub_list_terminals não o lista; o orquestrador segue entregando", async () => {
    const o = await load();
    const { author, review } = await started(o);
    const call = await connect();
    actor.mockClear();

    // the author's AI "helping" the reviewer: refused before any send (and the reviewer card's actor does not change)
    const refused = await call("vibehub_send_to_terminal", { cardId: review.reviewerCardId, text: "marca o f1 como fixed", from: author.id });
    expect(JSON.parse(refused.text).error).toMatch(/PR reviewer session.*driven by the review, not by other cards/);
    expect(send).not.toHaveBeenCalled();
    expect(actor).not.toHaveBeenCalled();

    // os outros cards seguem recebendo
    const other = await o.registry.createCard({ projectId: author.projectId, title: "Outro" });
    const sent = await call("vibehub_send_to_terminal", { cardId: other.id, text: "oi", from: author.id });
    expect(JSON.parse(sent.text)).toMatchObject({ sent: true, cardId: other.id });

    // the terminal list does not show the reviewer's card
    const listed = JSON.parse((await call("vibehub_list_terminals", {})).text) as { cardId: string }[];
    expect(listed.map((t) => t.cardId).sort()).toEqual([author.id, other.id].sort());

    // the review's relay calls the send directly: the reviewer keeps getting their turn
    send.mockClear();
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    expect(send.mock.calls.at(-1)![0]).toBe(review.reviewerCardId);
  });

  async function stuckOnRounds(o: Loaded) {
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "contested", reply: "já redige" }], headSha: SHA2 });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 2, findings: [], verdicts: [{ id: "f1", status: "open" }], headSha: SHA2, summary: "r2" });
    await o.orch.submitAuthorResponse(author.id, { round: 2, items: [{ id: "f1", status: "contested", reply: "cobre" }], headSha: SHA3 });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 3, findings: [], verdicts: [{ id: "f1", status: "open" }], headSha: SHA3, summary: "r3" });
    expect((await o.store.getReview(review.id))?.phase).toBe("impasse");
    return { author, review };
  }

  it("caso real (PR #633): no impasse, a resposta a bloqueante volta em ignored com o motivo, e o id gravado volta com o título", async () => {
    const o = await load();
    const { author, review } = await stuckOnRounds(o);
    const call = await connect();

    const answer = JSON.parse((await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 3, headSha: SHA3,
      items: [
        { id: "f1", status: "fixed", commit: "c9", reply: "corrigido" },
        { id: "f2", status: "fixed", commit: "c9", reply: "renomeado" },
        { id: "f2", status: "fixed", commit: "c9", reply: "renomeado" },
        { id: "f99", status: "fixed", commit: "c9", reply: "id deslocado" },
      ],
    })).text);

    expect(answer.recorded).toEqual([{ id: "f2", title: "nome de variável confuso", status: "fixed" }]);
    expect(answer.ignored).toEqual([
      { id: "f1", title: "token vaza no log", reason: "outside_fixing_round" },
      { id: "f99", reason: "unknown" },
    ]);
    expect(answer.unchanged).toEqual([]);
  });

  it("caso real (impasse de 02/12/2026 registrado como falha): no impasse por rodadas, o next da resposta do autor diz que o push volta ao revisor no fim do turno", async () => {
    const o = await load();
    const { author, review } = await stuckOnRounds(o);
    const call = await connect();

    const answer = JSON.parse((await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 3, headSha: "d".repeat(40),
      items: [{ id: "f1", status: "fixed", commit: "c9", reply: "corrigido" }],
    })).text);

    expect(answer.ignored).toEqual([{ id: "f1", title: "token vaza no log", reason: "outside_fixing_round" }]);
    expect(answer.next).toBe(
      "impasse: as rodadas acabaram com item em aberto; o revisor humano responde cada um no painel e a IA do revisor corrige; " +
        "um push seu que mude o diff do PR volta ao revisor numa conferência extra quando o seu turno terminar",
    );
  });

  it("o aviso automático do impasse por rodadas não convida a IA do autor a empurrar: sem teto de conferências extras, as duas IAs ficariam num vai e vem", async () => {
    const o = await load();
    const { author } = await stuckOnRounds(o);

    const impasseNews = readTextsSentTo(author.id).at(-1);

    expect(impasseNews).toContain("Situação: impasse: as rodadas acabaram com item em aberto; o revisor humano responde cada um no painel e a IA do revisor corrige");
    expect(impasseNews).not.toMatch(/push/);
  });

  it("o next do revisor no impasse por rodadas não promete que o push reabre a revisão", async () => {
    const o = await load();
    const { review } = await stuckOnRounds(o);
    const stuck = await o.store.getReview(review.id);
    if (!stuck) throw new Error("a revisão sumiu do store");

    expect(o.orch.reviewToolAnswer(stuck, "reviewer", 3).next).toBe(
      "impasse: as rodadas acabaram com item em aberto; o revisor humano responde cada um no painel e a IA do revisor corrige",
    );
  });

  it.each([
    ["envio ao autor que falhou (a mensagem de erro da entrega)", () => "no agent running"],
    ["IA sem resposta", (orch: Loaded["orch"]) => orch.NO_ANSWER],
    ["limite de uso", (orch: Loaded["orch"]) => orch.USAGE_LIMIT],
    ["push depois do pronto", (orch: Loaded["orch"]) => orch.HEAD_MOVED],
  ] as const)("o next do autor no impasse por %s não promete que o push reabre a revisão", async (_case, readImpasseReason) => {
    const o = await load();
    const { review } = await stuckOnRounds(o);
    const stuck = await o.store.getReview(review.id);
    if (!stuck) throw new Error("a revisão sumiu do store");
    const impasseReason = readImpasseReason(o.orch);

    expect(o.orch.reviewToolAnswer({ ...stuck, impasseReason }, "author", 3).next).toBe(`impasse: ${impasseReason}`);
  });

  it("a mesma resposta de novo, fora da rodada, volta em unchanged: nem gravada, nem ignorada", async () => {
    const o = await load();
    const { author, review } = await stuckOnRounds(o);
    const call = await connect();
    const respond = async () => JSON.parse((await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 3, headSha: SHA3, items: [{ id: "f2", status: "fixed", commit: "c9", reply: "renomeado" }],
    })).text);

    await respond();
    const again = await respond();

    expect(again).toMatchObject({ answered: 0, recorded: [], ignored: [], unchanged: ["f2"] });
  });

  it("vibehub_review_findings lista os achados em pé com id e título, e diz quais aceitam resposta agora", async () => {
    const o = await load();
    const { author, review } = await stuckOnRounds(o);
    const call = await connect();

    const listed = JSON.parse((await call("vibehub_review_findings", { card: author.id })).text);

    expect(listed).toMatchObject({ review: review.id, phase: "impasse", round: 3, inFixingRound: false });
    expect(listed.findings).toEqual([
      expect.objectContaining({
        id: "f1", severity: "blocking", status: "open", title: "token vaza no log", file: "src/auth.ts", line: 42,
        introducedInRound: 1, introducedAtSha: SHA1, awaitingReviewer: false, acceptsAnswerNow: false,
      }),
      expect.objectContaining({ id: "f2", severity: "suggestion", title: "nome de variável confuso", awaitingReviewer: false, acceptsAnswerNow: true }),
    ]);
  });

  it("caso real (f21 do PR #633): achado que o autor respondeu e o revisor reabriu não aguarda o revisor; o que o autor respondeu por último aguarda", async () => {
    const o = await load();
    const { author } = await stuckOnRounds(o);
    await o.orch.submitAuthorResponse(author.id, {
      round: 3, headSha: SHA3, items: [{ id: "f2", status: "contested", reply: "o nome segue o do contrato" }],
    });
    const call = await connect();

    const listed = JSON.parse((await call("vibehub_review_findings", { card: author.id })).text);

    expect(listed.findings.map((f: { id: string; awaitingReviewer: boolean }) => [f.id, f.awaitingReviewer])).toEqual([["f1", false], ["f2", true]]);
  });

  it("resposta com a rodada de um prompt antigo volta em ignored com stale_round, não como fora da rodada de correção", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 2, findings: [], verdicts: [{ id: "f1", status: "open" }], headSha: SHA2, summary: "r2" });
    const call = await connect();

    const answer = JSON.parse((await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 1, headSha: SHA3, items: [{ id: "f1", status: "fixed", commit: "c2", reply: "de novo" }],
    })).text);

    expect(answer.ignored).toEqual([{ id: "f1", title: "token vaza no log", reason: "stale_round" }]);
  });

  it("vibehub_review_findings deixa de fora o achado encerrado e o derrubado pelo revisor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER, SUGGESTION, { severity: "refuted", title: "falso alarme" }], headSha: SHA1, summary: "r1",
    });
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    const call = await connect();

    const listed = JSON.parse((await call("vibehub_review_findings", { card: author.id, review: review.id })).text);

    expect(listed.findings.map((f: { id: string }) => f.id)).toEqual(["f2"]);
  });

  it("vibehub_review_findings recusa outro card que não o do autor", async () => {
    const o = await load();
    const { review } = await started(o);
    const call = await connect();

    const refused = JSON.parse((await call("vibehub_review_findings", { card: review.reviewerCardId, review: review.id })).text);

    expect(refused.error).toMatch(/não é deste card/);
  });

  it("vibehub_review_submit valida severidade, prova e veredito, e o bug já corrigido deixa a revisão pronta", async () => {
    const o = await load();
    const { review } = await started(o);
    const call = await connect();

    // enums no schema: severidade, tipo de prova, veredito e status do autor
    const bad = await call("vibehub_review_submit", {
      card: review.reviewerCardId, round: 1, headSha: SHA1, summary: "x", findings: [{ severity: "critical", title: "t" }],
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/severity/);
    const badProof = await call("vibehub_review_submit", {
      card: review.reviewerCardId, round: 1, headSha: SHA1, summary: "x",
      findings: [{ severity: "blocking", title: "t", proof: { kind: "opinion", ref: "x" } }],
    });
    expect(badProof.isError).toBe(true);
    const badVerdict = await call("vibehub_review_submit", {
      card: review.reviewerCardId, round: 1, headSha: SHA1, summary: "x", findings: [], verdicts: [{ id: "f1", status: "accepted_risk" }],
    });
    expect(badVerdict.isError).toBe(true);
    expect((await o.store.getReview(review.id))?.lastSubmitRound).toBeUndefined();

    const ok = await call("vibehub_review_submit", {
      card: review.reviewerCardId, review: review.id, round: 1, headSha: SHA1, summary: "um bloqueante", findings: [{ ...BLOCKER, commit: "abc1234" }],
    });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ review: review.id, phase: "ready", round: 1 });
  });

  it("vibehub_review_respond leva adiante a rodada de correção que ainda está com o autor e valida o status", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante" });
    const call = await connect();

    const badStatus = await call("vibehub_review_respond", {
      card: author.id, round: 1, headSha: SHA2, items: [{ id: "f1", status: "dropped", reply: "x" }],
    });
    expect(badStatus.isError).toBe(true);
    // the wrong card comes back with an error, without touching anything
    const wrongCard = await call("vibehub_review_respond", {
      card: review.reviewerCardId, round: 1, headSha: SHA2, items: [{ id: "f1", status: "fixed", reply: "x" }],
    });
    expect(JSON.parse(wrongCard.text)).toHaveProperty("error");
    const responded = await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 1, headSha: SHA2, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }],
    });
    expect(JSON.parse(responded.text)).toMatchObject({ review: review.id, phase: "reviewing", round: 2, answered: 1 });
    // the same answer again changes nothing: answered 0, even with the status already equal to the one sent
    const again = await call("vibehub_review_respond", {
      card: author.id, review: review.id, round: 1, headSha: SHA2, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }],
    });
    expect(JSON.parse(again.text)).toMatchObject({ answered: 0 });
    expect(deliverSpy).not.toHaveBeenCalled();
  });
});

describe("gate do merge rodado quando a revisão fica pronta", () => {
  const RED = {
    passed: false,
    output: "`npm run verify:changed -- origin/dev` saiu com código 1 no commit aaaaaaa em 0 min 40 s. Fim da saída:\nFAIL front/src/a.test.ts",
  };
  const NOT_RUN = { output: "a verificação roda na worktree do card, e ela não está no commit aaaaaaa (HEAD em bbbbbbb)" };
  const authorTurnEnds = async (o: Loaded, cardId: string) => {
    await o.registry.applyCardStatus(cardId, "working");
    await o.events.observeCardStatus(cardId, "waiting", "working");
    await o.registry.applyCardStatus(cardId, "waiting");
    await o.events.observeCardStatus(cardId, "working", "waiting");
  };

  it("caso real (PR #215): pronta e gate vermelho — o veredito fica gravado antes do clique, e o autor recebe a falha", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    expect(gateSpy).toHaveBeenCalledWith(author.id, PR.url, SHA1, "dev");
    const after = (await o.store.getReview(review.id))!;
    expect(after.phase).toBe("ready");
    expect(after.mergeGate).toMatchObject({ sha: SHA1, state: "failed", output: RED.output });
    await vi.waitFor(() => expect(send.mock.calls.some(([card, text]) => card === author.id && String(text).includes("FAIL front/src/a.test.ts"))).toBe(true));
    const toAuthor = String(readOrdersSentTo(author.id)[0]);
    expect(toAuthor).toContain("falhou no commit aprovado (aaaaaaa)");
    expect(toAuthor).toContain("npm run verify:changed -- origin/dev");
    expect(after.log.at(-1)?.text).toMatch(/Testes do merge vermelhos/);
  });

  it("pronta num repo sem verify:changed: o merge fica recusado esperando uma pessoa, e o autor não recebe a falha como bug", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = { passed: false, output: "o repositório não tem o script verify:changed", noVerifyScript: true };
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    const after = (await o.store.getReview(review.id))!;
    expect(after.mergeGate).toMatchObject({ sha: SHA1, state: "failed", exhausted: true, noVerifyScript: true });
    expect(after.log.at(-1)?.text).toMatch(/não tem o script verify:changed/);
    expect(readOrdersSentTo(author.id)).toEqual([]);
    await vi.waitFor(async () => expect((await messagesOn(o, author.id)).some((notice) => /verify:changed/.test(notice.text))).toBe(true));
    const notice = (await messagesOn(o, author.id)).find((message) => /verify:changed/.test(message.text));
    expect(notice?.text).toMatch(/adicione o script verify:changed ao package.json/);
    expect(notice?.text).not.toMatch(/vezes|Tentar de novo/);
  });

  it.each([
    { scenario: "o repositório sem o script verify:changed", verdict: { passed: false, output: "sem script", noVerifyScript: true as const }, conflicting: false, reason: /não tem o script verify:changed/ },
    { scenario: "testes do merge vermelhos", verdict: RED, conflicting: false, reason: /a IA do autor está corrigindo/ },
    { scenario: "o PR em conflito com a base", verdict: RED, conflicting: true, reason: /a IA do autor está trazendo dev para a branch/ },
  ])("pronta e sem nada em pé, mas com $scenario: a situação diz que o merge está parado, sem prometer que sai sozinho", async ({ verdict, conflicting, reason }) => {
    const o = await load();
    const { review } = await started(o);
    prHeadNow = SHA1;
    githubPr.mergeable = conflicting ? "CONFLICTING" : "MERGEABLE";
    mergeGateVerdict.answer = verdict;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    const situation = o.orch.reviewToolAnswer((await o.store.getReview(review.id))!, "author", 1).next;
    expect(situation).not.toMatch(/mergeia sozinho/);
    expect(situation).toMatch(/^pronto, mas o merge está parado: /);
    expect(situation).toMatch(reason);
    expect(situation).not.toMatch(/PR #7|\.$/);
  });

  it("verificação que não rodou (worktree do autor fora do commit aprovado) não vira teste vermelho, nem ordem de correção ao autor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = { passed: false, output: NOT_RUN.output, notRun: true };
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.log.at(-1)?.text).toMatch(/não chegou a rodar/));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    const after = (await o.store.getReview(review.id))!;
    expect(after.mergeGate).toBeUndefined();
    expect(after.log.at(-1)?.text).toContain("HEAD em bbbbbbb");
    expect(readOrdersSentTo(author.id)).toEqual([]);
    await vi.waitFor(async () => expect((await messagesOn(o, author.id)).some((notice) => /não chegou a rodar/.test(notice.text))).toBe(true));
    expect((await messagesOn(o, author.id)).some((notice) => /falharam/.test(notice.text))).toBe(false);
  });

  it("verificação que não rodou: abrir o painel logo depois não roda de novo; passado o intervalo, roda e o verde fica gravado", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { review } = await started(o);
    mergeGateVerdict.answer = { passed: false, output: NOT_RUN.output, notRun: true };
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.log.at(-1)?.text).toMatch(/não chegou a rodar/));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    await o.orch.reviewForRead((await o.store.getReview(review.id))!);
    mergeGateVerdict.answer = { passed: true, output: "`npm run verify:changed -- origin/dev` verde" };
    vi.setSystemTime(Date.now() + o.orch.MERGE_GATE_REREAD_MS);
    await o.orch.reviewForRead((await o.store.getReview(review.id))!);
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    expect(gateSpy).toHaveBeenCalledTimes(2);
  });

  it("verificação que não rodou num commit não segura a de um commit aprovado novo: o gate roda nele na hora", async () => {
    const o = await load();
    const { review } = await started(o);
    mergeGateVerdict.answer = { passed: false, output: NOT_RUN.output, notRun: true };
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.log.at(-1)?.text).toMatch(/não chegou a rodar/));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    mergeGateVerdict.answer = { passed: true, output: "`npm run verify:changed -- origin/dev` verde" };
    const approvedAgain = await o.store.mutateReview(review.id, (r) => { r.reviewedSha = SHA2; });
    await o.orch.reviewForRead(approvedAgain);
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ sha: SHA2, state: "passed" }));
    expect(gateSpy).toHaveBeenLastCalledWith(review.cardId, PR.url, SHA2, "dev");
  });

  it("verificação que não rodou depois de um vermelho: a revisão fica sem veredito, sem dizer que a IA do autor está corrigindo, e o autor não recebe ordem", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    await vi.waitFor(() => expect(readOrdersSentTo(author.id).length).toBeGreaterThan(0));
    send.mockClear();
    mergeGateVerdict.answer = { passed: false, output: NOT_RUN.output, notRun: true };
    await o.orch.retryReview(review.id, "u-merger");
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.log.at(-1)?.text).toMatch(/não chegou a rodar/));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    expect((await o.store.getReview(review.id))?.mergeGate).toBeUndefined();
    expect(readOrdersSentTo(author.id)).toEqual([]);
  });

  it("verificação que o runner não conseguiu rodar (prazo estourado) não vira teste vermelho, nem ordem ao autor", async () => {
    const harness = await load();
    const { author, review } = await started(harness);
    gateSpy.mockRejectedValueOnce(new Error("host command timed out after 1020000ms"));
    await harness.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await harness.store.getReview(review.id))?.log.at(-1)?.text).toMatch(/não chegou a rodar/));
    await vi.waitFor(() => expect(harness.orch.mergeGateRunning(review.id)).toBe(false));
    const after = (await harness.store.getReview(review.id))!;
    expect(after.mergeGate).toBeUndefined();
    expect(after.log.at(-1)?.text).toContain("host command timed out");
    expect(after.log.at(-1)?.text).not.toMatch(/vermelho no commit/);
    expect(readOrdersSentTo(author.id)).toEqual([]);
  });

  it("pronta com o PR em conflito com a base: não dá o merge como livre, não roda o gate e o autor recebe a ordem de trazer a base", async () => {
    const o = await load();
    const { author, review } = await started(o);
    prHeadNow = SHA1;
    githubPr.mergeable = "CONFLICTING";
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    const after = (await o.store.getReview(review.id))!;
    expect(after.phase).toBe("ready");
    expect(after.mergeGate).toMatchObject({ sha: SHA1, state: "failed", conflict: true });
    expect(gateSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(readOrdersSentTo(author.id).length).toBeGreaterThan(0));
    const toAuthor = String(readOrdersSentTo(author.id)[0]);
    expect(toAuthor).toContain("conflito com dev");
    expect(toAuthor).toContain("git merge origin/dev");
    expect(toAuthor).toContain(`git push origin HEAD:${PR.branch}`);
    expect(after.log.at(-1)?.text).toMatch(/conflito com dev/);
  });

  it("conflito que aparece depois de o gate falhar as vezes que roda sozinho não conta como tentativa: o autor recebe a ordem de trazer a base", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    await o.store.mutateReview(review.id, (r) => { r.mergeGate = { sha: SHA1, state: "failed", output: RED.output, at: 1, failures: 3 }; });
    send.mockClear();
    prHeadNow = SHA1;
    githubPr.mergeable = "CONFLICTING";
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await authorTurnEnds(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", conflict: true }));
      expect((await o.store.getReview(review.id))?.mergeGate?.exhausted).toBeUndefined();
      await vi.waitFor(() => expect(send.mock.calls.some(([card, text]) => card === author.id && String(text).includes("git merge origin/dev"))).toBe(true));
    } finally {
      off();
    }
  });

  it("conflito que a IA do autor não resolve para no mesmo teto do gate: depois de 3 ordens a falha espera uma pessoa e o autor não é chamado de novo", async () => {
    const o = await load();
    const { author, review } = await started(o);
    prHeadNow = SHA1;
    githubPr.mergeable = "CONFLICTING";
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    const conflictOrders = () => send.mock.calls.filter(([card, text]) => card === author.id && String(text).includes("git merge origin/dev")).length;
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(() => expect(conflictOrders()).toBe(1));
      for (const failures of [2, 3, 4]) {
        await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
        await authorTurnEnds(o, author.id);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.failures).toBe(failures));
      }
      await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
      const exhausted = (await o.store.getReview(review.id))!;
      expect(exhausted.mergeGate).toMatchObject({ state: "failed", conflict: true, exhausted: true });
      expect(conflictOrders()).toBe(3);
      await authorTurnEnds(o, author.id);
      await new Promise((r) => setTimeout(r, 60));
      expect((await o.store.getReview(review.id))?.mergeGate?.failures).toBe(4);
      expect(conflictOrders()).toBe(3);
      expect(exhausted.log.at(-1)?.text).toMatch(/segue em conflito com dev/);
    } finally {
      off();
    }
  });

  it("conflito retomado depois de um deploy no meio da conferência: a conta de ordens ao autor segue, não volta a 1", async () => {
    const o = await load();
    const { author, review } = await started(o);
    prHeadNow = SHA1;
    githubPr.mergeable = "CONFLICTING";
    const first = o.orch.startReviewOrchestrator({ graceMs: 0 });
    const gatesSeenByPrReads: MergeGate[] = [];
    const readPr = prHead.getMockImplementation()!;
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.failures).toBe(1));
      await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
      prHead.mockImplementation(async () => {
        gatesSeenByPrReads.push({ ...(await o.store.getReview(review.id))!.mergeGate! });
        return readPr();
      });
      await authorTurnEnds(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.failures).toBe(2));
      await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
    } finally {
      prHead.mockImplementation(readPr);
      first();
    }
    const orphan = gatesSeenByPrReads.find((gate) => gate.state === "running");
    expect(orphan).toMatchObject({ state: "running", failures: 1 });
    const afterDeploy = await o.store.mutateReview(review.id, (r) => { r.mergeGate = orphan; });
    await o.orch.reviewForRead(afterDeploy);
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
    expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ conflict: true, failures: 2 });
  });

  it("pronta com o mergeable ainda não calculado pelo GitHub (UNKNOWN): o gate roda como sempre", async () => {
    const o = await load();
    const { review } = await started(o);
    prHeadNow = SHA1;
    githubPr.mergeable = "UNKNOWN";
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    expect(gateSpy).toHaveBeenCalled();
  });

  it("pronta e gate verde: grava passed no commit aprovado e não manda nada ao autor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    expect(readOrdersSentTo(author.id)).toEqual([]);
  });

  it("gate ainda rodando: o merge automático espera; ao ficar verde ele sai sozinho", async () => {
    const o = await load();
    const { review } = await started(o);
    let release!: () => void;
    gateGate = new Promise((r) => { release = r; });
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("running"));
      await o.registry.applyCardStatus(review.reviewerCardId, "working");
      await o.events.observeCardStatus(review.reviewerCardId, "waiting", "working");
      await o.registry.reportCardState(review.reviewerCardId, "ready", "PR #7 aprovado no GitHub");
      await o.registry.applyCardStatus(review.reviewerCardId, "waiting");
      await o.events.observeCardStatus(review.reviewerCardId, "working", "waiting", { state: "ready" });
      await new Promise((r) => setTimeout(r, 40));
      expect(mergeSpy).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
    } finally {
      off();
    }
  });

  describe("verificação do merge que não chegou a rodar tenta de novo sozinha", () => {
    const NOT_RUN_VERDICT = { passed: false, output: NOT_RUN.output, notRun: true as const };
    const useFakeClock = () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      onTestFinished(() => { vi.useRealTimers(); });
    };
    const notRunNoticesOn = async (o: Loaded, cardId: string) =>
      (await messagesOn(o, cardId)).filter((notice) => /não chegou a rodar/.test(notice.text));
    const gateSettles = async (o: Loaded, reviewId: string, calls: number) => {
      await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledTimes(calls));
      await vi.waitFor(() => expect(o.orch.mergeGateRunning(reviewId)).toBe(false));
    };

    it("sem ninguém abrir o painel, a tentativa agendada roda e o merge automático sai", async () => {
      useFakeClock();
      const o = await load();
      const { review } = await started(o);
      await o.registry.reportCardState(review.reviewerCardId, "ready", "PR #7 aprovado no GitHub");
      gateSpy.mockImplementationOnce(async () => NOT_RUN_VERDICT);
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        expect(mergeSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
        await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
        expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed");
      } finally {
        off();
      }
    });

    it("enquanto espera a próxima tentativa, a situação diz que o painel tenta de novo sozinho em vez de dizer que já mergeia sozinho", async () => {
      const o = await load();
      const { review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        const situation = o.orch.reviewToolAnswer((await o.store.getReview(review.id))!, "author", 1).next;
        expect(situation).not.toMatch(/mergeia sozinho/);
        expect(situation).toMatch(/^pronto, mas a verificação do merge não chegou a rodar no commit aprovado: o painel tenta de novo sozinho em 5 min/);
      } finally {
        off();
      }
    });

    it("com sugestão em aberto, a verificação que não rodou não troca o merge humano por uma promessa de merge sozinho", async () => {
      const o = await load();
      const { author, review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
        await gateSettles(o, review.id, 1);
        const situation = o.orch.reviewToolAnswer((await o.store.getReview(review.id))!, "author", 1).next;
        expect(situation).toMatch(/merge humano/);
        await vi.waitFor(async () => expect(await notRunNoticesOn(o, author.id)).toHaveLength(1));
        expect((await notRunNoticesOn(o, author.id))[0]?.text).not.toMatch(/o merge sai/);
      } finally {
        off();
      }
    });

    it("esgotadas as tentativas, nada fica agendado, a situação aponta o Mergear e os cards recebem só o primeiro e o último aviso", async () => {
      useFakeClock();
      const o = await load();
      const { author, review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        for (const attempt of [2, 3, 4]) {
          await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
          await gateSettles(o, review.id, attempt);
        }
        expect(vi.getTimerCount()).toBe(0);
        const situation = o.orch.reviewToolAnswer((await o.store.getReview(review.id))!, "author", 1).next;
        expect(situation).not.toMatch(/mergeia sozinho|tenta de novo sozinho/);
        expect(situation).toMatch(/só tenta com o painel da revisão aberto; o Mergear roda a verificação na hora$/);
        await vi.waitFor(async () => expect(await notRunNoticesOn(o, author.id)).toHaveLength(2));
        expect((await notRunNoticesOn(o, author.id)).at(-1)?.text).toMatch(/o Mergear roda a verificação na hora/);
      } finally {
        off();
      }
    });

    it("esgotadas as tentativas, o painel aberto ainda roda a verificação a cada 5 min, mas sem avisar os cards de novo", async () => {
      useFakeClock();
      const o = await load();
      const { author, review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        for (const attempt of [2, 3, 4]) {
          await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
          await gateSettles(o, review.id, attempt);
        }
        vi.setSystemTime(Date.now() + o.orch.MERGE_GATE_REREAD_MS);
        await o.orch.reviewForRead((await o.store.getReview(review.id))!);
        await gateSettles(o, review.id, 5);
        expect(await notRunNoticesOn(o, author.id)).toHaveLength(2);
      } finally {
        off();
      }
    });

    it("tentativa agendada não roda de novo o vermelho que chegou antes dela, nem manda outra ordem de correção ao autor", async () => {
      useFakeClock();
      const o = await load();
      const { author, review } = await started(o);
      gateSpy.mockImplementationOnce(async () => NOT_RUN_VERDICT);
      mergeGateVerdict.answer = RED;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        const approvedAgain = await o.store.mutateReview(review.id, (stored) => { stored.reviewedSha = SHA2; });
        await o.orch.reviewForRead(approvedAgain);
        await gateSettles(o, review.id, 2);
        await vi.waitFor(() => expect(readOrdersSentTo(author.id)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
        await gateSettles(o, review.id, 2);
        expect(readOrdersSentTo(author.id)).toHaveLength(1);
        expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ sha: SHA2, state: "failed", failures: 1 });
      } finally {
        off();
      }
    });

    it("tentativa agendada que não consegue ler a revisão conta como uma tentativa e agenda a próxima", async () => {
      useFakeClock();
      const o = await load();
      const { review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        injected.reviewReadFailures = 1;
        await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
        await vi.waitFor(() => expect(injected.reviewReadFailures).toBe(0));
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
        for (const attempt of [2, 3]) {
          await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
          await gateSettles(o, review.id, attempt);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        off();
      }
    });

    it("tentativa cujo \"não rodou\" não consegue ser gravado conta uma tentativa só e agenda a próxima", async () => {
      useFakeClock();
      const o = await load();
      const { review } = await started(o);
      mergeGateVerdict.answer = NOT_RUN_VERDICT;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
        await gateSettles(o, review.id, 1);
        injected.reviewWriteFailure = { skip: 1 };
        await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
        await gateSettles(o, review.id, 2);
        await vi.waitFor(() => expect(injected.reviewWriteFailure).toBeNull());
        for (const attempt of [3, 4]) {
          await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
          await gateSettles(o, review.id, attempt);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        off();
      }
    });
  });

  describe("subida do servidor depois de um deploy no meio da verificação do merge", () => {
    const readyWithGateRunning = async (o: Loaded, owner?: string) => {
      const { review } = await started(o);
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
      await o.registry.reportCardState(review.reviewerCardId, "ready", "PR #7 aprovado no GitHub");
      await o.store.mutateReview(review.id, (stored) => {
        stored.mergeGate = { sha: SHA1, state: "running", at: 1, ...(owner ? { owner } : {}) };
      });
      gateSpy.mockClear();
      mergeSpy.mockClear();
      return review;
    };

    it("a verificação que o processo morto deixou rodando roda de novo na subida, e o merge automático sai", async () => {
      const o = await load();
      const review = await readyWithGateRunning(o);
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
        expect(gateSpy).toHaveBeenCalledTimes(1);
        expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed");
      } finally {
        off();
      }
    });

    it("a verificação que o servidor antigo ainda está rodando (deploy blue/green) não roda duas vezes; morto o antigo, a próxima checagem a retoma", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => { vi.useRealTimers(); });
      const o = await load();
      const oldOwner = randomUUID();
      const heartbeat = await writeInflightOwnerHeartbeat(dir, oldOwner);
      const review = await readyWithGateRunning(o, oldOwner);
      const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
      try {
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
        expect(gateSpy).not.toHaveBeenCalled();
        await rm(heartbeat);
        await vi.advanceTimersByTimeAsync(o.orch.MERGE_GATE_REREAD_MS);
        await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }));
        expect(gateSpy).toHaveBeenCalledTimes(1);
      } finally {
        off();
      }
    });

    it("leitura das revisões que falha na subida tenta de novo e retoma a verificação", async () => {
      const o = await load();
      const review = await readyWithGateRunning(o);
      injected.openReviewsReadFailures = 2;
      const off = o.orch.startReviewOrchestrator({ graceMs: 0, bootReadRetryMs: 10 });
      try {
        await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledWith(review.id, "u-merger", { auto: true }), { timeout: 3000 });
        expect(injected.openReviewsReadFailures).toBe(0);
      } finally {
        off();
      }
    });
  });

  it("o autor termina um turno com o gate vermelho: roda de novo sozinho, e o verde que a correção trouxe mergeia sem clique", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", failures: 1 }));
      expect((await o.store.getReview(review.id))?.mergeGate?.exhausted).toBeUndefined();
      mergeGateVerdict.answer = { passed: true, output: "" };
      await authorTurnEnds(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
      expect(gateSpy).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it("caso real (PR #218): vermelho que a IA não conserta roda sozinho até 3 vezes; depois disso vira erro pra pessoa, e o 'Tentar de novo' zera a conta", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", failures: 1 }));
      for (const n of [2, 3, 4]) {
        await authorTurnEnds(o, author.id);
        await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", failures: n }));
      }
      const exhausted = (await o.store.getReview(review.id))!;
      expect(exhausted.mergeGate?.exhausted).toBe(true);
      expect(gateSpy).toHaveBeenCalledTimes(4);
      // the first 3 failures went to the author; the last did not (nobody runs it again on their own after it)
      const gatePrompts = () => send.mock.calls.filter(([card, text]) => card === author.id && String(text).includes("a verificação do merge (o script verify:changed"));
      await vi.waitFor(() => expect(gatePrompts()).toHaveLength(3));
      expect(exhausted.log.at(-1)?.text).toMatch(/3 vezes/);
      await authorTurnEnds(o, author.id);
      await new Promise((r) => setTimeout(r, 40));
      expect(gateSpy).toHaveBeenCalledTimes(4);
      // the person clicks: the tests run, and a red again goes back to the author with the count reset
      await o.orch.retryReview(review.id, "mussa");
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", failures: 1 }));
      expect((await o.store.getReview(review.id))?.mergeGate?.exhausted).toBeUndefined();
      mergeGateVerdict.answer = { passed: true, output: "" };
      await authorTurnEnds(o, author.id);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    } finally {
      off();
    }
  });

  it("dois fins de turno juntos com o gate vermelho rodam o gate uma vez só", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
      await Promise.all([authorTurnEnds(o, author.id), authorTurnEnds(o, author.id)]);
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate).toMatchObject({ state: "failed", failures: 2 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(gateSpy).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it("falha gravada antes da conta (autoRetried, sem failures) não roda de novo sozinha", async () => {
    const o = await load();
    const { author, review } = await started(o);
    mergeGateVerdict.answer = RED;
    const off = o.orch.startReviewOrchestrator({ graceMs: 0 });
    try {
      await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
      await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("failed"));
      await o.store.mutateReview(review.id, (x) => {
        x.mergeGate = { sha: SHA1, state: "failed", output: "velho", at: 1, autoRetried: true };
      });
      await authorTurnEnds(o, author.id);
      await new Promise((r) => setTimeout(r, 40));
      expect(gateSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("revisão pronta de antes do gate (sem veredito), ou com 'running' órfão de um deploy: abrir o painel roda o gate", async () => {
    const o = await load();
    const { review } = await started(o);
    let release!: () => void;
    gateGate = new Promise((r) => { release = r; });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
    await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledTimes(1));
    // while this process runs the gate, reading the panel does not fire another one
    await o.orch.reviewForRead((await o.store.getReview(review.id))!);
    expect(gateSpy).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    // o processo morreu no meio (deploy): `running` gravado, nada rodando aqui
    await o.store.mutateReview(review.id, (r) => { r.mergeGate = { sha: SHA1, state: "running", at: 1 }; });
    gateGate = null;
    await o.orch.reviewForRead((await o.store.getReview(review.id))!);
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    expect(gateSpy).toHaveBeenCalledTimes(2);
    // green on the approved commit: reading again runs nothing
    await o.orch.reviewForRead((await o.store.getReview(review.id))!);
    await new Promise((r) => setTimeout(r, 20));
    expect(gateSpy).toHaveBeenCalledTimes(2);
  });

  it("caso real (PR #672): com o gate rodando, várias leituras do painel seguidas não abrem um segundo gate", async () => {
    const o = await load();
    const { review } = await started(o);
    const gateHeld = Promise.withResolvers<void>();
    gateGate = gateHeld.promise;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [], headSha: SHA1, summary: "limpo" });
    await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledTimes(1));
    for (const panelRead of [1, 2, 3]) {
      await o.orch.reviewForRead((await o.store.getReview(review.id))!);
      await new Promise((settle) => setTimeout(settle, 20));
      expect({ panelRead, gates: gateSpy.mock.calls.length }).toEqual({ panelRead, gates: 1 });
    }
    expect(o.orch.mergeGateRunning(review.id)).toBe(true);
    gateHeld.resolve();
    await vi.waitFor(async () => expect((await o.store.getReview(review.id))?.mergeGate?.state).toBe("passed"));
    await vi.waitFor(() => expect(o.orch.mergeGateRunning(review.id)).toBe(false));
  });

  it("o PR andou enquanto o gate rodava: o veredito velho não pousa na revisão reaberta", async () => {
    const o = await load();
    const { review } = await started(o);
    let release!: () => void;
    gateGate = new Promise((r) => { release = r; });
    mergeGateVerdict.answer = RED;
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "s" });
    await vi.waitFor(() => expect(gateSpy).toHaveBeenCalledTimes(1));
    await o.orch.reopenAfterHeadMoved(review.id, "teste", { cause: "push", headSha: SHA2 });
    send.mockClear();
    release();
    await new Promise((r) => setTimeout(r, 40));
    const after = (await o.store.getReview(review.id))!;
    expect(after.phase).toBe("reviewing");
    expect(after.mergeGate?.state).toBe("running");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("o autor fica sabendo da revisão nova que o painel publicou", () => {
  const GITHUB_REVIEW = 6137233687;

  async function impasseOfTheLastRound(o: Loaded) {
    const { author, review } = await started(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    await o.store.mutateReview(review.id, (r) => {
      r.round = 3;
    });
    const stuck = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [BLOCKER], headSha: SHA1, summary: "bloqueante novo",
    });
    expect(stuck).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    prHeadNow = SHA2;
    expect(await o.orch.syncReviewWithGithub(review.id)).toMatchObject({ phase: "reviewing" });
    send.mockClear();
    return { author, review: stuck };
  }

  it("caso real (erp-aux#633): o juiz da conferência extra depois do push publica bloqueantes novos e o card do autor recebe a revisão na conversa", async () => {
    const o = await load();
    const { author, review } = await impasseOfTheLastRound(o);
    githubReviews.now = [
      { id: 6137000001, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA1 },
      { id: GITHUB_REVIEW, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA2 },
    ];

    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [{ ...BLOCKER, title: "corrida do cancelamento", introducedInRound: 3 }, { ...QUESTION, introducedInRound: 3 }],
      verdicts: [{ id: "f1", status: "open", reviewerReply: "o push não resolveu" }], headSha: SHA2, summary: "bloqueantes novos",
    });

    expect(after).toMatchObject({ phase: "impasse", githubReviewId: GITHUB_REVIEW });
    expect(prReviews).toHaveBeenCalledWith(author.id, PR.url);
    const [text, ...more] = readTextsSentTo(author.id);
    expect(more).toEqual([]);
    for (const piece of [
      `${PR.url}#pullrequestreview-${GITHUB_REVIEW}`, "commit bbbbbbb", "2 bloqueia", "1 decisão", "0 melhoria", "0 sugestão",
      "Achados novos: f2, f3", "Seguem com o humano (decide no painel): f1, f2, f3", "Situação: impasse",
    ]) expect(text).toContain(piece);
    expect(after.authorNotifiedAt).toBeGreaterThan(0);
  });

  it.each([
    ["pronta (só sugestão)", [SUGGESTION], "ready", "Situação: pronto"],
    ["esperando o humano decidir uma dúvida", [QUESTION], "reviewing", "Situação: esperando o revisor humano decidir as dúvidas"],
  ] as const)("rodada que deixa a revisão %s também vai à conversa do autor", async (_what, findings, phase, situation) => {
    const o = await load();
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [...findings], headSha: SHA1, summary: "r1" });
    expect(after.phase).toBe(phase);
    const texts = readTextsSentTo(author.id);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(situation);
    expect(texts[0]).toContain("Achados novos: f1");
    expect(texts[0]).toContain("A revisão deste PR tem novidade que você ainda não respondeu");
    expect(texts[0]).not.toContain("depois da sua última resposta");
  });

  it("a revisão do GitHub da rodada anterior no mesmo commit não vale como a desta rodada", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    githubReviews.now = [{ id: 6137000001, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA1 }];
    const first = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(first.githubReviewId).toBe(6137000001);
    await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "contested", reply: "src/log.ts:5 já redige" }], headSha: SHA1 });
    send.mockClear();
    const second = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "não redige" }], headSha: SHA1, summary: "r2",
    });
    expect(second.githubReviewId).toBeUndefined();
    expect(readTextsSentTo(author.id)[0]).toContain("número da revisão no GitHub não lido");
  });

  it("revisor sem login do GitHub: a revisão de outra pessoa no commit não vira a dele", async () => {
    const o = await load();
    const { review } = await started(o);
    githubReviews.now = [{ id: 6137000002, author: "outra-pessoa", state: "COMMENTED", commit: SHA1 }];
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "r1" });
    expect(after.githubReviewId).toBeUndefined();
  });

  it("a revisão do GitHub é lida antes de gravar a rodada: a rodada grava o reviews.json uma vez só", async () => {
    const o = await load();
    const { review } = await started(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    githubReviews.now = [{ id: GITHUB_REVIEW, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA1 }];
    const before = (await o.store.getReview(review.id))!.updatedAt;
    const writes: number[] = [];
    prReviews.mockImplementationOnce(async () => {
      writes.push((await o.store.getReview(review.id))!.updatedAt);
      return githubReviews.now;
    });
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    expect(writes).toEqual([before]);
    expect(after.githubReviewId).toBe(GITHUB_REVIEW);
  });

  it("rodada que devolve a correção ao autor leva o resumo no próprio texto da correção, numa mensagem só", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await saveGithubIdentity(o, "u-revisor", "revisor-gh");
    githubReviews.now = [{ id: GITHUB_REVIEW, author: "revisor-gh", state: "CHANGES_REQUESTED", commit: SHA1 }];
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    const texts = readTextsSentTo(author.id);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(`#pullrequestreview-${GITHUB_REVIEW}`);
    expect(texts[0]).toContain("Lista fechada (responda cada um)");
  });

  it("revisão do GitHub que não se leu: a mensagem diz que o número não foi lido, sem o número de uma rodada antiga", async () => {
    const o = await load();
    const { author, review } = await impasseOfTheLastRound(o);
    await o.store.mutateReview(review.id, (r) => {
      r.githubReviewId = 6137000001;
    });
    githubReviews.now = null;
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "segue" }], headSha: SHA2, summary: "segue travado",
    });
    expect(after.githubReviewId).toBeUndefined();
    expect(readTextsSentTo(author.id)[0]).toContain("número da revisão no GitHub não lido");
  });

  it("revisão do GitHub de outro commit não vale como a desta rodada", async () => {
    const o = await load();
    const { review } = await started(o);
    githubReviews.now = [{ id: 6137000001, author: "revisor-gh", state: "COMMENTED", commit: SHA2 }];
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [SUGGESTION], headSha: SHA1, summary: "r1" });
    expect(after.githubReviewId).toBeUndefined();
  });

  it("card do autor que não aceita a mensagem (pausado): a revisão não muda, fica a nota no histórico e o aviso na bandeja", async () => {
    const o = await load();
    const { author, review } = await impasseOfTheLastRound(o);
    const notifiedBefore = (await o.store.getReview(review.id))?.authorNotifiedAt;
    failingSend.cardId = author.id;
    failingSend.error = new Error('paused: card "Login" was paused on purpose');
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [], verdicts: [{ id: "f1", status: "open", reviewerReply: "segue" }], headSha: SHA2, summary: "segue travado",
    });
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    expect(after.authorNotifiedAt).toBe(notifiedBefore);
    expect(after.log.at(-1)?.text).toMatch(/Aviso ao autor não entregue \(paused/);
    const tray = (await messagesOn(o, author.id)).filter((e) => String(e.id).includes(":author_news:"));
    expect(tray).toHaveLength(1);
    expect(tray[0]!.text).toContain("Achados novos: nenhum");
  });

  it("o aviso ao autor acorda o card que dorme, mas não tira de Pausado nem passa por cima de quem está digitando", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "r1" });
    const [, , opts] = send.mock.calls.find(([cardId]) => cardId === author.id)!;
    expect(opts).toMatchObject({ wake: true, requireAgent: true, viaNativeChat: true });
    expect(opts?.respectHumanActive).toBeFalsy();
    expect(resume).not.toHaveBeenCalled();
  });
});

describe("decisões humanas no painel chegam ao autor numa mensagem só", () => {
  installStrictlyIncreasingClock();
  async function impasseWithTwoBlockers(o: Loaded) {
    const { author, review } = await started(o);
    await o.store.mutateReview(review.id, (r) => {
      r.round = 3;
    });
    const stuck = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 3, findings: [{ ...BLOCKER, introducedInRound: 3 }, { ...BLOCKER, title: "sql sem bind", line: 80, introducedInRound: 3 }],
      headSha: SHA1, summary: "dois bloqueantes",
    });
    expect(stuck).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
    send.mockClear();
    return { author, review: stuck };
  }

  it("várias decisões seguidas que não mudam a vez viram uma mensagem ao autor, um minuto depois da última", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await impasseWithTwoBlockers(o);

    await o.orch.decideQuestion(review.id, "f1", "keep", "mussa");
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS - 1_000);
    await o.orch.decideQuestion(review.id, "f1", "accept_risk", "mussa");
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS - 1_000);
    expect(readTextsSentTo(author.id)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(readTextsSentTo(author.id)).toHaveLength(1));
    const [news] = readTextsSentTo(author.id);
    expect(news).toContain("Decisões humanas no painel: f1: aberto (mussa); f1: risco aceito (mussa)");
    expect(news).toContain("Situação: impasse");
    expect(news).toContain("Achados novos: nenhum");
  });

  it("decisões que dão a vez ao revisor não gastam uma mensagem no card do autor", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION, { ...QUESTION, title: "e o reembolso?" }], headSha: SHA1, summary: "duas dúvidas" });
    send.mockClear();

    await o.orch.decideQuestion(review.id, "f1", "drop", "mussa");
    const applying = await o.orch.decideQuestion(review.id, "f2", "block", "mussa");
    expect(applying).toMatchObject({ phase: "reviewing", round: 2 });
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    expect(readTextsSentTo(author.id)).toEqual([]);
    expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(1);
  });

  it("parar o orquestrador cancela o aviso agrupado que ainda não saiu", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await impasseWithTwoBlockers(o);
    const stop = o.orch.startReviewOrchestrator();
    await o.orch.decideQuestion(review.id, "f1", "keep", "mussa");
    stop();
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    expect(readTextsSentTo(author.id)).toEqual([]);
  });

  it("'não fazer' numa sugestão também chega ao autor, agrupado", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    send.mockClear();

    await o.orch.decideSuggestions(review.id, { skip: ["f2"] }, "mussa");
    expect(readTextsSentTo(author.id)).toEqual([]);
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    await vi.waitFor(() => expect(readTextsSentTo(author.id)).toEqual([expect.stringContaining("f2: retirado (mussa)")]));
  });

  it("o aviso agrupado que vence enquanto outra mensagem da revisão ainda está sendo entregue não sai de novo", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION, { ...QUESTION, title: "e o reembolso?" }], headSha: SHA1, summary: "duas dúvidas" });
    send.mockClear();

    await o.orch.decideQuestion(review.id, "f1", "drop", "mussa");
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS - 10_000);
    sendHook = async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    };
    const ready = await o.orch.decideQuestion(review.id, "f2", "drop", "mussa");
    expect(ready.phase).toBe("ready");
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    expect(readTextsSentTo(author.id)).toEqual([expect.stringContaining("f1: retirado (mussa)")]);
  });

  it("pedir que uma sugestão seja aplicada não é decisão: o aviso agrupado traz só o 'não fazer' da outra", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER, SUGGESTION, { ...SUGGESTION, title: "log sem contexto" }], headSha: SHA1, summary: "r1",
    });
    send.mockClear();

    await o.orch.decideSuggestions(review.id, { skip: ["f2"] }, "mussa");
    await vi.advanceTimersByTimeAsync(10_000);
    await o.orch.decideSuggestions(review.id, { apply: ["f3"] }, "mussa");
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    const notices = readTextsSentTo(author.id);
    expect(notices).toEqual([expect.stringContaining("f2: retirado (mussa)")]);
    expect(notices[0]).not.toContain("f3:");
  });

  it("'Tentar de novo' no painel não é revisão nova para o autor", async () => {
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "r1" });
    failingSend.cardId = review.reviewerCardId;
    failingSend.error = new Error("no agent running");
    const stuck = await o.orch.submitAuthorResponse(author.id, { round: 1, items: [{ id: "f1", status: "fixed", commit: "c1", reply: "feito" }], headSha: SHA2 });
    expect(stuck.phase).toBe("impasse");
    failingSend.cardId = null;
    await o.orch.retryReview(review.id, "u-merger");
    expect((await o.store.getReview(review.id))?.log.some((event) => event.who === "human")).toBe(true);
    expect(await o.orch.readReviewsSinceAuthorAnswer(author.id)).toEqual([]);
  });

  it("um deploy no meio do minuto não perde o aviso: o orquestrador que sobe manda as decisões que o autor não recebeu", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const o = await load();
    const { author, review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER, SUGGESTION], headSha: SHA1, summary: "r1" });
    await o.orch.decideSuggestions(review.id, { skip: ["f2"] }, "mussa");
    o.orch.cancelHumanDecisionsNotices();
    send.mockClear();

    const stop = o.orch.startReviewOrchestrator();
    onTestFinished(stop);
    await vi.advanceTimersByTimeAsync(o.orch.HUMAN_DECISIONS_NOTICE_MS);
    await vi.waitFor(() => expect(readTextsSentTo(author.id)).toEqual([expect.stringContaining("f2: retirado (mussa)")]));
  });
});

describe("Rodar os agentes de novo: rodada pedida no painel", () => {
  async function readyAtRound(o: Loaded, round: 1 | 3) {
    const { author, review } = await started(o);
    if (round === 3) {
      await o.store.mutateReview(review.id, (r) => {
        r.round = 3;
      });
    }
    const ready = await o.orch.submitReviewerRound(review.reviewerCardId, { round, findings: [], headSha: SHA1, summary: "ok" });
    send.mockClear();
    calls.length = 0;
    return { author, review: ready };
  }

  it("num PR pronto, abre a rodada seguinte e manda o revisor rodar o /code-review no PR inteiro", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    const after = await o.orch.requestFleetRound(review.id, "merger");
    expect(after).toMatchObject({ phase: "reviewing", round: 2, fullFleetRound: 2, lastSubmitRound: 1 });
    expect(after.approvePending).toBeUndefined();
    expect(readOrdersSentTo(review.reviewerCardId)).toHaveLength(1);
    expect(lastText()).toContain("a skill lê o PR inteiro");
    expect(lastText()).toContain(`args "high origin/${PR.base}...HEAD"`);
    expect(after.log.at(-1)).toMatchObject({
      who: "human", by: "merger", text: "Rodar os agentes de novo: rodada 2, o /code-review lê o PR inteiro.",
    });
  });

  it("com dúvida esperando decisão, abre a rodada seguinte sem esperar a decisão", async () => {
    const o = await load();
    const { review } = await started(o);
    const waiting = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [QUESTION], headSha: SHA1, summary: "uma dúvida" });
    expect(waiting).toMatchObject({ phase: "reviewing", lastSubmitRound: 1 });
    const after = await o.orch.requestFleetRound(review.id, "revisor");
    expect(after).toMatchObject({ phase: "reviewing", round: 2, fullFleetRound: 2 });
  });

  it("com a vez do revisor, é recusado e nada muda", async () => {
    const o = await load();
    const { review } = await started(o);
    await expect(o.orch.requestFleetRound(review.id, "revisor")).rejects.toThrow(/rodada_em_andamento/);
    expect(await o.store.getReview(review.id)).toMatchObject({ round: 1, phase: "reviewing" });
    expect(send).not.toHaveBeenCalled();
  });

  it("com o autor corrigindo, é recusado", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante" });
    send.mockClear();
    await expect(o.orch.requestFleetRound(review.id, "revisor")).rejects.toThrow(/rodada_em_andamento/);
    expect(send).not.toHaveBeenCalled();
  });

  it("dois cliques ao mesmo tempo abrem uma rodada só", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    const results = await Promise.allSettled([o.orch.requestFleetRound(review.id, "merger"), o.orch.requestFleetRound(review.id, "merger")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await o.store.getReview(review.id)).toMatchObject({ round: 2 });
    expect(readOrdersSentTo(review.reviewerCardId)).toHaveLength(1);
  });

  it("revisão encerrada não roda de novo", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    await o.orch.cancelReview(review.id, "autor");
    await expect(o.orch.requestFleetRound(review.id, "merger")).rejects.toThrow(/revisao_encerrada/);
  });

  it("depois da 3ª rodada abre a 4ª, e um bloqueante nela leva ao impasse, sem voltar ao autor", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 3);
    const fourth = await o.orch.requestFleetRound(review.id, "merger");
    expect(fourth).toMatchObject({ phase: "reviewing", round: 4 });
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 4, findings: [{ ...BLOCKER, introducedInRound: 4 }], headSha: SHA2, summary: "achou um bloqueante",
    });
    expect(after).toMatchObject({ phase: "impasse", impasseReason: "rodadas" });
  });

  it("o pedido ao revisor não diz que o autor corrigiu nem fecha a lista", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    await o.orch.requestFleetRound(review.id, "merger");
    expect(lastText()).not.toContain("O autor respondeu à lista");
    expect(lastText()).not.toContain("a lista é fechada");
  });

  it("a rodada pedida no painel aceita achado novo em qualquer ponto do PR", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    await o.orch.requestFleetRound(review.id, "merger");
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 2, findings: [BLOCKER], headSha: SHA1, summary: "achou um bloqueante" });
    expect(after.findings).toEqual([expect.objectContaining({ id: "f1", severity: "blocking", introducedInRound: 2 })]);
  });

  it("depois que o revisor entrega a rodada pedida no painel, a conferência seguinte lê só o que mudou", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 3);
    await o.orch.requestFleetRound(review.id, "merger");
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 4, findings: [], headSha: SHA1, summary: "nada novo" });
    send.mockClear();
    await o.orch.reopenAfterHeadMoved(review.id, "autor", { cause: "push", headSha: SHA2 });
    expect(lastText()).toContain(`args "high ${SHA1}..HEAD"`);
    expect(lastText()).not.toContain("pedida no painel");
  });

  it("num impasse por falha antes de o revisor entregar a rodada, roda de novo a mesma rodada em vez de pulá-la", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.store.mutateReview(review.id, (r) => {
      r.phase = "impasse";
      r.impasseReason = "relay_failed";
      r.round = 2;
      r.lastSubmitRound = 1;
      r.reviewedSha = SHA1;
    });
    send.mockClear();
    const after = await o.orch.requestFleetRound(review.id, "merger");
    expect(after).toMatchObject({ phase: "reviewing", round: 2, fullFleetRound: 2, lastSubmitRound: 1 });
    expect(readOrdersSentTo(review.reviewerCardId)).toHaveLength(1);
    expect(lastText()).toContain("a skill lê o PR inteiro");
    expect(lastText()).toContain(`args "high origin/${PR.base}...HEAD"`);
  });

  it("na rodada 1 que o revisor nunca entregou, o pedido é o da primeira rodada, não o de revisar outra vez", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.store.mutateReview(review.id, (r) => {
      r.phase = "impasse";
      r.impasseReason = "relay_failed";
    });
    send.mockClear();
    const after = await o.orch.requestFleetRound(review.id, "merger");
    expect(after).toMatchObject({ phase: "reviewing", round: 1, fullFleetRound: 1 });
    expect(after.lastSubmitRound).toBeUndefined();
    expect(lastText()).not.toContain("outra vez");
    expect(lastText()).not.toContain("Lista da revisão");
  });

  it("com o merge saindo, é recusado e nada muda", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 1);
    expect(o.orch.claimMerge(review.id)).toBe(true);
    onTestFinished(() => o.orch.releaseMerge(review.id));
    await expect(o.orch.requestFleetRound(review.id, "merger")).rejects.toThrow(/merge_em_andamento/);
    expect(await o.store.getReview(review.id)).toMatchObject({ round: 1, phase: "ready" });
  });

  it("o pedido ao revisor diz só o número da rodada, sem teto", async () => {
    const o = await load();
    const { review } = await readyAtRound(o, 3);
    await o.orch.requestFleetRound(review.id, "merger");
    expect(lastText()).toContain("rodada 4.");
  });
});

describe("o revisor corrige o que acha, e a resposta da pessoa volta a ele", () => {
  const FIXED_BUG: SubmittedFinding = { ...BLOCKER, commit: "abc1234" };
  const ANSWERS = ["Vale só no preço cheio", "Vale nos dois"];
  const DOUBT: SubmittedFinding = { ...QUESTION, answerOptions: ANSWERS };

  async function submitFirstRound(o: Loaded, findings: SubmittedFinding[]) {
    const { author, review } = await started(o);
    const after = await o.orch.submitReviewerRound(review.reviewerCardId, { round: 1, findings, headSha: SHA1, summary: "uma passada" });
    return { author, review: after };
  }

  it("bug entregue já corrigido deixa a revisão pronta na primeira rodada, sem lista para o autor", async () => {
    const o = await load();
    const { author, review } = await submitFirstRound(o, [FIXED_BUG]);
    expect(review).toMatchObject({ phase: "ready", round: 1 });
    expect(review.findings).toEqual([expect.objectContaining({ severity: "blocking", status: "fixed", commit: "abc1234" })]);
    expect(readOrdersSentTo(author.id)).toEqual([]);
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining("--approve")]);
  });

  it("a resposta da pessoa abre a vez do revisor com a ordem, e o item corrigido deixa a revisão pronta", async () => {
    const o = await load();
    const { author, review } = await submitFirstRound(o, [FIXED_BUG, DOUBT]);
    expect(review.phase).toBe("reviewing");
    send.mockClear();

    const answered = await o.orch.decideQuestion(review.id, "f2", "block", "mussa", ANSWERS[0]);
    expect(answered).toMatchObject({ phase: "reviewing", round: 2, lastSubmitRound: 1 });
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining(`resposta de quem decidiu (faça o que ela diz): ${ANSWERS[0]}`)]);
    expect(readOrdersSentTo(author.id)).toEqual([]);

    const applied = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], verdicts: [{ id: "f2", status: "fixed", commit: "def5678" }], headSha: SHA2, summary: "apliquei",
    });
    expect(applied).toMatchObject({ phase: "ready", round: 2 });
    expect(applied.findings[1]).toMatchObject({ status: "fixed", commit: "def5678" });
  });

  it("com duas perguntas, o revisor só é chamado depois da última resposta, com as duas ordens", async () => {
    const o = await load();
    const { review } = await submitFirstRound(o, [DOUBT, { ...DOUBT, title: "e o frete?" }]);
    send.mockClear();
    expect(await o.orch.decideQuestion(review.id, "f1", "block", "mussa", ANSWERS[0])).toMatchObject({ round: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(await o.orch.decideQuestion(review.id, "f2", "block", "mussa", ANSWERS[1])).toMatchObject({ round: 2 });
    const [orders, ...more] = readTextsSentTo(review.reviewerCardId);
    expect(more).toEqual([]);
    for (const answer of ANSWERS) expect(orders).toContain(answer);
  });

  it("ordem que o revisor deixa sem veredito, ou tenta retirar, é recusada: ela não some nem repete sem fim", async () => {
    const o = await load();
    const { review } = await submitFirstRound(o, [DOUBT]);
    await o.orch.decideQuestion(review.id, "f1", "block", "mussa", ANSWERS[0]);
    const submit = (verdicts: { id: string; status: "open" | "dropped" }[]) =>
      o.orch.submitReviewerRound(review.reviewerCardId, { round: 2, findings: [], verdicts, headSha: SHA2, summary: "x" });
    await expect(submit([])).rejects.toThrow(/ordem_sem_resposta: f1/);
    await expect(submit([{ id: "f1", status: "dropped" }])).rejects.toThrow(/ordem_sem_resposta: f1/);
    await expect(submit([{ id: "f1", status: "open" }])).rejects.toThrow(/ordem_sem_resposta: f1/);
    expect(await o.store.getReview(review.id)).toMatchObject({ phase: "reviewing", lastSubmitRound: 1 });
  });

  it("sugestão pedida só volta aberta com o motivo: sem ele, o pedido da pessoa sumiria calado", async () => {
    const o = await load();
    const { review } = await submitFirstRound(o, [SUGGESTION]);
    await o.orch.requestSuggestions(review.id, ["f1"], "mussa");
    const giveBack = (reviewerReply?: string) => o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], headSha: SHA2, summary: "não dá", verdicts: [{ id: "f1", status: "open", reviewerReply }],
    });
    await expect(giveBack()).rejects.toThrow(/ordem_sem_resposta: f1/);
    const returned = await giveBack("O nome novo já existe em outra tela.");
    expect(returned.findings[0]).toMatchObject({ status: "open", reviewerReply: "O nome novo já existe em outra tela." });
  });

  it("ordem que não dá para cumprir volta à pessoa com respostas novas", async () => {
    const o = await load();
    const { review } = await submitFirstRound(o, [DOUBT]);
    await o.orch.decideQuestion(review.id, "f1", "block", "mussa", ANSWERS[0]);
    const answerOptions = ["Bloquear o desconto", "Avisar no caixa"];
    const asked = await o.orch.submitReviewerRound(review.reviewerCardId, {
      round: 2, findings: [], headSha: SHA2, summary: "não dá",
      verdicts: [{ id: "f1", status: "open", reviewerReply: "O preço cheio não chega ao caixa.", answerOptions }],
    });
    expect(asked).toMatchObject({ phase: "reviewing", round: 2, lastSubmitRound: 2 });
    expect(asked.findings[0]).toMatchObject({ severity: "question", status: "open", answerOptions });
    expect(asked.findings[0]).not.toHaveProperty("humanDecision");
  });

  it.each([
    ["pronta", [SUGGESTION], "ready"],
    ["com pergunta em aberto", [SUGGESTION, DOUBT], "reviewing"],
  ] as const)("sugestão pedida com a revisão %s é do revisor, que só é chamado quando nada mais espera a pessoa", async (_case, findings, phase) => {
    const o = await load();
    const { author, review } = await submitFirstRound(o, [...findings]);
    expect(review.phase).toBe(phase);
    send.mockClear();
    const requested = await o.orch.requestSuggestions(review.id, ["f1"], "mussa");
    const reviewerCalled = phase === "ready";
    expect(requested).toMatchObject({ phase: "reviewing", round: reviewerCalled ? 2 : 1 });
    expect(readTextsSentTo(review.reviewerCardId)).toHaveLength(reviewerCalled ? 1 : 0);
    expect(readOrdersSentTo(author.id)).toEqual([]);
  });

  it("revisão que já estava em impasse: mandar corrigir dá a vez ao revisor", async () => {
    const o = await load();
    const { review } = await started(o);
    await o.store.mutateReview(review.id, (stored) => {
      stored.round = 3;
    });
    await o.orch.submitReviewerRound(review.reviewerCardId, { round: 3, findings: [BLOCKER], headSha: SHA1, summary: "entrega antiga" });
    expect((await o.store.getReview(review.id))?.phase).toBe("impasse");
    send.mockClear();
    const ordered = await o.orch.decideQuestion(review.id, "f1", "keep", "mussa");
    expect(ordered).toMatchObject({ phase: "reviewing", round: 4, lastSubmitRound: 3 });
    expect(ordered.impasseReason).toBeUndefined();
    expect(readTextsSentTo(review.reviewerCardId)).toEqual([expect.stringContaining("token vaza no log")]);
  });
});
