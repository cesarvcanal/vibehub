import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenPull } from "../github/client.js";
import type { PublicUser } from "../../auth/users.js";
import type { SendOpts } from "../maestro/maestro.js";
import { ANALYSIS_DIMENSIONS } from "./analysisModel.js";

/**
 * PR ANALYSIS — the board is REAL (temporary directory); what leaves the process is mocked at the
 * boundary: GitHub (`listOpenPulls`), typing into the card (`sendToTerminal`) and the runner (`runScript`).
 */

// The purge after a failed start goes through the whole card teardown: generous under a loaded runner.
vi.setConfig({ testTimeout: 30_000 });

let dir = "";
let pulls: OpenPull[] = [];
let githubDown = false;
/** The asker's GitHub account does not see the repository: GitHub answers 404 and the client gives null. */
let repoHidden = false;
const listOpenPulls = vi.fn(async (): Promise<OpenPull[] | null> => {
  if (githubDown) throw new Error("GitHub returned 502 while listing pull requests");
  return repoHidden ? null : pulls;
});
/** One PR by number, as GitHub would answer: the open ones come from `pulls`, the rest is closed or unknown. */
let closed: OpenPull[] = [];
const readPull = vi.fn(async (_c: unknown, _o: string, _r: string, n: number) => {
  if (githubDown) throw new Error("GitHub returned 502 while reading the pull request");
  const open = pulls.find((p) => p.number === n);
  if (open) return { ...open, open: true };
  const gone = closed.find((p) => p.number === n);
  return gone ? { ...gone, open: false } : null;
});
const sendToTerminal = vi.fn(async (cardId: string, _text: string, opts: SendOpts = {}) => {
  await opts.beforeDeliver?.();
  return { sent: true, cardId, title: "", project: "" };
});

const PR_HEAD_AFTER_ROUND_1 = "e".repeat(40);
const readPrState = vi.fn(async (): Promise<{ state: "OPEN" | "MERGED" | "CLOSED"; headSha: string; mergeable: "MERGEABLE" } | null> =>
  ({ state: "OPEN", headSha: PR_HEAD_AFTER_ROUND_1, mergeable: "MERGEABLE" }));

const hostAnswersEmpty = async (_script: string, _opts?: unknown) => ({ stdout: "", stderr: "" });
const runScriptOnHost = vi.fn(hostAnswersEmpty);

const pull = (n: number, extra: Partial<OpenPull> = {}): OpenPull => ({
  number: n, title: `PR ${n}`, url: `https://github.com/acme/widgets/pull/${n}`, author: "albert-gh",
  branch: `feat/pr-${n}`, base: "dev", fromFork: false, draft: false, updatedAt: "2026-11-16T12:00:00Z", ...extra,
});

/** A user `findUser` no longer finds (deleted mid-request); the listing still had them. */
let vanished: string | undefined;

/** Albert opened the PRs (`albert-gh`); Mussa reviews them. Both are real users with a GitHub connection each. */
let albert: PublicUser;
let mussa: PublicUser;

async function load() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "";
  vi.doMock("../github/client.js", async () => ({
    ...(await vi.importActual<typeof import("../github/client.js")>("../github/client.js")),
    listOpenPulls,
    readPull,
  }));
  vi.doMock("../maestro/maestro.js", async () => ({
    ...(await vi.importActual<typeof import("../maestro/maestro.js")>("../maestro/maestro.js")),
    sendToTerminal,
  }));
  vi.doMock("../maestro/deliver.js", async () => ({
    ...(await vi.importActual<typeof import("../maestro/deliver.js")>("../maestro/deliver.js")),
    readPrState,
  }));
  vi.doMock("../board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../board/workspace.js")>("../board/workspace.js")),
    reapplyCardIdentity: vi.fn(async () => true),
  }));
  vi.doMock("../../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../../runtime/host.js")>("../../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ ...actual.hostExecutor(), runScript: runScriptOnHost }) };
  });
  vi.doMock("../../auth/users.js", async () => {
    const actual = await vi.importActual<typeof import("../../auth/users.js")>("../../auth/users.js");
    return { ...actual, findUser: async (id: string) => (id === vanished ? undefined : actual.findUser(id)) };
  });
  const registry = await import("../board/registry.js");
  registry.resetForTesting();
  const analysis = await import("./analysis.js");
  const project = await registry.createProject({
    name: "widgets", repoFullName: "acme/widgets", cloneUrl: "https://github.com/acme/widgets.git", baseBranch: "main",
  });
  const users = await import("../../auth/users.js");
  const userGit = await import("../../auth/userGit.js");
  const person = async (username: string, login: string, gitName: string, gitEmail: string) => {
    const id = (await users.createUser(username, "supersecret1")).id;
    const connection = await registry.addGithubConnection({ login });
    await userGit.setUserGit(id, { githubConnectionId: connection.id, gitName, gitEmail });
    // they work on the project (a project share with `work`), as the route demands
    await registry.shareWith({ kind: "project", targetId: project.id, userId: id, level: "work" });
    return (await users.findUser(id))!;
  };
  albert = await person("albert", "albert-gh", "Albert-Reginato", "albert@example.com");
  mussa = await person("mussa", "mussa-gh", "wellesley-mussolini", "xerif.off@gmail.com");
  return { registry, analysis, project, users, userGit, person };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-analysis-"));
  pulls = [pull(7), pull(8, { fromFork: true, branch: "patch" })];
  githubDown = false;
  repoHidden = false;
  closed = [pull(5)];
  listOpenPulls.mockClear();
  readPull.mockClear();
  sendToTerminal.mockClear();
  readPrState.mockClear();
  runScriptOnHost.mockReset();
  runScriptOnHost.mockImplementation(hostAnswersEmpty);
  vanished = undefined;
});
afterEach(async () => {
  vi.doUnmock("../github/client.js");
  vi.doUnmock("../maestro/maestro.js");
  vi.doUnmock("../maestro/deliver.js");
  vi.doUnmock("../board/workspace.js");
  vi.doUnmock("../../runtime/host.js");
  vi.doUnmock("../../auth/users.js");
  await rm(dir, { recursive: true, force: true });
});

describe("listProjectPulls", () => {
  it("devolve as PRs abertas do GitHub e marca a que já tem análise aberta", async () => {
    const { analysis, project } = await load();
    const started = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await started.prompt;
    const listed = await analysis.listProjectPulls(project.id, albert);
    expect(listOpenPulls).toHaveBeenCalledWith(expect.any(String), "acme", "widgets");
    expect(listed.find((p) => p.number === 7)?.analysisCardId).toBe(started.card.id);
    expect(listed.find((p) => p.number === 8)?.analysisCardId).toBeUndefined();
  });

  it("marca a PR cuja branch o vibehub não aceita, para a tela não oferecer uma análise que falharia", async () => {
    const { analysis, project } = await load();
    pulls.push(pull(9, { branch: "feat/ação-estoque" }));
    const listed = await analysis.listProjectPulls(project.id, albert);
    expect(listed.find((p) => p.number === 9)?.unsupportedBranch).toBe(true);
    expect(listed.find((p) => p.number === 7)).not.toHaveProperty("unsupportedBranch");
  });

  it("projeto sem repositório no GitHub é recusado, e GitHub fora do ar falha à vista", async () => {
    const { analysis, registry, project } = await load();
    const bare = await registry.createProject({ name: "solto" });
    await expect(analysis.listProjectPulls(bare.id, albert)).rejects.toThrow(/sem_repositorio/);
    githubDown = true;
    await expect(analysis.listProjectPulls(project.id, albert)).rejects.toThrow(/502/);
  });

  it("repositório que a conta de quem pede não enxerga é recusado dizendo a conta e o repositório", async () => {
    const { analysis, project } = await load();
    repoHidden = true;
    await expect(analysis.listProjectPulls(project.id, albert)).rejects.toThrow(/^sem_acesso_repo: .*albert-gh.*acme\/widgets/);
  });
});

describe("analysisPeople", () => {
  it("lista quem trabalha no projeto, com o login do GitHub com que cada um empurraria", async () => {
    const { analysis, project, users } = await load();
    await users.createUser("kim", "supersecret1");
    const people = await analysis.analysisPeople(project.id);
    expect(people.map((p) => [p.username, p.githubLogin])).toEqual([["albert", "albert-gh"], ["mussa", "mussa-gh"]]);
  });
});

describe("startAnalysis", () => {
  it("cria o card na branch da PR, grava a PR e manda o prompt em nome de quem pediu", async () => {
    const { analysis, registry, project } = await load();
    const { card, created, prompt } = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await prompt;
    expect(created).toBe(true);
    expect(card).toMatchObject({ projectId: project.id, title: "Análise PR #7 · PR 7", base: "feat/pr-7", pushBranch: "feat/pr-7" });
    expect((await registry.getCard(card.id))?.prs?.[0]).toMatchObject({ number: 7, url: pull(7).url, base: "dev", branch: "feat/pr-7" });
    expect(sendToTerminal).toHaveBeenCalledTimes(1);
    const [cardId, text, opts] = sendToTerminal.mock.calls[0]!;
    expect(cardId).toBe(card.id);
    expect(text).toContain("[vibehub · análise de PR] PR #7");
    expect(opts).toMatchObject({ wake: true, requireAgent: true, viaNativeChat: true, guardInteractiveMenu: true });
    // the commits and the PR comments go out on the REVIEWER's account, not on the one of whoever clicked
    expect((await registry.getCard(card.id))?.actorUserId).toBe(mussa.id);
  });

  it("o script da frota chega ao runner antes do prompt, pelo próprio pedido: não depende de o chat do card ser o SDK", async () => {
    const { analysis, project } = await load();
    const delivered: string[] = [];
    runScriptOnHost.mockImplementation(async (script: string) => {
      if (script.includes("/root/.vibehub-workflows/pr-analysis.js")) delivered.push("script da frota");
      return { stdout: "", stderr: "" };
    });
    sendToTerminal.mockImplementationOnce(async (cardId: string) => {
      delivered.push("prompt");
      return { sent: true, cardId, title: "", project: "" };
    });
    const { prompt } = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await prompt;
    expect(delivered).toEqual(["script da frota", "prompt"]);
  });

  it("se o script da frota não chega ao runner, o prompt não sai e o card vai para concluído com o motivo", async () => {
    const { analysis, registry, project } = await load();
    runScriptOnHost.mockImplementation(async (script: string) => {
      if (script.includes("/root/.vibehub-workflows/pr-analysis.js")) throw new Error("runner fora do ar");
      return { stdout: "", stderr: "" };
    });
    const events = await import("../events/cardEvents.js");
    const heard: import("../events/cardEvents.js").CardEvent[] = [];
    const stop = events.onCardEvent((e) => void heard.push(e));
    const { card, prompt } = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await prompt;
    stop();
    expect(sendToTerminal).not.toHaveBeenCalled();
    expect((await registry.getCard(card.id))?.column).toBe("done");
    expect(heard.find((e) => e.cardId === card.id && e.kind === "message")).toMatchObject({
      messageType: "error", text: expect.stringMatching(/PR #7 não começou.*runner fora do ar/),
    });
  });

  it("repetir a mesma PR devolve o card que já existe, sem outro prompt", async () => {
    const { analysis, project } = await load();
    const first = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await first.prompt;
    const again = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    expect(again).toMatchObject({ created: false, card: { id: first.card.id } });
    expect(sendToTerminal).toHaveBeenCalledTimes(1);
  });

  it("dois pedidos ao mesmo tempo para a mesma PR criam um card só", async () => {
    const { analysis, registry, project } = await load();
    const [a, b] = await Promise.all([
      analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id }),
      analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id }),
    ]);
    await Promise.all([a.prompt, b.prompt]);
    expect(a.card.id).toBe(b.card.id);
    expect((await registry.listCards(project.id)).filter((c) => c.pushBranch === "feat/pr-7")).toHaveLength(1);
  });

  it("análise concluída não segura a PR: pedir de novo abre um card novo", async () => {
    const { analysis, registry, project } = await load();
    const first = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await first.prompt;
    await registry.updateCard(first.card.id, { column: "done" });
    const again = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await again.prompt;
    expect(again.created).toBe(true);
    expect(again.card.id).not.toBe(first.card.id);
  });

  it("card de análise reativado depois da frota indisponível não segura a PR: a lista não o mostra, pedir de novo abre um card novo e é esse card novo que passa a segurar a PR", async () => {
    const { analysis, registry, project } = await load();
    const first = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await first.prompt;
    const reportService = await import("./analysisReport.js");
    await reportService.recordAnalysisReport(first.card.id, {
      headSha: "a".repeat(40), stage: "fleet_unavailable", summary: "frota indisponível", dimensions: [], findings: [],
      refutedCount: 0, unavailableReason: "Workflow desligado",
    });
    await registry.applyCardStatus(first.card.id, "working");
    await registry.applyCardStatus(first.card.id, "waiting");
    expect((await registry.getCard(first.card.id))?.column).not.toBe("done");
    const listed = await analysis.listProjectPulls(project.id, albert);
    expect(listed.find((listedPull) => listedPull.number === 7)?.analysisCardId).toBeUndefined();
    const again = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await again.prompt;
    expect(again.created).toBe(true);
    expect(again.card.id).not.toBe(first.card.id);
    const third = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    expect(third.created).toBe(false);
    expect(third.card.id).toBe(again.card.id);
    const relisted = await analysis.listProjectPulls(project.id, albert);
    expect(relisted.find((listedPull) => listedPull.number === 7)?.analysisCardId).toBe(again.card.id);
  });

  it("card de análise com o relatório analysed gravado segura a PR: a lista mostra o card e pedir de novo devolve o mesmo", async () => {
    const { analysis, project } = await load();
    const first = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await first.prompt;
    const reportService = await import("./analysisReport.js");
    await reportService.recordAnalysisReport(first.card.id, {
      headSha: "a".repeat(40), stage: "analysed", summary: "sem achados", dimensions: [{ key: "codeReview", status: "ran" }], findings: [],
      refutedCount: 0,
    });
    const listed = await analysis.listProjectPulls(project.id, albert);
    expect(listed.find((listedPull) => listedPull.number === 7)?.analysisCardId).toBe(first.card.id);
    const again = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    expect(again.created).toBe(false);
    expect(again.card.id).toBe(first.card.id);
  });

  it("responde assim que o card existe: subir o card e entregar o prompt não seguram o pedido", async () => {
    const { analysis, project } = await load();
    let deliver!: () => void;
    sendToTerminal.mockImplementationOnce(async (cardId: string) => {
      await new Promise<void>((resolve) => { deliver = resolve; });
      return { sent: true, cardId, title: "", project: "" };
    });
    const started = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    expect(started.created).toBe(true);
    expect(sendToTerminal).toHaveBeenCalledTimes(1);
    // the prompt is still on its way, and a second click already answers with the same card
    expect(await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id })).toMatchObject({ created: false, card: { id: started.card.id } });
    deliver();
    await started.prompt;
  });

  it("se o prompt não chega ao card, o card vai para concluído com o motivo para quem pediu: tentar de novo cria outro", async () => {
    const { analysis, registry, project } = await load();
    sendToTerminal.mockRejectedValueOnce(new Error("card has no live session"));
    const events = await import("../events/cardEvents.js");
    const heard: import("../events/cardEvents.js").CardEvent[] = [];
    const stop = events.onCardEvent((e) => void heard.push(e));
    const first = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await first.prompt;
    stop();
    expect((await registry.getCard(first.card.id))?.column).toBe("done");
    // the one who asked hears why, instead of the card vanishing after the "started" toast
    const notice = heard.find((e) => e.cardId === first.card.id && e.kind === "message");
    expect(notice).toMatchObject({ messageType: "error", text: expect.stringMatching(/PR #7 não começou.*card has no live session/) });
    expect(await events.canHear(albert, notice!)).toBe(true);
    const retry = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    expect(retry.created).toBe(true);
    await retry.prompt;
    expect(sendToTerminal).toHaveBeenCalledTimes(2);
  });

  it("revisor que some no meio do pedido é recusado antes de criar o card", async () => {
    const { analysis, registry, project } = await load();
    vanished = mussa.id;
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id }))
      .rejects.toThrow(/pessoa_sem_acesso/);
    expect(await registry.listCards(project.id)).toHaveLength(0);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("quem abriu a PR não a revisa: escolher o autor como revisor é recusado", async () => {
    const { analysis, registry, project } = await load();
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: mussa, reviewerUserId: albert.id }))
      .rejects.toThrow(/revisor_igual_autor/);
    expect(await registry.listCards(project.id)).toHaveLength(0);
  });

  it("o coautor ganha o crédito em cada commit da análise", async () => {
    const { analysis, project, person } = await load();
    const cesar = await person("cesar", "cesar-gh", "Cesar Canal", "cesar@example.com");
    const { prompt } = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id, coauthorUserId: cesar.id });
    await prompt;
    expect(sendToTerminal.mock.calls[0]![1]).toContain("Co-authored-by: Cesar Canal <cesar@example.com>");
  });

  it("o revisor também pode ser o coautor: revisou e escreveu junto com quem abriu a PR", async () => {
    const { analysis, project } = await load();
    const { created, prompt } = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: mussa, reviewerUserId: mussa.id, coauthorUserId: mussa.id });
    await prompt;
    expect(created).toBe(true);
    expect(sendToTerminal.mock.calls[0]![1]).toContain("Co-authored-by: wellesley-mussolini <xerif.off@gmail.com>");
  });

  it("quem abriu a PR não é coautor dela: escolher o autor como coautor é recusado", async () => {
    const { analysis, registry, project } = await load();
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: mussa, reviewerUserId: mussa.id, coauthorUserId: albert.id }))
      .rejects.toThrow(/coautor_igual_autor/);
    expect(await registry.listCards(project.id)).toHaveLength(0);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("revisor sem trabalho no projeto ou coautor sem identidade git são recusados", async () => {
    const { analysis, registry, project, users, userGit } = await load();
    const outsider = (await users.createUser("kim", "supersecret1")).id;
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: outsider }))
      .rejects.toThrow(/pessoa_sem_acesso/);
    await userGit.setUserGit(mussa.id, { gitEmail: null });
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: mussa, reviewerUserId: mussa.id, coauthorUserId: mussa.id }))
      .rejects.toThrow(/coautor_sem_identidade/);
    expect(await registry.listCards(project.id)).toHaveLength(0);
  });

  it("PR com revisão de duas IAs em andamento é recusada: o push da análise mexeria no que está sendo revisado", async () => {
    const { analysis, registry, project } = await load();
    const store = await import("./store.js");
    const now = Date.now();
    await store.insertReview({
      id: "rev-1", cardId: "card-a", projectId: project.id, prNumber: 7, prUrl: pull(7).url, prBranch: "feat/pr-7", base: "dev",
      reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
      round: 1, phase: "reviewing", findings: [], log: [], nudges: 0, createdAt: now, updatedAt: now,
    });
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id })).rejects.toThrow(/revisao_ativa/);
    expect(await registry.listCards(project.id)).toHaveLength(0);
  });

  it("PR de fork, fechada, inexistente ou com branch que o vibehub não aceita é recusada sem criar card", async () => {
    const { analysis, registry, project } = await load();
    pulls.push(pull(9, { branch: "feat/ação-estoque" }));
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 8, requester: albert, reviewerUserId: mussa.id })).rejects.toThrow(/pr_fork/);
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 5, requester: albert, reviewerUserId: mussa.id })).rejects.toThrow(/pr_nao_aberta/);
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 99, requester: albert, reviewerUserId: mussa.id })).rejects.toThrow(/pr_nao_aberta/);
    await expect(analysis.startAnalysis({ projectId: project.id, prNumber: 9, requester: albert, reviewerUserId: mussa.id })).rejects.toThrow(/branch_invalida/);
    // only the PR asked for is read, never the whole list
    expect(listOpenPulls).not.toHaveBeenCalled();
    expect(readPull).toHaveBeenCalledWith(expect.any(String), "acme", "widgets", 9);
    expect(await registry.listCards(project.id)).toHaveLength(0);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });
});

describe("rodada nova da análise", () => {
  const ANALYSED_SHA = "a".repeat(40);
  const DELIVERED_SHA = "d".repeat(40);
  const everyDimension = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
  const openBlocking = {
    id: "f1", severity: "blocking" as const, title: "corrida no merge", problem: "p", fix: "x", dimension: "codeReview" as const,
    scope: "pr" as const, status: "open" as const, proof: { kind: "scenario" as const, ref: "a.ts:1" },
  };

  async function loadWithRound1Done(opts: {
    withCoauthor?: boolean; openedBeforeRounds?: boolean; findings?: typeof openBlocking[]; dimensions?: typeof everyDimension;
  } = {}) {
    const loaded = await load();
    const coauthor = opts.withCoauthor ? await loaded.person("cesar", "cesar-gh", "Cesar Canal", "cesar@example.com") : undefined;
    const card = opts.openedBeforeRounds
      ? await openAnalysisCardWithoutRoles(loaded)
      : await openAnalysisCard(loaded, coauthor?.id);
    const reportService = await import("./analysisReport.js");
    const round1 = { headSha: ANALYSED_SHA, summary: "s", refutedCount: 0, dimensions: opts.dimensions ?? everyDimension, findings: opts.findings ?? [] };
    await reportService.recordAnalysisReport(card.id, { ...round1, stage: "analysed" });
    await reportService.recordAnalysisReport(card.id, { ...round1, stage: "done", deliveredSha: DELIVERED_SHA });
    sendToTerminal.mockClear();
    return { ...loaded, card, store: await import("./analysisStore.js") };
  }

  async function openAnalysisCard(loaded: Awaited<ReturnType<typeof load>>, coauthorUserId?: string) {
    const started = await loaded.analysis.startAnalysis({
      projectId: loaded.project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id, ...(coauthorUserId ? { coauthorUserId } : {}),
    });
    await started.prompt;
    return started.card;
  }

  async function openAnalysisCardWithoutRoles({ registry, project }: Awaited<ReturnType<typeof load>>) {
    const card = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat/pr-7", title: "Análise PR #7" });
    await registry.recordCardPr(card.id, { number: 7, url: pull(7).url, base: "dev", branch: "feat/pr-7" });
    return card;
  }

  it("abrir a análise guarda o revisor e o coautor", async () => {
    const { analysis, project, person } = await load();
    const cesar = await person("cesar", "cesar-gh", "Cesar Canal", "cesar@example.com");
    const started = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id, coauthorUserId: cesar.id });
    await started.prompt;
    const store = await import("./analysisStore.js");
    expect(await store.getAnalysisRoles(started.card.id)).toEqual({ cardId: started.card.id, reviewerUserId: mussa.id, coauthorUserId: cesar.id });
  });

  it("pede a rodada 2 a partir do commit entregue pela 1, com os herdados no roteiro", async () => {
    const { analysis, card, store } = await loadWithRound1Done({ findings: [openBlocking] });
    const asked = await analysis.requestAnalysisRound(card.id, "albert");
    expect(asked.created).toBe(true);
    expect(asked.request).toMatchObject({ round: 2, sinceSha: DELIVERED_SHA, requestedBy: "albert" });
    expect((await store.getAnalysis(card.id))?.nextRound).toEqual(asked.request);
    expect(asked.prompt).toContain("rodada 2");
    expect(asked.prompt).toContain(`args "high ${DELIVERED_SHA}..HEAD --fix"`);
    expect(asked.prompt).toContain("r1-f1 · blocking · corrida no merge");
  });

  it("relatório antigo sem deliveredSha parte do commit analisado", async () => {
    const { analysis, card, store } = await loadWithRound1Done();
    const saved = (await store.getAnalysis(card.id))!;
    const { deliveredSha: _delivered, ...legacy } = saved;
    await store.saveAnalysis(card.id, () => ({ report: legacy, archiveCurrent: false }));
    expect((await analysis.requestAnalysisRound(card.id, "albert")).request.sinceSha).toBe(ANALYSED_SHA);
  });

  it("dimensão não conferida na rodada anterior faz a nova ler o PR inteiro", async () => {
    const { analysis, card } = await loadWithRound1Done({ dimensions: everyDimension.slice(1) });
    const asked = await analysis.requestAnalysisRound(card.id, "albert");
    expect(asked.request.sinceSha).toBeUndefined();
    expect(asked.prompt).not.toContain("sinceSha");
  });

  it.each([
    ["analise_concluida", async (ctx: Awaited<ReturnType<typeof loadWithRound1Done>>) => { await ctx.registry.updateCard(ctx.card.id, { column: "done" }); }],
    ["pr_nao_aberta", async () => { readPrState.mockResolvedValueOnce({ state: "MERGED", headSha: PR_HEAD_AFTER_ROUND_1, mergeable: "MERGEABLE" }); }],
    ["sem_commit_novo", async () => { readPrState.mockResolvedValueOnce({ state: "OPEN", headSha: DELIVERED_SHA, mergeable: "MERGEABLE" }); }],
    ["revisao_ativa", async (ctx: Awaited<ReturnType<typeof loadWithRound1Done>>) => {
      const now = Date.now();
      await (await import("./store.js")).insertReview({
        id: "rev-1", cardId: "card-a", projectId: ctx.project.id, prNumber: 7, prUrl: pull(7).url, prBranch: "feat/pr-7", base: "dev",
        reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
        round: 1, phase: "reviewing", findings: [], log: [], nudges: 0, createdAt: now, updatedAt: now,
      });
    }],
  ] as const)("recusa %s sem gravar pedido", async (code, arrange) => {
    const ctx = await loadWithRound1Done();
    await arrange(ctx);
    await expect(ctx.analysis.requestAnalysisRound(ctx.card.id, "albert")).rejects.toMatchObject({ code });
    expect((await ctx.store.getAnalysis(ctx.card.id))?.nextRound).toBeUndefined();
  });

  it("rodada em andamento (sem done) é recusada", async () => {
    const { analysis, registry, project } = await load();
    const started = await analysis.startAnalysis({ projectId: project.id, prNumber: 7, requester: albert, reviewerUserId: mussa.id });
    await started.prompt;
    await expect(analysis.requestAnalysisRound(started.card.id, "albert")).rejects.toMatchObject({ code: "rodada_em_andamento" });
    const plain = await registry.createCard({ projectId: project.id, title: "Login" });
    await expect(analysis.requestAnalysisRound(plain.id, "albert")).rejects.toMatchObject({ code: "nao_e_analise", status: 404 });
  });

  it("GitHub que não responde falha à vista e não grava pedido", async () => {
    const { analysis, card, store } = await loadWithRound1Done();
    readPrState.mockResolvedValueOnce(null);
    await expect(analysis.requestAnalysisRound(card.id, "albert")).rejects.toThrow(/estado do PR/);
    expect((await store.getAnalysis(card.id))?.nextRound).toBeUndefined();
  });

  it("chat (no meio do turno) e botão ao mesmo tempo abrem uma rodada só e nada é digitado por cima do card", async () => {
    const { analysis, card, registry, store } = await loadWithRound1Done();
    await registry.applyCardStatus(card.id, "working");
    const [fromChat, fromPanel] = await Promise.allSettled([
      analysis.requestAnalysisRound(card.id, "mussa"),
      analysis.requestAnalysisRoundFromPanel(card.id, "albert"),
    ]);
    expect(fromChat).toMatchObject({ status: "fulfilled", value: { created: true } });
    const panelOutcome = fromPanel.status === "fulfilled" ? fromPanel.value.delivered : (fromPanel.reason as { code: string }).code;
    expect([false, "card_working"]).toContain(panelOutcome);
    expect(sendToTerminal).not.toHaveBeenCalled();
    expect((await store.getAnalysis(card.id))?.nextRound?.round).toBe(2);
  });

  it("dois pedidos pelo chat ao mesmo tempo abrem uma rodada só", async () => {
    const { analysis, card } = await loadWithRound1Done();
    const asked = await Promise.all([analysis.requestAnalysisRound(card.id, "mussa"), analysis.requestAnalysisRound(card.id, "albert")]);
    expect(asked.filter((round) => round.created)).toHaveLength(1);
    expect(asked[0].request).toEqual(asked[1].request);
  });

  it("o painel entrega em nome do revisor guardado, com o coautor no roteiro", async () => {
    const { analysis, card, registry } = await loadWithRound1Done({ withCoauthor: true });
    const outcome = await analysis.requestAnalysisRoundFromPanel(card.id, "albert");
    expect(outcome.delivered).toBe(true);
    const [cardId, text, opts] = sendToTerminal.mock.calls[0]!;
    expect(cardId).toBe(card.id);
    expect(text).toContain("rodada 2");
    expect(text).toContain("Co-authored-by: Cesar Canal <cesar@example.com>");
    expect(opts).toMatchObject({ by: "analysis:mussa", viaNativeChat: true });
    expect((await registry.getCard(card.id))?.actorUserId).toBe(mussa.id);
  });

  it("segundo clique com o card parado entrega o roteiro de novo, sem outro pedido", async () => {
    const { analysis, card, store } = await loadWithRound1Done();
    const first = await analysis.requestAnalysisRoundFromPanel(card.id, "albert");
    const second = await analysis.requestAnalysisRoundFromPanel(card.id, "albert");
    expect(second.request).toEqual(first.request);
    expect(second.delivered).toBe(true);
    expect(sendToTerminal).toHaveBeenCalledTimes(2);
    expect((await store.getAnalysis(card.id))?.nextRound?.round).toBe(2);
  });

  it("com o card trabalhando, pedido novo é recusado e pedido existente volta sem digitar", async () => {
    const { analysis, card, registry, store } = await loadWithRound1Done();
    await registry.applyCardStatus(card.id, "working");
    await expect(analysis.requestAnalysisRoundFromPanel(card.id, "albert")).rejects.toMatchObject({ code: "card_working" });
    expect((await store.getAnalysis(card.id))?.nextRound).toBeUndefined();
    await analysis.requestAnalysisRound(card.id, "mussa");
    const pending = await analysis.requestAnalysisRoundFromPanel(card.id, "albert");
    expect(pending).toMatchObject({ delivered: false, request: { round: 2 } });
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("revisor que saiu do projeto: o painel recusa e nada é gravado", async () => {
    const { analysis, card, registry, store } = await loadWithRound1Done();
    await registry.removeSharesForUser(mussa.id);
    await expect(analysis.requestAnalysisRoundFromPanel(card.id, "albert")).rejects.toMatchObject({ code: "pessoa_sem_acesso" });
    expect((await store.getAnalysis(card.id))?.nextRound).toBeUndefined();
  });

  it("análise aberta antes das rodadas (sem papéis guardados): o botão recusa com sem_papeis e o chat ainda pede", async () => {
    const { analysis, card } = await loadWithRound1Done({ openedBeforeRounds: true });
    await expect(analysis.requestAnalysisRoundFromPanel(card.id, "albert")).rejects.toMatchObject({ code: "sem_papeis" });
    expect((await analysis.requestAnalysisRound(card.id, "mussa")).created).toBe(true);
  });

  it("coautor que perdeu a identidade git: a rodada é recusada antes de gravar o pedido", async () => {
    const { analysis, card, store, userGit, users } = await loadWithRound1Done({ withCoauthor: true });
    const cesar = (await users.listUsers()).find((user) => user.username === "cesar")!;
    await userGit.setUserGit(cesar.id, { gitEmail: null });
    await expect(analysis.requestAnalysisRoundFromPanel(card.id, "albert")).rejects.toThrow(/coautor_sem_identidade/);
    await expect(analysis.requestAnalysisRound(card.id, "mussa")).rejects.toThrow(/coautor_sem_identidade/);
    expect((await store.getAnalysis(card.id))?.nextRound).toBeUndefined();
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("entrega que falha apaga o pedido novo e devolve o erro", async () => {
    const { analysis, card, store } = await loadWithRound1Done();
    sendToTerminal.mockRejectedValueOnce(new Error("no agent running"));
    await expect(analysis.requestAnalysisRoundFromPanel(card.id, "albert")).rejects.toThrow(/no agent running/);
    expect((await store.getAnalysis(card.id))?.nextRound).toBeUndefined();
  });
});
