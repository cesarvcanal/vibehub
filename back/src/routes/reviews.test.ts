import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { SendOpts, SendResult } from "../services/maestro/maestro.js";
import type { DeliverOpts, DeliverResult } from "../services/maestro/deliver.js";
import type { FleetConversation } from "../services/sdk/workflowProbe.js";
import {
  ANALYSIS_DIMENSIONS, type AnalysisFinding, type AnalysisReport, type AnalysisSeverity,
} from "../services/review/analysisModel.js";

/**
 * PR REVIEW ROUTES — who may start, decide, retry, cancel and, above all, merge. The server, the board,
 * the shares and the reviews store are REAL; what goes out to the runner is mocked at the boundary:
 * `sendToTerminal` (typing into a card), `deliver` (git/gh) and applying the identity on the runner
 * (`reapplyCardIdentity`). `recordCardActor` is the real one: it is what says whether the reviewer becomes
 * their card's actor in the relay. The merge does not touch the actor: it carries the merger's connection.
 *
 * Each test starts a server and runs scrypt on several passwords: the budget is generous on purpose.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let dir = "";
let app: FastifyInstance;

const runScript = vi.fn<(script: string, opts?: unknown) => Promise<{ stdout: string; stderr: string }>>(async () => ({ stdout: "[]", stderr: "" }));

const send = vi.fn(async (cardId: string, _text: string, opts: SendOpts = {}): Promise<SendResult> => {
  await opts.beforeDeliver?.();
  return { sent: true, cardId, title: "", project: "" };
});
/** The author card's actor at the instant the deliver ran (the merge's token comes from it). */
let actorAtDeliver: string | undefined;
let deliverResult: DeliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
/** The PR on GitHub, as `readPrState` would read it (null = a read that failed). */
let prState: { state: "OPEN" | "MERGED" | "CLOSED"; headSha: string } | null = null;
const readPrState = vi.fn(async () => prState);
const afterPrMerged = vi.fn(async () => "deleted" as const);
/** The merge gate on the approved commit (run when the review becomes ready). */
const mergeGateVerdict: { answer: { passed: boolean; output: string; noVerifyScript?: true } } = { answer: { passed: true, output: "" } };
const gateAtCommit = vi.fn<(cardId: string, prUrl: string, sha: string, base: string) => Promise<typeof mergeGateVerdict.answer>>(async () => mergeGateVerdict.answer);
const fleetConversation = { answer: null as FleetConversation | null };
const readFleetConversation = vi.fn<(transcriptDir: string, runId?: string) => Promise<FleetConversation | null>>(async () => fleetConversation.answer);
const deliver = vi.fn(async (cardId: string, _opts: DeliverOpts = {}): Promise<DeliverResult> => {
  actorAtDeliver = (await (await import("../services/board/registry.js")).getCard(cardId))?.actorUserId;
  return deliverResult;
});

async function boot(): Promise<FastifyInstance> {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "";
  env.config.sessionSecret = "";
  env.config.insecureCookies = true;
  vi.doMock("../runtime/runner.js", () => ({
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "runner-token"),
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true,
      container: "vibehub-runner", host: "this machine",
    })),
  }));
  vi.doMock("../runtime/host.js", async () => ({
    ...(await vi.importActual<typeof import("../runtime/host.js")>("../runtime/host.js")),
    hostExecutor: () => ({ kind: "local", label: "test", runScript, ptyCommand: vi.fn() }),
  }));
  vi.doMock("../services/board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../services/board/workspace.js")>("../services/board/workspace.js")),
    prepareCard: vi.fn(async () => undefined),
    openCard: vi.fn(async () => undefined),
    resumeCard: vi.fn(async () => undefined),
    applySessionChange: vi.fn(async () => null),
    killCardSession: vi.fn(async () => undefined),
    reapplyCardIdentity: vi.fn(async () => true),
  }));
  vi.doMock("../services/maestro/maestro.js", async () => ({
    ...(await vi.importActual<typeof import("../services/maestro/maestro.js")>("../services/maestro/maestro.js")),
    sendToTerminal: send,
  }));
  vi.doMock("../services/sdk/workflow.js", async () => ({
    ...(await vi.importActual<typeof import("../services/sdk/workflow.js")>("../services/sdk/workflow.js")),
    readFleetConversation,
  }));
  vi.doMock("../services/maestro/deliver.js", async () => {
    const actual = await vi.importActual<typeof import("../services/maestro/deliver.js")>("../services/maestro/deliver.js");
    return {
      ...actual,
      deliver,
      gateAtCommit,
      readPrState,
      deliverService: { ...actual.deliverService, afterPrMerged },
      setPrPeople: vi.fn(async () => ({})),
    };
  });
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

const registry = async () => await import("../services/board/registry.js");
const orchestrator = async () => await import("../services/review/orchestrator.js");
const store = async () => await import("../services/review/store.js");

function cookieOf(res: { cookies: { name: string; value: string }[] }): string {
  return `vibehub_session=${res.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
}

const PR = { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "dev", branch: "card/login-ab12" };
const SHA1 = "a".repeat(40);
const BLOCKER = {
  severity: "blocking" as const, title: "token vaza no log", proof: { kind: "failing_test" as const, ref: "src/auth.test.ts:12" },
};

interface Person { id: string; cookie: string }
interface World {
  owner: Person;
  autor: Person;
  revisor: Person;
  merger: Person;
  leitor: Person;
  outro: Person;
  projectId: string;
  cardId: string;
  /** GitHub connections: the project's and the merger's own. */
  gh: { project: string; merger: string };
}

/**
 * The owner, a project with the author's card (with PR #7 recorded) and five members:
 *  - author: `work` on the card; reviewer and merger: `work` on the project; reader: `view` on the card; other: nothing.
 *  - the reviewer has their own Claude account (`mussa`); the others do not.
 *  - the project has the org's GitHub connection; the merger and the reviewer have their own (the reviewer
 *    publishes the PR reviews on their account); nobody else has their own connection.
 */
async function world(): Promise<World> {
  const ownerRes = await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "cesar", password: "supersecret" },
  });
  const owner = { id: ownerRes.json().user?.id as string, cookie: cookieOf(ownerRes) };
  const people: Record<string, Person> = {};
  for (const name of ["autor", "revisor", "merger", "leitor", "outro"]) {
    const created = await app.inject({
      method: "POST", url: "/api/users", headers: { cookie: owner.cookie },
      payload: { username: name, password: "supersecret", role: "member" },
    });
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: name, password: "supersecret" } });
    people[name] = { id: created.json().user.id as string, cookie: cookieOf(login) };
  }
  if (!owner.id) owner.id = (await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: owner.cookie } })).json().user.id;
  await app.inject({ method: "POST", url: "/api/accounts", headers: { cookie: owner.cookie }, payload: { name: "Mussa" } });
  await app.inject({
    method: "PATCH", url: `/api/users/${people.revisor!.id}`, headers: { cookie: owner.cookie }, payload: { claudeAccountSlug: "mussa" },
  });
  const projectId = (await app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: owner.cookie }, payload: { name: "widgets" },
  })).json().project.id as string;
  const cardId = (await app.inject({
    method: "POST", url: "/api/cards", headers: { cookie: owner.cookie }, payload: { projectId, title: "Login" },
  })).json().card.id as string;
  const share = async (path: string, id: string, who: Person, level: string) => {
    const res = await app.inject({
      method: "POST", url: `/api/${path}/${id}/shares`, headers: { cookie: owner.cookie }, payload: { userId: who.id, level },
    });
    expect(res.statusCode).toBe(200);
  };
  await share("cards", cardId, people.autor!, "work");
  for (const projectWorker of [people.revisor!, people.merger!]) {
    await share("projects", projectId, projectWorker, "work");
    await share("cards", cardId, projectWorker, "work");
  }
  await share("cards", cardId, people.leitor!, "view");
  const reg = await registry();
  await reg.recordCardPr(cardId, PR);
  const org = await reg.addGithubConnection({ label: "org", login: "acme-bot" });
  const mine = await reg.addGithubConnection({ label: "merger", login: "merger-gh" });
  const reviewerGh = await reg.addGithubConnection({ label: "revisor", login: "revisor-gh" });
  await reg.updateProject(projectId, { githubConnectionId: org.id });
  await (await import("../auth/userGit.js")).setUserGit(people.merger!.id, { githubConnectionId: mine.id });
  await (await import("../auth/userGit.js")).setUserGit(people.revisor!.id, { githubConnectionId: reviewerGh.id });
  return {
    owner, autor: people.autor!, revisor: people.revisor!, merger: people.merger!, leitor: people.leitor!, outro: people.outro!,
    projectId, cardId, gh: { project: org.id, merger: mine.id },
  };
}

/** The body of "Pedir revisão" with the usual roles (author fixes, reviewer reviews, merger merges). */
const roles = (w: World, over: Record<string, unknown> = {}) => ({
  prNumber: 7, reviewerUserId: w.revisor.id, authorUserId: w.autor.id, mergerUserId: w.merger.id, ...over,
});

async function startReview(w: World, as: Person = w.autor, over: Record<string, unknown> = {}) {
  return await app.inject({
    method: "POST", url: `/api/cards/${w.cardId}/review`, headers: { cookie: as.cookie }, payload: roles(w, over),
  });
}

/**
 * An open suggestion: leaves the review in `ready` without the automatic merge (which only goes out with
 * NOTHING standing), so the button tests exercise the button.
 */
const OPEN_SUGGESTION = [{ severity: "suggestion" as const, title: "nome confuso" }];

/** A review started and taken to `ready` (round 1 with no blocking finding, SHA1 reviewed, merge by button). */
async function readyReview(w: World) {
  const started = await startReview(w);
  expect(started.statusCode).toBe(200);
  const review = started.json().review as { id: string; reviewerCardId: string };
  const ready = await (await orchestrator()).submitReviewerRound(review.reviewerCardId, {
    round: 1, findings: OPEN_SUGGESTION, headSha: SHA1, summary: "nada bloqueia",
  });
  expect(ready.phase).toBe("ready");
  // the merge gate runs in the background as soon as it is ready: the delivered review already has the verdict
  await vi.waitFor(async () => expect((await (await store()).getReview(ready.id))?.mergeGate?.state).toMatch(/passed|failed/));
  send.mockClear();
  return (await (await store()).getReview(ready.id))!;
}

const merge = async (reviewId: string, as: Person) =>
  await app.inject({ method: "POST", url: `/api/reviews/${reviewId}/merge`, headers: { cookie: as.cookie } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-review-routes-"));
  send.mockClear();
  runScript.mockReset();
  runScript.mockResolvedValue({ stdout: "[]", stderr: "" });
  deliver.mockClear();
  gateAtCommit.mockClear();
  mergeGateVerdict.answer = { passed: true, output: "" };
  readPrState.mockClear();
  afterPrMerged.mockClear();
  prState = null;
  actorAtDeliver = undefined;
  deliverResult = { prUrl: PR.url, merged: true, reason: "merged", branch: "dev", cardBranch: PR.branch };
  app = await boot();
});
afterEach(async () => {
  await app?.close();
  for (const m of [
    "../runtime/runner.js", "../services/board/workspace.js", "../services/maestro/maestro.js", "../services/maestro/deliver.js",
  ]) vi.doUnmock(m);
  // Closing a review sends the reviewer's card to done, and its "completed" is recorded in a
  // microtask: one of those writes may arrive together with the rm.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("iniciar a revisão", () => {
  it("quem tem work no card inicia: cria a revisão e o card do revisor recebe a rodada 1", async () => {
    const w = await world();
    const res = await startReview(w);
    expect(res.statusCode).toBe(200);
    const review = res.json().review;
    expect(review).toMatchObject({
      cardId: w.cardId, prNumber: 7, base: "dev", phase: "reviewing", round: 1,
      reviewerUserId: w.revisor.id, authorUserId: w.autor.id, mergerUserId: w.merger.id,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    // GET devolve a ativa
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.leitor.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.json().review.id).toBe(review.id);
  });

  it("revisor igual ao autor é recusado", async () => {
    const w = await world();
    const res = await startReview(w, w.autor, { reviewerUserId: w.autor.id });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/revisor_igual_autor/);
    expect(send).not.toHaveBeenCalled();
  });

  it("card sem PR é recusado", async () => {
    const w = await world();
    const res = await startReview(w, w.autor, { prNumber: 99 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/sem_pr/);
  });

  it("PR mergeado não pode ser revisado", async () => {
    const w = await world();
    await (await registry()).markCardPrMerged(w.cardId, "dev", 7, Date.now());
    const res = await startReview(w);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^pr_mergeado/);
    expect(send).not.toHaveBeenCalled();
  });

  it("segunda revisão ativa no mesmo PR é recusada", async () => {
    const w = await world();
    expect((await startReview(w)).statusCode).toBe(200);
    const again = await startReview(w, w.owner);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toMatch(/revisao_ativa/);
  });

  it("revisor sem conta Claude própria é recusado", async () => {
    const w = await world();
    const res = await startReview(w, w.autor, { reviewerUserId: w.merger.id, mergerUserId: w.revisor.id });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/revisor_sem_conta/);
  });

  it("revisor vinculado à conta embutida ('default') revisa, e o card dele roda nela", async () => {
    const w = await world();
    await app.inject({
      method: "PATCH", url: `/api/users/${w.merger.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "default" },
    });
    const res = await startReview(w, w.autor, { reviewerUserId: w.merger.id, mergerUserId: w.revisor.id });
    expect(res.statusCode).toBe(200);
    const reviewerCard = await (await registry()).getCard(res.json().review.reviewerCardId);
    // the built-in account is the absence of a slug on the card, like that of a card created by someone on "default"
    expect(reviewerCard).toMatchObject({ reviewOf: w.cardId });
    expect(reviewerCard?.accountSlug).toBeUndefined();
  });

  it("revisor sem conexão GitHub própria é recusado (os reviews do PR sairiam na conta de outra pessoa)", async () => {
    const w = await world();
    await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner.cookie }, payload: { userId: w.outro.id, level: "work" },
    });
    await app.inject({
      method: "PATCH", url: `/api/users/${w.outro.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "mussa" },
    });
    const userGit = await import("../auth/userGit.js");
    for (const githubConnectionId of [undefined, "conexao-que-sumiu"]) {
      if (githubConnectionId) await userGit.setUserGit(w.outro.id, { githubConnectionId });
      const res = await startReview(w, w.autor, { reviewerUserId: w.outro.id });
      expect({ githubConnectionId, status: res.statusCode }).toEqual({ githubConnectionId, status: 400 });
      expect(res.json().error).toMatch(/^revisor_sem_github/);
    }
    // nothing started: no reviewer card, no review, no round 1
    expect(send).not.toHaveBeenCalled();
    expect(await (await store()).activeReviewFor(w.cardId)).toBeUndefined();
    expect((await (await registry()).listAllCards()).filter((c) => c.reviewOf)).toEqual([]);
  });

  it("owner revisor sem conexão GitHub própria usa a do projeto, como no merge", async () => {
    const w = await world();
    await app.inject({
      method: "PATCH", url: `/api/users/${w.owner.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "mussa" },
    });
    const res = await startReview(w, w.autor, { reviewerUserId: w.owner.id });
    expect(res.statusCode).toBe(200);
    expect(res.json().review.reviewerUserId).toBe(w.owner.id);
  });

  it("member sem work recebe 403", async () => {
    const w = await world();
    const res = await startReview(w, w.leitor);
    expect(res.statusCode).toBe(403);
    // and whoever cannot see the card does not even know it exists
    expect((await startReview(w, w.outro)).statusCode).toBe(404);
    expect(send).not.toHaveBeenCalled();
    expect(await (await store()).activeReviewFor(w.cardId)).toBeUndefined();
  });

  it("autor ou merger só com view é recusado", async () => {
    const w = await world();
    for (const over of [{ authorUserId: w.leitor.id }, { mergerUserId: w.leitor.id }]) {
      const res = await startReview(w, w.autor, over);
      expect({ over, status: res.statusCode }).toEqual({ over, status: 400 });
      expect(res.json().error).toMatch(/papel_sem_work/);
    }
    expect(send).not.toHaveBeenCalled();
    expect(await (await store()).activeReviewFor(w.cardId)).toBeUndefined();
  });

  it("revisor com share só no card do autor é o dono do card do revisor e vira ator dele", async () => {
    const w = await world();
    // "outro" now reaches only the author's card (view), with their own Claude account
    const share = await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner.cookie }, payload: { userId: w.outro.id, level: "view" },
    });
    expect(share.statusCode).toBe(200);
    await app.inject({
      method: "PATCH", url: `/api/users/${w.outro.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "mussa" },
    });
    const gh = await (await registry()).addGithubConnection({ label: "outro", login: "outro-gh" });
    await (await import("../auth/userGit.js")).setUserGit(w.outro.id, { githubConnectionId: gh.id });
    const res = await startReview(w, w.autor, { reviewerUserId: w.outro.id });
    expect(res.statusCode).toBe(200);
    const reviewerCardId = res.json().review.reviewerCardId as string;
    const reg = await registry();
    expect((await reg.getCard(reviewerCardId))?.ownerUserId).toBe(w.outro.id);
    expect(await reg.sharesForTarget("card", reviewerCardId)).toEqual([]);
    // round 1 went out with the reviewer as their card's actor (gh pr review goes on their account)
    expect(send).toHaveBeenCalledTimes(1);
    expect((await reg.getCard(reviewerCardId))?.actorUserId).toBe(w.outro.id);
    // and they see the reviewer's card (opening its session from the panel)
    expect((await app.inject({ method: "GET", url: `/api/cards/${reviewerCardId}`, headers: { cookie: w.outro.cookie } })).statusCode)
      .toBe(200);
  });

  it("papel faltando, PR inválido ou pessoa sem acesso ao card é 400", async () => {
    const w = await world();
    for (const over of [
      { prNumber: "7a" }, { prNumber: 0 }, { mergerUserId: "" }, { reviewerUserId: undefined },
      { mergerUserId: w.outro.id }, { coauthorUserId: w.outro.id }, { authorUserId: "nao-existe" },
    ]) {
      const res = await startReview(w, w.autor, over);
      expect({ over, status: res.statusCode }).toEqual({ over, status: 400 });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("GET da revisão: null sem revisão; depois de cancelada, devolve a última", async () => {
    const w = await world();
    const none = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(none.json()).toEqual({ review: null });
    const id = (await startReview(w)).json().review.id as string;
    await app.inject({ method: "POST", url: `/api/reviews/${id}/cancel`, headers: { cookie: w.autor.cookie } });
    const last = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(last.json().review).toMatchObject({ id, phase: "cancelled" });
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.outro.cookie } })).statusCode)
      .toBe(404);
  });
});

/**
 * THE REVIEW ASKED FOR BY THE CARD'S AI (`vibehub_review_start`): the person said in the chat who reviews,
 * who is co-author and that it may merge, and still had to open "Pedir revisão" and pick everything again
 * (production, 2026-11-06). Now the AI asks on behalf of whoever gave the order (the card's actor), with the
 * SAME checks as the route and the dialog's defaults for what was not said.
 */
describe("iniciar a revisão pela IA do card (vibehub_review_start)", () => {
  const byAgent = async () => (await import("../services/review/start.js")).startReviewByAgent;
  const actor = async (cardId: string, userId: string) => await (await registry()).stampCardActor(cardId, userId);

  it("os papéis ditos no chat, por nome: revisor e coautor; quem corrige e quem mergeia saem dos padrões", async () => {
    const w = await world();
    await actor(w.cardId, w.autor.id);
    await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner.cookie }, payload: { userId: w.outro.id, level: "view" },
    });
    // the order came from the merger ("pede revisão pro revisor, coautor o outro, e mergeia quando estiver ok")
    await actor(w.cardId, w.merger.id);
    const review = await (await byAgent())(w.cardId, { reviewer: "REVISOR", coauthor: "@outro" });
    expect(review).toMatchObject({
      prNumber: 7, phase: "reviewing", reviewerUserId: w.revisor.id, coauthorUserId: w.outro.id,
      // without `merger`: whoever gave the order; without `author`: whoever works the card now (the same as the dialog)
      mergerUserId: w.merger.id, authorUserId: w.merger.id,
    });
    expect(send).toHaveBeenCalled(); // round 1 went out to the reviewer, as through the button
    expect((await (await store()).activeReviewFor(w.cardId))?.id).toBe(review.id);
  });

  it("autor e merger explícitos valem; o merge automático segue sendo o de sempre (em nome do merger)", async () => {
    const w = await world();
    await actor(w.cardId, w.autor.id);
    const review = await (await byAgent())(w.cardId, { reviewer: "revisor", author: "autor", merger: "merger", pr: 7 });
    expect(review).toMatchObject({ authorUserId: w.autor.id, mergerUserId: w.merger.id, reviewerUserId: w.revisor.id });
  });

  it("recusa com código, sem abrir nada: pessoa desconhecida, sem ordem, PR que não existe, papel sem work", async () => {
    const w = await world();
    const start = await byAgent();
    await expect(start(w.cardId, { reviewer: "revisor" })).rejects.toThrow(/^sem_ordem/);
    await actor(w.cardId, w.autor.id);
    await expect(start(w.cardId, { reviewer: "fulano" })).rejects.toThrow(/^pessoa_desconhecida: revisor "fulano".*revisor/);
    await expect(start(w.cardId, { reviewer: "revisor", pr: 99 })).rejects.toThrow(/^sem_pr: .*#7/);
    await expect(start(w.cardId, { reviewer: "revisor", merger: "leitor" })).rejects.toThrow(/^papel_sem_work/);
    await expect(start(w.cardId, { reviewer: "autor" })).rejects.toThrow(/^revisor_igual_autor/);
    expect(send).not.toHaveBeenCalled();
    expect(await (await store()).activeReviewFor(w.cardId)).toBeUndefined();
    expect((await (await registry()).listAllCards()).filter((c) => c.reviewOf)).toEqual([]);
  });

  it("'terminando pode mergear e concluir o card': a ordem de quem mergeia fica gravada na revisão", async () => {
    const w = await world();
    await actor(w.cardId, w.merger.id);
    const review = await (await byAgent())(w.cardId, {
      reviewer: "revisor", author: "autor", mergeWhenReady: true, concludeWhenMerged: true,
    });
    expect(review).toMatchObject({ mergerUserId: w.merger.id, mergeAuthorized: true, concludeCardIds: [w.cardId] });
    expect(review.log.some((e) => /merge autorizado/i.test(e.text))).toBe(true);
  });

  it("só quem mergeia autoriza o próprio merge: a ordem de outra pessoa é recusada, sem abrir nada", async () => {
    const w = await world();
    await actor(w.cardId, w.autor.id);
    await expect((await byAgent())(w.cardId, { reviewer: "revisor", author: "autor", merger: "merger", mergeWhenReady: true }))
      .rejects.toThrow(/^merge_autorizado_de_outro/);
    await expect((await byAgent())(w.cardId, { reviewer: "revisor", author: "autor", merger: "merger", concludeWhenMerged: true }))
      .rejects.toThrow(/^merge_autorizado_de_outro/);
    expect(send).not.toHaveBeenCalled();
    expect(await (await store()).activeReviewFor(w.cardId)).toBeUndefined();
  });

  it("revisão com 'concluir o card' mergeada: o card do autor vai para done", async () => {
    const w = await world();
    await actor(w.cardId, w.merger.id);
    const review = await (await byAgent())(w.cardId, { reviewer: "revisor", author: "autor", concludeWhenMerged: true });
    await (await orchestrator()).markReviewMerged(review.id, "merger");
    expect((await (await registry()).getCard(w.cardId))?.column).toBe("done");
  });

  for (const [how, opts] of [
    ["pelo botão", {}], ["sozinha (merge automático)", { auto: true }], ["fora do painel", { outsidePanel: { headSha: "abc1234def" } }],
  ] as const) {
    it(`caso real (PR #301): "mergeia e conclui" dado ao card com a revisão JÁ em andamento — mergeada ${how}, o card vai para done`, async () => {
      const w = await world();
      await actor(w.cardId, w.merger.id);
      const review = await (await byAgent())(w.cardId, { reviewer: "revisor", author: "autor" });
      expect(review.concludeCardIds).toBeUndefined();
      deliverResult = { prUrl: PR.url, merged: false, reason: "pushed", branch: "dev", cardBranch: PR.branch };
      const { deliverCard } = await import("../services/review/deliverCard.js");
      const out = await deliverCard(w.cardId, { authorized: true, from: w.cardId, concludeWhenMerged: true });
      expect(out).toMatchObject({ reason: "review_active" });
      await (await orchestrator()).markReviewMerged(review.id, "merger", opts);
      expect((await (await registry()).getCard(w.cardId))?.column).toBe("done");
    });
  }

  it("revisão gravada antes deste campo (concludeWhenMerged legado): mergeada, o card que deu a ordem ainda vai para done", async () => {
    const w = await world();
    await actor(w.cardId, w.merger.id);
    const review = await (await byAgent())(w.cardId, { reviewer: "revisor", author: "autor" });
    await (await store()).mutateReview(review.id, (r) => { (r as { concludeWhenMerged?: boolean }).concludeWhenMerged = true; });
    await (await orchestrator()).markReviewMerged(review.id, "merger");
    expect((await (await registry()).getCard(w.cardId))?.column).toBe("done");
  });

  it("resposta das tools em ready diz o motivo real de o merge não sair sozinho", async () => {
    const { reviewToolAnswer } = await orchestrator();
    const base = {
      id: "r", cardId: "c", projectId: "p", prNumber: 7, prUrl: "u", prBranch: "b", base: "main",
      reviewerUserId: "a", authorUserId: "b", mergerUserId: "c", reviewerCardId: "rc", round: 1,
      phase: "ready" as const, reviewedSha: "a".repeat(40), log: [], nudges: 0, createdAt: 0, updatedAt: 0,
      findings: [{ id: "f1", severity: "suggestion" as const, title: "t", status: "open" as const, introducedInRound: 1 }],
    };
    expect(reviewToolAnswer({ ...base, mergeAuthorized: true, approvePending: true }, "author", 1).next).toMatch(/Approve/);
    expect(reviewToolAnswer({ ...base, mergeAuthorized: true, approvePending: true }, "author", 1).next).not.toMatch(/sugestão/);
    expect(reviewToolAnswer({ ...base, autoMergeFailedRound: 1, findings: [] }, "author", 1).next).toMatch(/merge automático falhou/);
    expect(reviewToolAnswer(base, "author", 1).next).toMatch(/sugestão em aberto/);
    expect(reviewToolAnswer({ ...base, mergeAuthorized: true }, "author", 1).next).toMatch(/mergeia sozinho/);
  });

  it("revisão sem a ordem de concluir, mergeada: o card do autor fica onde está", async () => {
    const w = await world();
    await actor(w.cardId, w.merger.id);
    const plain = await (await byAgent())(w.cardId, { reviewer: "revisor", author: "autor" });
    const before = (await (await registry()).getCard(w.cardId))?.column;
    await (await orchestrator()).markReviewMerged(plain.id, "merger");
    expect(before).not.toBe("done");
    expect((await (await registry()).getCard(w.cardId))?.column).toBe(before);
  });

  it("quem deu a ordem sem work no card não pede revisão em nome de ninguém", async () => {
    const w = await world();
    await actor(w.cardId, w.leitor.id);
    await expect((await byAgent())(w.cardId, { reviewer: "revisor", author: "autor", merger: "merger" }))
      .rejects.toThrow(/^pessoa_sem_acesso: leitor/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("PRs anexados: uma revisão por PR, acompanhada do card que anexou", () => {
  const attached = (n: number) => ({
    number: n, url: `https://github.com/acme/widgets/pull/${n}`, base: "dev", branch: `feat/pr-${n}`, author: "albert-gh", title: `PR ${n}`,
  });

  async function hub() {
    const w = await world();
    await app.inject({ method: "POST", url: "/api/accounts", headers: { cookie: w.owner.cookie }, payload: { name: "Albert" } });
    await app.inject({
      method: "PATCH", url: `/api/users/${w.autor.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "albert" },
    });
    await (await registry()).attachCardPrs(w.cardId, [attached(599), attached(600)]);
    return w;
  }
  const read = async (w: World, query: string) =>
    await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review${query}`, headers: { cookie: w.leitor.cookie } });

  it("iniciar um PR anexado cria a revisão no card de correção; ?pr=N lê a dele do card que anexou", async () => {
    const w = await hub();
    const res = await startReview(w, w.autor, { prNumber: 599 });
    expect(res.statusCode).toBe(200);
    const review = res.json().review;
    expect(review).toMatchObject({ prNumber: 599, hubCardId: w.cardId });
    expect(review.cardId).not.toBe(w.cardId);

    expect((await read(w, "?pr=599")).json().review).toMatchObject({ id: review.id, prNumber: 599 });
    expect((await read(w, "?pr=600")).json()).toEqual({ review: null });
    expect((await read(w, "?pr=abc")).statusCode).toBe(400);
    expect((await read(w, "?pr=0")).statusCode).toBe(400);
    // without `pr`, the usual: the card's review as author (this card is not the author of any)
    expect((await read(w, "")).json()).toEqual({ review: null });
  });

  it("'concluir o card' num PR anexado conclui o card que deu a ordem (o que anexou), não o de correção", async () => {
    const w = await hub();
    const review = await (await orchestrator()).startReview({
      cardId: w.cardId, prNumber: 599, reviewerUserId: w.revisor.id, authorUserId: w.autor.id, mergerUserId: w.merger.id,
      orders: { concludeWhenMerged: true }, by: "merger",
    });
    expect(review.hubCardId).toBe(w.cardId);
    const fixColumn = (await (await registry()).getCard(review.cardId))?.column;
    await (await orchestrator()).markReviewMerged(review.id, "merger");
    expect((await (await registry()).getCard(w.cardId))?.column).toBe("done");
    expect((await (await registry()).getCard(review.cardId))?.column).toBe(fixColumn);
  });

  it("PR anexado: 'mergeia e conclui' dado no card de CORREÇÃO conclui ele, não o card que anexou", async () => {
    const w = await hub();
    const review = await (await orchestrator()).startReview({
      cardId: w.cardId, prNumber: 599, reviewerUserId: w.revisor.id, authorUserId: w.autor.id, mergerUserId: w.merger.id, by: "merger",
    });
    expect(review.cardId).not.toBe(w.cardId);
    await (await registry()).stampCardActor(review.cardId, w.merger.id);
    deliverResult = { prUrl: attached(599).url, merged: false, reason: "pushed", branch: "dev", cardBranch: attached(599).branch };
    const { deliverCard } = await import("../services/review/deliverCard.js");
    await deliverCard(review.cardId, { authorized: true, from: review.cardId, concludeWhenMerged: true });
    const hubColumn = (await (await registry()).getCard(w.cardId))?.column;
    await (await orchestrator()).markReviewMerged(review.id, "merger");
    expect((await (await registry()).getCard(review.cardId))?.column).toBe("done");
    expect((await (await registry()).getCard(w.cardId))?.column).toBe(hubColumn);
  });

  it("o card que anexou carrega a revisão mais recente e uma por PR", async () => {
    const w = await hub();
    const a = (await startReview(w, w.autor, { prNumber: 599 })).json().review;
    const b = (await startReview(w, w.autor, { prNumber: 600 })).json().review;
    const card = (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}`, headers: { cookie: w.leitor.cookie } })).json().card;
    expect(card.review).toMatchObject({ id: b.id, prNumber: 600 });
    expect(card.reviews.map((r: { id: string }) => r.id).sort()).toEqual([a.id, b.id].sort());
    // and the fix card, as author, has its own
    const fix = (await app.inject({ method: "GET", url: `/api/cards/${a.cardId}`, headers: { cookie: w.owner.cookie } })).json().card;
    expect(fix.review).toMatchObject({ id: a.id, prNumber: 599 });
    expect(fix.reviews).toBeUndefined();
  });

  it("autor vinculado à conta embutida ('default') num PR anexado ganha o card de correção nela", async () => {
    const w = await world();
    await app.inject({
      method: "PATCH", url: `/api/users/${w.autor.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "default" },
    });
    await (await registry()).attachCardPrs(w.cardId, [attached(599)]);
    const res = await startReview(w, w.autor, { prNumber: 599 });
    expect(res.statusCode).toBe(200);
    const review = res.json().review;
    expect(review).toMatchObject({ prNumber: 599, hubCardId: w.cardId });
    const fix = await (await registry()).getCard(review.cardId);
    expect(fix).toMatchObject({ branch: "feat/pr-599" });
    expect(fix?.accountSlug).toBeUndefined();
    // the reviewer stays on the account with their name
    expect((await (await registry()).getCard(review.reviewerCardId))?.accountSlug).toBe("mussa");
  });

  it("autor sem conta Claude própria num PR anexado é recusado com autor_sem_conta", async () => {
    const w = await world();
    await (await registry()).attachCardPrs(w.cardId, [attached(599)]);
    const res = await startReview(w, w.autor, { prNumber: 599 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/autor_sem_conta/);
  });
});

describe("o card do revisor é do revisor", () => {
  async function startedReview() {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    return { w, review };
  }
  const readPhase = async (w: World) =>
    (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.leitor.cookie } })).json().review.phase as string;

  it("quem corrige não abre, não digita, não compartilha nem apaga o card do revisor no meio da revisão", async () => {
    const { w, review } = await startedReview();
    const asAuthor = { cookie: w.autor.cookie };
    const cardUrl = `/api/cards/${review.reviewerCardId}`;

    const attempts = await Promise.all([
      app.inject({ method: "GET", url: cardUrl, headers: asAuthor }),
      app.inject({ method: "PATCH", url: cardUrl, headers: asAuthor, payload: { title: "tomado" } }),
      app.inject({ method: "POST", url: `${cardUrl}/shares`, headers: asAuthor, payload: { userId: w.leitor.id, level: "work" } }),
      app.inject({ method: "DELETE", url: cardUrl, headers: asAuthor }),
    ]);

    expect(attempts.map((attempt) => attempt.statusCode)).toEqual([404, 404, 404, 404]);
    await expect(app.injectWS(`${cardUrl}/terminal`, { headers: asAuthor })).rejects.toThrow(/404/);
    await expect(app.injectWS(`${cardUrl}/chat`, { headers: asAuthor })).rejects.toThrow(/404/);
    expect(await (await registry()).getCard(review.reviewerCardId)).toMatchObject({ title: expect.stringContaining("Revisão PR #7") });
    expect(await readPhase(w)).toBe("reviewing");
  });

  it("o revisor apaga o próprio card no meio da revisão, e a revisão é cancelada", async () => {
    const { w, review } = await startedReview();

    const deleted = await app.inject({ method: "DELETE", url: `/api/cards/${review.reviewerCardId}`, headers: { cookie: w.revisor.cookie } });

    expect(deleted.statusCode).toBe(200);
    expect(await readPhase(w)).toBe("cancelled");
  });
});

describe("PR anexado cuja branch é trabalhada pelo card de outra pessoa", () => {
  const BRANCH = "feat/pr-599";
  const ATTACHED_PR = { number: 599, url: "https://github.com/acme/widgets/pull/599", base: "dev", branch: BRANCH, author: "outro-gh", title: "PR 599" };

  async function attachedToBranchOfAnotherCard(ownerOfBranchCard: "outro" | "autor" = "outro") {
    const w = await world();
    const reg = await registry();
    const branchCard = await reg.createCard({ projectId: w.projectId, title: "de outra pessoa" }, { branch: BRANCH }, { ownerUserId: w[ownerOfBranchCard].id });
    await reg.attachCardPrs(w.cardId, [ATTACHED_PR]);
    return { w, reg, branchCard };
  }

  it("quem não alcança esse card não consegue a revisão, e ninguém ganha acesso a ele", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();
    const cardsBefore = (await reg.listCards(w.projectId)).length;

    const res = await startReview(w, w.autor, { prNumber: 599 });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^branch_em_outro_card/);
    expect(res.json().error).not.toContain(branchCard.id);
    expect(res.json().error).not.toContain(branchCard.title);
    expect(await reg.sharesForTarget("card", branchCard.id)).toEqual([]);
    expect((await reg.listCards(w.projectId)).length).toBe(cardsBefore);
    expect(send).not.toHaveBeenCalled();
  });

  it("quem só lê esse card também não consegue a revisão", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();
    await reg.shareWith({ kind: "card", targetId: branchCard.id, userId: w.autor.id, level: "view" });

    const res = await startReview(w, w.autor, { prNumber: 599 });

    expect(res.statusCode).toBe(400);
    expect(await reg.sharesForTarget("card", branchCard.id)).toEqual([expect.objectContaining({ userId: w.autor.id, level: "view" })]);
  });

  const peopleWorkingOn = async (reg: Awaited<ReturnType<typeof registry>>, cardId: string) =>
    (await reg.sharesForTarget("card", cardId)).map((share) => [share.userId, share.level]).sort();

  it("quem só trabalha nesse card não repassa o acesso: se quem mergeia não trabalha nele, a revisão é recusada e nada é gravado", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();
    await reg.shareWith({ kind: "card", targetId: branchCard.id, userId: w.autor.id, level: "work" });
    const cardsBefore = (await reg.listCards(w.projectId)).length;

    const res = await startReview(w, w.autor, { prNumber: 599 });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^branch_em_outro_card/);
    expect(await peopleWorkingOn(reg, branchCard.id)).toEqual([[w.autor.id, "work"]]);
    expect((await reg.listCards(w.projectId)).length).toBe(cardsBefore);
    expect(send).not.toHaveBeenCalled();
  });

  it("quem só trabalha nesse card não repassa o acesso ao autor que escolheu", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();
    await reg.shareWith({ kind: "card", targetId: branchCard.id, userId: w.merger.id, level: "work" });

    const res = await startReview(w, w.merger, { prNumber: 599 });

    expect(res.statusCode).toBe(400);
    expect(await peopleWorkingOn(reg, branchCard.id)).toEqual([[w.merger.id, "work"]]);
  });

  it("quem só trabalha nesse card consegue a revisão quando autor e quem mergeia já trabalham nele, sem gravar compartilhamento", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();
    await reg.shareWith({ kind: "card", targetId: branchCard.id, userId: w.autor.id, level: "work" });
    await reg.shareWith({ kind: "card", targetId: branchCard.id, userId: w.merger.id, level: "work" });
    const sharesBefore = await reg.sharesForTarget("card", branchCard.id);

    const res = await startReview(w, w.autor, { prNumber: 599 });

    expect(res.statusCode).toBe(200);
    expect(res.json().review.cardId).toBe(branchCard.id);
    expect(await reg.sharesForTarget("card", branchCard.id)).toEqual(sharesBefore);
  });

  it("o dono desse card consegue a revisão, e quem mergeia ganha o card para trabalhar", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard("autor");

    const res = await startReview(w, w.autor, { prNumber: 599 });

    expect(res.statusCode).toBe(200);
    expect(res.json().review.cardId).toBe(branchCard.id);
    expect(await peopleWorkingOn(reg, branchCard.id)).toEqual([[w.merger.id, "work"]]);
  });

  it("o dono da instalação consegue a revisão mesmo sem compartilhamento, e autor e quem mergeia ganham o card para trabalhar", async () => {
    const { w, reg, branchCard } = await attachedToBranchOfAnotherCard();

    const res = await startReview(w, w.owner, { prNumber: 599 });

    expect(res.statusCode).toBe(200);
    expect(res.json().review.cardId).toBe(branchCard.id);
    expect(await peopleWorkingOn(reg, branchCard.id)).toEqual([[w.autor.id, "work"], [w.merger.id, "work"]].sort());
  });
});

describe("rodada para quem não trabalha mais no card", () => {
  it("a rodada do autor que perdeu o card não é entregue: a revisão para em impasse com o motivo, e o ator do card não muda", async () => {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    const reg = await registry();
    await reg.unshare("card", w.cardId, w.autor.id);
    const actorBefore = (await reg.getCard(w.cardId))?.actorUserId;
    const deliveredToAuthor = vi.fn();
    send.mockImplementation(async (cardId: string, _text: string, opts: SendOpts = {}): Promise<SendResult> => {
      await opts.beforeDeliver?.();
      if (cardId === w.cardId) deliveredToAuthor();
      return { sent: true, cardId, title: "", project: "" };
    });
    onTestFinished(() => void send.mockImplementation(async (cardId: string, _text: string, opts: SendOpts = {}): Promise<SendResult> => {
      await opts.beforeDeliver?.();
      return { sent: true, cardId, title: "", project: "" };
    }));

    const afterRound = await (await orchestrator()).submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante",
    });

    const stored = (await (await store()).getReview(afterRound.id))!;
    expect(deliveredToAuthor).not.toHaveBeenCalled();
    expect(stored.phase).toBe("impasse");
    expect(stored.impasseReason).toMatch(/não trabalha mais no card/);
    expect((await reg.getCard(w.cardId))?.actorUserId).toBe(actorBefore);
  });

  it("a rodada do autor que trabalha no card é entregue com ele como ator", async () => {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };

    const afterRound = await (await orchestrator()).submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante",
    });

    expect((await (await store()).getReview(afterRound.id))?.phase).toBe("fixing");
    expect((await (await registry()).getCard(w.cardId))?.actorUserId).toBe(w.autor.id);
  });
});

describe("GET da revisão: quem está trabalhando agora", () => {
  it("diz se a IA do autor e a do revisor estão num turno, pelo status de cada card", async () => {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    const read = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.leitor.cookie } })).json();
    expect((await read()).working).toEqual({ author: false, reviewer: false });

    const reg = await registry();
    await reg.applyCardStatus(w.cardId, "working");
    expect((await read()).working).toEqual({ author: true, reviewer: false });

    await reg.applyCardStatus(review.reviewerCardId, "working");
    await reg.applyCardStatus(w.cardId, "waiting");
    expect(await read()).toMatchObject({ review: { id: review.id }, working: { author: false, reviewer: true } });
  });
});

describe("GET da revisão: a frota de agentes do revisor", () => {
  async function reviewerWithLiveFleet() {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    const { EventEmitter } = await import("node:events");
    const manager = await import("../services/sdk/manager.js");
    const workflow = await import("../services/sdk/workflow.js");
    const driver = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, kill: () => undefined,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end: () => undefined }),
    });
    manager.setDriverSpawnerForTesting(() => driver as never);
    manager.ensureDriverSession({
      cardId: review.reviewerCardId, label: "revisor", command: { file: "docker", args: ["exec"] }, transcriptDir: "/root/.claude/projects/p",
    });
    const emit = (event: object) => driver.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
    emit({ type: "session", sessionId: "s1" });
    runScript.mockResolvedValue({
      stdout: `${JSON.stringify([{
        runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Contexto", "Revisão"], total: 1, done: 0,
        agents: [{
          id: "a01f", status: "running", label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", toolCount: 2,
          activity: { kind: "tool", tool: "Bash", target: "cat .env" },
        }],
      }])}\n`,
      stderr: "",
    });
    emit({ type: "tool_use", id: "t-wf", name: "Workflow", input: {} });
    const read = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.leitor.cookie } })).json();
    const firstProbe = async () => {
      expect((await read()).fleet).toEqual([]);
      await vi.advanceTimersByTimeAsync(workflow.WATCH_INTERVAL_MS);
    };
    const cleanup = () => {
      manager.resetSdkSessionsForTesting();
      manager.setDriverSpawnerForTesting(null);
    };
    return { review, read, firstProbe, cleanup };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("traz o que cada agente da frota faz, com fase e modelo, sem a atividade crua, e o painel aberto mantém a frota acompanhada", async () => {
    const { read, firstProbe, cleanup } = await reviewerWithLiveFleet();
    try {
      await firstProbe();
      expect((await read()).fleet).toHaveLength(1);
      expect((await read()).fleet[0]).toMatchObject({
        runId: "wf_abc12", phases: ["Contexto", "Revisão"],
        agents: [{ label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", status: "running" }],
      });
      expect((await read()).fleet[0].agents[0]).toEqual({ id: "a01f", label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "running" });
    } finally {
      cleanup();
    }
  });

  it.each([
    { name: "na vez do autor", phase: "fixing" as const },
    { name: "com a revisão encerrada", phase: "cancelled" as const },
  ])("$name a frota viva não vai na resposta", async ({ phase }) => {
    const { review, read, firstProbe, cleanup } = await reviewerWithLiveFleet();
    try {
      await firstProbe();
      await (await store()).mutateReview(review.id, (stored) => {
        stored.phase = phase;
        stored.lastSubmitRound = stored.round;
      });
      expect((await read()).fleet).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("no impasse com a rodada do revisor não entregue, a frota viva continua na resposta", async () => {
    const { review, read, firstProbe, cleanup } = await reviewerWithLiveFleet();
    try {
      await firstProbe();
      await (await store()).mutateReview(review.id, (stored) => {
        stored.phase = "impasse";
        stored.impasseReason = "IA não respondeu";
      });
      expect((await read()).fleet).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});

describe("passo a passo de um agente da frota do revisor", () => {
  async function reviewerSession() {
    const people = await world();
    const review = (await startReview(people)).json().review as { id: string; reviewerCardId: string };
    const { EventEmitter } = await import("node:events");
    const manager = await import("../services/sdk/manager.js");
    const driver = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, kill: () => undefined,
      stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end: () => undefined }),
    });
    manager.setDriverSpawnerForTesting(() => driver as never);
    onTestFinished(() => {
      manager.resetSdkSessionsForTesting();
      manager.setDriverSpawnerForTesting(null);
    });
    manager.ensureDriverSession({
      cardId: review.reviewerCardId, label: "revisor", command: { file: "docker", args: ["exec"] }, transcriptDir: "/root/.claude/projects/p",
    });
    driver.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "session", sessionId: "s1" })}\n`));
    return people;
  }

  const feedOf = async (people: World, path: string, who: Person) =>
    await app.inject({ method: "GET", url: `/api/cards/${people.cardId}/review/agents/${path}/feed`, headers: { cookie: who.cookie } });

  it("lê o transcript do agente na rodada da sessão do revisor e devolve os passos", async () => {
    const people = await reviewerSession();
    const steps = [{ at: 1, kind: "tool", tool: "Read", target: "src/auth.ts" }, { at: 2, kind: "text", text: "Achei o vazamento." }];
    runScript.mockClear();
    runScript.mockResolvedValueOnce({ stdout: `${JSON.stringify(steps)}\n`, stderr: "" });
    const response = await feedOf(people, "wf_abc12/a01f", people.leitor);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: steps });
    expect(runScript).toHaveBeenCalledTimes(1);
    const script = runScript.mock.calls[0]![0];
    expect(script).toContain("'/root/.claude/projects/p/s1/subagents/workflows' 'wf_abc12' 'a01f'");
  });

  it.each(["wf_abc12/a01f;rm", "x/a01f", "wf_abc12/zz"])("id fora do formato (%s) responde 400 sem ir ao runner", async (path) => {
    const people = await reviewerSession();
    runScript.mockClear();
    const response = await feedOf(people, path.split("/").map(encodeURIComponent).join("/"), people.leitor);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error");
    expect(runScript).not.toHaveBeenCalled();
  });

  it("sem sessão viva do revisor, responde 409 em vez de fingir passo nenhum", async () => {
    const people = await world();
    await startReview(people);
    const response = await feedOf(people, "wf_abc12/a01f", people.leitor);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toHaveProperty("error");
  });

  it("sondagem que falha no runner responde 502", async () => {
    const people = await reviewerSession();
    runScript.mockRejectedValueOnce(new Error("container parado"));
    expect((await feedOf(people, "wf_abc12/a01f", people.leitor)).statusCode).toBe(502);
  });

  it("quem não alcança o card não descobre que ele existe", async () => {
    const people = await reviewerSession();
    expect((await feedOf(people, "wf_abc12/a01f", people.outro)).statusCode).toBe(404);
  });

  it("card sem revisão responde 404", async () => {
    const people = await world();
    expect((await feedOf(people, "wf_abc12/a01f", people.autor)).statusCode).toBe(404);
  });
  it("com ?pr, lê a revisão daquele PR; pr fora do formato responde 400 sem ir ao runner", async () => {
    const people = await reviewerSession();
    runScript.mockClear();
    runScript.mockResolvedValueOnce({ stdout: "[]\n", stderr: "" });
    const ofPr = await app.inject({
      method: "GET", url: `/api/cards/${people.cardId}/review/agents/wf_abc12/a01f/feed?pr=${PR.number}`, headers: { cookie: people.leitor.cookie },
    });
    expect(ofPr.statusCode).toBe(200);
    expect(ofPr.json()).toEqual({ items: [] });
    const otherPr = await app.inject({
      method: "GET", url: `/api/cards/${people.cardId}/review/agents/wf_abc12/a01f/feed?pr=${PR.number + 1}`, headers: { cookie: people.leitor.cookie },
    });
    expect(otherPr.statusCode).toBe(404);
    const invalid = await app.inject({
      method: "GET", url: `/api/cards/${people.cardId}/review/agents/wf_abc12/a01f/feed?pr=abc`, headers: { cookie: people.leitor.cookie },
    });
    expect(invalid.statusCode).toBe(400);
    expect(runScript).toHaveBeenCalledTimes(1);
  });
});

describe("GET da revisão: se há merge rodando agora", () => {
  it("em ready com o merge segurando a vez diz merging e nem vai ao GitHub; sem a vez, confere antes de dizer false", async () => {
    const w = await world();
    const ready = await readyReview(w);
    const read = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } })).json();
    const orch = await orchestrator();
    readPrState.mockClear();
    expect(orch.claimMerge(ready.id)).toBe(true);
    try {
      expect(await read()).toMatchObject({ review: { phase: "ready" }, merging: true });
      expect(readPrState).not.toHaveBeenCalled();
    } finally {
      orch.releaseMerge(ready.id);
    }
    // The PR is still open on GitHub on the reviewed commit: ready and merging false, with the check done.
    prState = { state: "OPEN", headSha: SHA1 };
    expect(await read()).toMatchObject({ review: { phase: "ready" }, merging: false });
    expect(readPrState).toHaveBeenCalledTimes(1);
  });

  it("diz merging enquanto um merge segura a vez, e false depois que ela é devolvida (ou que o servidor reiniciou)", async () => {
    const w = await world();
    const review = (await startReview(w)).json().review as { id: string };
    const read = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.leitor.cookie } })).json();
    expect((await read()).merging).toBe(false);

    const orch = await orchestrator();
    expect(orch.claimMerge(review.id)).toBe(true);
    try {
      expect((await read()).merging).toBe(true);
    } finally {
      orch.releaseMerge(review.id);
    }
    // The turn given back is the same as a new process after the deploy: no merge running.
    expect((await read()).merging).toBe(false);
  });
});

describe("GET da revisão confere o PR no GitHub (merge feito fora do painel)", () => {
  it("o PR mergeado direto no GitHub aparece mergeado já na leitura em ready, e o freio segura o gh por um minuto", async () => {
    const w = await world();
    const ready = await readyReview(w);
    await vi.waitFor(async () => expect((await (await store()).getReview(ready.id))?.mergeGate?.state).toBe("passed"));
    readPrState.mockClear();
    prState = { state: "MERGED", headSha: SHA1 };
    const read = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } })).json();

    // In ready with no merge running the check comes before the answer: it is also the case of the merge that
    // went out on GitHub and died in a deploy before recording merged — `ready` + `merging:false` never goes out.
    expect(await read()).toMatchObject({ review: { phase: "merged" }, merging: false });
    expect((await read()).review.log.at(-1).text).toMatch(/fora do painel/);
    await vi.waitFor(() => expect(afterPrMerged).toHaveBeenCalledTimes(1));
    // Several reads in a row: a single trip to GitHub.
    expect(readPrState).toHaveBeenCalledTimes(1);
    expect(ready.id).toBeTruthy();
  });

  it("caso real (PR #342): em impasse, o PR mergeado direto no GitHub aparece mergeado já na leitura que foi conferir", async () => {
    const w = await world();
    const ready = await readyReview(w);
    await (await store()).mutateReview(ready.id, (r) => {
      r.phase = "impasse";
      r.impasseReason = "rodadas";
    });
    prState = { state: "MERGED", headSha: SHA1 };
    const read = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(read.json().review.phase).toBe("merged");
  });

  it("caso real (PR #534): PR sem revisão mergeado pelo botão do GitHub sai do card na leitura, e o freio segura o gh por um minuto", async () => {
    const w = await world();
    prState = { state: "MERGED", headSha: SHA1 };
    const read = async () => await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect((await read()).json()).toEqual({ review: null });
    expect(afterPrMerged).toHaveBeenCalledWith(w.cardId, PR.url, PR.base, PR.branch);
    await read();
    expect(readPrState).toHaveBeenCalledTimes(1);
  });

  it("PR sem revisão ainda aberto no GitHub continua no card", async () => {
    const w = await world();
    prState = { state: "OPEN", headSha: SHA1 };
    await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(readPrState).toHaveBeenCalledTimes(1);
    expect(afterPrMerged).not.toHaveBeenCalled();
  });

  it("PR com a revisão cancelada também é conferido: sem revisão aberta, ninguém mais olharia o GitHub", async () => {
    const w = await world();
    const id = (await startReview(w)).json().review.id as string;
    await app.inject({ method: "POST", url: `/api/reviews/${id}/cancel`, headers: { cookie: w.autor.cookie } });
    readPrState.mockClear();
    prState = { state: "MERGED", headSha: SHA1 };
    await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(afterPrMerged).toHaveBeenCalledWith(w.cardId, PR.url, PR.base, PR.branch);
  });

  it("PR já marcado como mergeado no card não vai ao GitHub de novo", async () => {
    const w = await world();
    await (await registry()).markCardPrMerged(w.cardId, PR.base, PR.number, Date.now());
    await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/review`, headers: { cookie: w.autor.cookie } });
    expect(readPrState).not.toHaveBeenCalled();
  });
});

describe("pedir a aplicação de sugestões", () => {
  it("revisor, autor, merger e owner pedem; quem não tem papel recebe 403; sugestão inválida é 400", async () => {
    const w = await world();
    const started = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [{ severity: "suggestion", title: "renomear" }], headSha: SHA1, summary: "uma sugestão",
    });
    const ask = async (as: Person, findingIds: unknown) =>
      await app.inject({ method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: as.cookie }, payload: { findingIds } });
    expect((await ask(w.leitor, ["f1"])).statusCode).toBe(403);
    expect((await ask(w.autor, ["f9"])).statusCode).toBe(400);
    expect((await ask(w.autor, "f1")).statusCode).toBe(400);
    send.mockClear();
    const ok = await ask(w.merger, ["f1"]);
    expect(ok.statusCode).toBe(200);
    const log = ok.json().review.log as { who: string; by?: string }[];
    expect(log.findLast((event) => event.who === "human")).toMatchObject({ by: "merger" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("pedir sugestão com o merge do PR em andamento é 409, com o motivo", async () => {
    const people = await world();
    const started = (await startReview(people)).json().review as { id: string; reviewerCardId: string };
    const reviews = await orchestrator();
    await reviews.submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [{ severity: "suggestion", title: "renomear" }], headSha: SHA1, summary: "uma sugestão",
    });
    expect(reviews.claimMerge(started.id)).toBe(true);
    onTestFinished(() => reviews.releaseMerge(started.id));
    const response = await app.inject({
      method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: people.autor.cookie }, payload: { apply: ["f1"] },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/^merge_em_andamento/);
  });

  it("pedir de novo uma sugestão que já está com a IA é 409 (a revisão mudou sob o clique), com o motivo", async () => {
    const w = await world();
    const started = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [{ severity: "suggestion", title: "renomear" }], headSha: SHA1, summary: "uma sugestão",
    });
    const ask = async () =>
      await app.inject({ method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: w.autor.cookie }, payload: { apply: ["f1"] } });
    expect((await ask()).statusCode).toBe(200);
    const again = await ask();
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/^ja_pedida: f1/);
  });

  it("escolher uma sugestão que outra pessoa já fechou é 409 (a revisão mudou sob o clique), com o motivo", async () => {
    const w = await world();
    const started = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [{ severity: "suggestion", title: "renomear" }, { severity: "suggestion", title: "extrair" }], headSha: SHA1, summary: "duas",
    });
    const choose = async (payload: { apply?: string[]; skip?: string[] }) =>
      await app.inject({ method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: w.autor.cookie }, payload });
    expect((await choose({ skip: ["f1"] })).statusCode).toBe(200);

    const late = await choose({ apply: ["f1", "f2"] });

    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/^sugestao_fechada: f1/);
  });

  it("'não fazer' (skip) também é desta rota, com as mesmas permissões", async () => {
    const w = await world();
    const started = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [{ severity: "suggestion", title: "renomear" }], headSha: SHA1, summary: "uma sugestão",
    });
    const res = await app.inject({
      method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: w.autor.cookie }, payload: { skip: ["f1"] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().review.findings[0]).toMatchObject({ status: "dropped", humanDecision: "drop" });
    const bad = await app.inject({
      method: "POST", url: `/api/reviews/${started.id}/suggestions`, headers: { cookie: w.autor.cookie }, payload: { skip: "f1" },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("pessoas do card", () => {
  it("people lista owner e quem tem share, com canReview", async () => {
    const w = await world();
    // a member calls it (GET /api/users is the owner's only)
    const res = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/people`, headers: { cookie: w.autor.cookie } });
    expect(res.statusCode).toBe(200);
    const people = res.json().people as { id: string; username: string; canReview: boolean }[];
    const byName = Object.fromEntries(people.map((p) => [p.username, p]));
    expect(Object.keys(byName).sort()).toEqual(["autor", "cesar", "leitor", "merger", "revisor"]);
    // the login of their own GitHub connection comes along: it is how the dialog finds the author of an attached PR
    expect(byName.revisor).toEqual({ id: w.revisor.id, username: "revisor", canReview: true, githubLogin: "revisor-gh" });
    expect(byName.autor!.githubLogin).toBeUndefined();
    expect(byName.autor!.canReview).toBe(false);
    expect(byName.cesar!.canReview).toBe(false);
    // linking the built-in account ("default") is having an account; going back to "Herdar" is not having one
    await app.inject({
      method: "PATCH", url: `/api/users/${w.owner.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: "default" },
    });
    const canReviewOf = async (name: string) =>
      ((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/people`, headers: { cookie: w.autor.cookie } }))
        .json().people as { username: string; canReview: boolean }[]).find((p) => p.username === name)?.canReview;
    expect(await canReviewOf("cesar")).toBe(true);
    await app.inject({
      method: "PATCH", url: `/api/users/${w.owner.id}`, headers: { cookie: w.owner.cookie }, payload: { claudeAccountSlug: null },
    });
    expect(await canReviewOf("cesar")).toBe(false);
    // whoever has no access to the card does not get in (and does not even see the list)
    expect(people.some((p) => p.id === w.outro.id)).toBe(false);
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/people`, headers: { cookie: w.outro.cookie } })).statusCode)
      .toBe(404);
  });
});

describe("merge", () => {
  it("o responsável pelo merge mergeia; quem não tem papel na revisão, não", async () => {
    const w = await world();
    const review = await readyReview(w);
    for (const who of [w.owner, w.leitor]) {
      const res = await merge(review.id, who);
      expect({ who: who.id, status: res.statusCode }).toEqual({ who: who.id, status: 403 });
    }
    expect(deliver).not.toHaveBeenCalled();

    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(200);
    expect(res.json().review).toMatchObject({ id: review.id, phase: "merged" });
    // merge-only, pinned to the reviewed sha, on the PR's base, with the merger as the author card's actor
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![0]).toBe(w.cardId);
    expect(deliver.mock.calls[0]![1]).toMatchObject({
      authorized: true, mergeOnly: true, expectedHeadSha: SHA1, branch: "dev", connectionId: w.gh.merger,
    });
    expect((await (await store()).getReview(review.id))?.phase).toBe("merged");
    // merged is not active, and does not merge again
    expect((await merge(review.id, w.merger)).statusCode).toBe(409);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("PR que outra entrega já mergeou no commit revisado: a revisão fecha como mergeada fora do painel, não no nome de quem clicou", async () => {
    const w = await world();
    const review = await readyReview(w);
    deliverResult = { prUrl: PR.url, merged: true, reason: "merged", branch: "dev", cardBranch: PR.branch, alreadyMerged: true };
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(200);
    const lastNote = res.json().review.log.at(-1);
    expect(lastNote.text).toMatch(/Mergeado em dev fora do painel/);
    expect(lastNote.by).toBeUndefined();
  });

  /**
   * CONTINUITY WITHOUT THE OWNER (production, 2026-11-09): César was the merge owner and Albert, reviewer
   * and co-author, had no button at all — the ready review stopped waiting for César to come back. Whoever
   * has a role in the review (reviewer, author, co-author) merges a READY review, with their OWN GitHub
   * connection (the merge goes through their permission on GitHub).
   */
  it("revisor, autor e coautor também mergeiam a revisão pronta, cada um na própria conta GitHub", async () => {
    const w = await world();
    const review = await readyReview(w);
    const res = await merge(review.id, w.revisor);
    expect(res.statusCode).toBe(200);
    expect(res.json().review).toMatchObject({ id: review.id, phase: "merged" });
    const revisorGh = (await (await import("../auth/userGit.js")).getUserGit(w.revisor.id))?.githubConnectionId;
    expect(deliver.mock.calls[0]![1]).toMatchObject({ mergeOnly: true, expectedHeadSha: SHA1, connectionId: revisorGh });
  });

  it("o coautor mergeia; papel sem conexão GitHub própria é recusado com o motivo, não 403", async () => {
    const w = await world();
    const started = await startReview(w, w.autor, { coauthorUserId: w.outro.id });
    expect(started.statusCode).toBe(400); // "outro" does not reach the card: the co-author needs to reach it
    await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner.cookie }, payload: { userId: w.outro.id, level: "work" },
    });
    const ok = await startReview(w, w.autor, { coauthorUserId: w.outro.id });
    expect(ok.statusCode).toBe(200);
    const id = ok.json().review.id as string;
    await (await orchestrator()).submitReviewerRound(ok.json().review.reviewerCardId, {
      round: 1, findings: OPEN_SUGGESTION, headSha: SHA1, summary: "nada bloqueia",
    });
    // co-author and author have roles, but neither has their own GitHub connection
    for (const who of [w.outro, w.autor]) {
      const res = await merge(id, who);
      expect({ who: who.id, status: res.statusCode }).toEqual({ who: who.id, status: 400 });
      expect(res.json().error).toMatch(/^merger_sem_github/);
    }
    const gh = await (await registry()).addGithubConnection({ label: "outro", login: "outro-gh" });
    await (await import("../auth/userGit.js")).setUserGit(w.outro.id, { githubConnectionId: gh.id });
    const res = await merge(id, w.outro);
    expect(res.statusCode).toBe(200);
    expect(deliver.mock.calls.at(-1)![1]).toMatchObject({ connectionId: gh.id });
  });

  it("gate verde no commit aprovado: o clique mergeia sem rodar o gate de novo (gatePassed)", async () => {
    const w = await world();
    const review = await readyReview(w);
    expect(review.mergeGate).toMatchObject({ sha: SHA1, state: "passed" });
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(200);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ mergeOnly: true, expectedHeadSha: SHA1, gatePassed: true });
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
  });

  it("repo sem verify:changed: o clique em mergear responde no_verify_script na hora, sem deliver e sem mandar 'tentar de novo'", async () => {
    const w = await world();
    mergeGateVerdict.answer = { passed: false, output: "o repositório não tem o script verify:changed", noVerifyScript: true };
    const review = await readyReview(w);
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "no_verify_script" });
    expect(res.json().error).toMatch(/adicione o script verify:changed ao package.json/);
    expect(res.json().error).not.toMatch(/Tentar de novo/);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("caso real (PR #215): gate vermelho no commit aprovado — o clique responde NA HORA com a falha, sem deliver", async () => {
    const w = await world();
    mergeGateVerdict.answer = { passed: false, output: "FAIL src/services/secrets/audit.test.ts > Test timed out in 5000ms." };
    const review = await readyReview(w);
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/os testes do merge falharam no commit aprovado/);
    expect(res.json().error).toContain("audit.test.ts");
    expect(deliver).not.toHaveBeenCalled();
    // whoever has no role still gets 403, not the gate's failure
    expect((await merge(review.id, w.leitor)).statusCode).toBe(403);
  });

  it("gate ainda rodando: o clique é recusado na hora (gate_running), sem deliver", async () => {
    const w = await world();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    gateAtCommit.mockImplementationOnce(async () => { await held; return mergeGateVerdict.answer; });
    const started = await startReview(w);
    const id = started.json().review.id as string;
    await (await orchestrator()).submitReviewerRound(started.json().review.reviewerCardId, {
      round: 1, findings: OPEN_SUGGESTION, headSha: SHA1, summary: "nada bloqueia",
    });
    await vi.waitFor(() => expect(gateAtCommit).toHaveBeenCalled());
    const res = await merge(id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/ainda estão rodando/);
    expect(deliver).not.toHaveBeenCalled();
    release();
    await vi.waitFor(async () => expect((await (await store()).getReview(id))?.mergeGate?.state).toBe("passed"));
    expect((await merge(id, w.merger)).statusCode).toBe(200);
  });

  it("dois cliques no merge ao mesmo tempo mergeiam uma vez só", async () => {
    const w = await world();
    const review = await readyReview(w);
    const [a, b] = await Promise.all([merge(review.id, w.merger), merge(review.id, w.merger)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await (await store()).getReview(review.id))?.phase).toBe("merged");
  });

  it("merge com head diferente do revisado é recusado e reabre a revisão", async () => {
    const w = await world();
    const review = await readyReview(w);
    deliverResult = {
      prUrl: PR.url, merged: false, reason: "head_moved", branch: "dev", cardBranch: PR.branch, output: "o PR está em bbbbbbb",
    };
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "head_moved", review: { phase: "reviewing", round: 2 } });
    const after = await (await store()).getReview(review.id);
    expect(after).toMatchObject({ phase: "reviewing", round: 2, reviewedSha: SHA1 });
    // the reviewer gets round 2's delta (the same path as the relay)
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);
    expect(String(send.mock.calls[0]![1])).toContain(`git diff ${SHA1}..HEAD`);
  });

  it("merge recusado porque a base andou e o PR ficou em conflito depois do pronto: o botão volta a ficar preso e o autor recebe a ordem de trazer a base", async () => {
    const w = await world();
    const review = await readyReview(w);
    await vi.waitFor(async () => expect((await (await store()).getReview(review.id))?.mergeGate?.state).toBe("passed"));
    deliverResult = {
      prUrl: PR.url, merged: false, reason: "conflict", branch: "dev", cardBranch: PR.branch, output: "o PR tem conflito com dev",
    };
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "conflict", review: { phase: "ready", mergeGate: { state: "failed", conflict: true } } });
    await vi.waitFor(() => expect(send.mock.calls.some(([card]) => card === w.cardId)).toBe(true));
    const toAuthor = String(send.mock.calls.find(([card]) => card === w.cardId)?.[1]);
    expect(toAuthor).toContain("git merge origin/dev");
    const again = await merge(review.id, w.merger);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ reason: "conflict" });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("merge só acontece em ready", async () => {
    const w = await world();
    const started = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    // em reviewing
    expect((await merge(started.id, w.merger)).statusCode).toBe(409);
    // em fixing
    const fixing = await (await orchestrator()).submitReviewerRound(started.reviewerCardId, {
      round: 1, findings: [BLOCKER], headSha: SHA1, summary: "um bloqueante",
    });
    expect(fixing.phase).toBe("fixing");
    const res = await merge(started.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().phase).toBe("fixing");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("falha do gh (403) volta como está: sem outra credencial, revisão segue em ready", async () => {
    const w = await world();
    const review = await readyReview(w);
    deliverResult = {
      prUrl: PR.url, merged: false, reason: "merge_failed", branch: "dev", cardBranch: PR.branch,
      output: "GraphQL: merger does not have permission to merge (HTTP 403)",
    };
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "merge_failed", result: { output: expect.stringContaining("403") } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await (await store()).getReview(review.id))?.phase).toBe("ready");
  });

  it("responsável pelo merge que perdeu o work no card é recusado antes do deliver", async () => {
    const w = await world();
    const review = await readyReview(w);
    await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner.cookie },
      payload: { userId: w.merger.id, level: "view" },
    });
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(403);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("merger sem conexão própria é recusado e o deliver nunca é chamado", async () => {
    const w = await world();
    const review = await readyReview(w);
    const userGit = await import("../auth/userGit.js");
    await userGit.setUserGit(w.merger.id, { githubConnectionId: null });
    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/merger_sem_github/);
    // a connection the owner removed does not count either: it does not fall back to the project's
    const gone = await (await registry()).addGithubConnection({ label: "velha", login: "merger-velho" });
    await userGit.setUserGit(w.merger.id, { githubConnectionId: gone.id });
    await (await registry()).removeGithubConnection(gone.id);
    expect((await merge(review.id, w.merger)).json().error).toMatch(/merger_sem_github/);
    expect(deliver).not.toHaveBeenCalled();
    expect((await (await store()).getReview(review.id))?.phase).toBe("ready");
  });

  it("owner sem conexão própria usa a do projeto", async () => {
    const w = await world();
    const started = await startReview(w, w.autor, { mergerUserId: w.owner.id });
    expect(started.statusCode).toBe(200);
    const review = started.json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(review.reviewerCardId, { round: 1, findings: OPEN_SUGGESTION, headSha: SHA1, summary: "ok" });
    const res = await merge(review.id, w.owner);
    expect(res.statusCode).toBe(200);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ mergeOnly: true, connectionId: w.gh.project });
  });

  it("merge sai com a conexão do merger, não a do ator do card", async () => {
    const w = await world();
    const reg = await registry();
    const autorGh = await reg.addGithubConnection({ label: "autor", login: "autor-gh" });
    await (await import("../auth/userGit.js")).setUserGit(w.autor.id, { githubConnectionId: autorGh.id });
    const review = await readyReview(w);
    await reg.stampCardActor(w.cardId, w.autor.id);

    const res = await merge(review.id, w.merger);
    expect(res.statusCode).toBe(200);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ connectionId: w.gh.merger });
    // the author card's actor does not change: neither during the deliver nor after
    expect(actorAtDeliver).toBe(w.autor.id);
    expect((await reg.getCard(w.cardId))?.actorUserId).toBe(w.autor.id);
  });
});

describe("decidir, tentar de novo e cancelar", () => {
  /** A review in reviewing with a pending question (f1) waiting for the human reviewer. */
  async function withQuestion(w: World) {
    const review = (await startReview(w)).json().review as { id: string; reviewerCardId: string };
    await (await orchestrator()).submitReviewerRound(review.reviewerCardId, {
      round: 1, findings: [{ severity: "question", title: "a sessão expira no checkout?" }], headSha: SHA1, summary: "uma dúvida",
    });
    return review;
  }
  const decide = async (id: string, as: Person, body: Record<string, unknown>) =>
    await app.inject({ method: "POST", url: `/api/reviews/${id}/decide`, headers: { cookie: as.cookie }, payload: body });

  it.each(["decide", "retry", "rounds", "suggestions", "cancel", "merge"])(
    "POST /api/reviews/:id/%s: quem não vê a revisão recebe 404, como se ela não existisse; quem vê sem papel recebe 403",
    async (path) => {
      const w = await world();
      const review = await withQuestion(w);
      const post = async (as: Person) =>
        await app.inject({ method: "POST", url: `/api/reviews/${review.id}/${path}`, headers: { cookie: as.cookie }, payload: {} });
      const hidden = await post(w.outro);
      expect({ status: hidden.statusCode, body: hidden.json() }).toEqual({ status: 404, body: { error: "review not found" } });
      expect((await post(w.leitor)).statusCode).toBe(403);
    },
  );

  it("quem só vê o card do revisor enxerga a revisão: sem papel, recebe 403, e não 404", async () => {
    const w = await world();
    const review = await withQuestion(w);
    const shared = await app.inject({
      method: "POST", url: `/api/cards/${review.reviewerCardId}/shares`, headers: { cookie: w.owner.cookie },
      payload: { userId: w.outro.id, level: "view" },
    });
    expect(shared.statusCode).toBe(200);
    const res = await app.inject({ method: "POST", url: `/api/reviews/${review.id}/retry`, headers: { cookie: w.outro.cookie } });
    expect(res.statusCode).toBe(403);
  });

  it("só o revisor (ou um owner) decide; decisão fora da lista é 400", async () => {
    const w = await world();
    const review = await withQuestion(w);
    for (const who of [w.autor, w.merger, w.leitor]) {
      expect((await decide(review.id, who, { findingId: "f1", decision: "drop" })).statusCode).toBe(403);
    }
    expect((await decide(review.id, w.revisor, { findingId: "f1", decision: "talvez" })).statusCode).toBe(400);
    expect((await decide(review.id, w.revisor, { findingId: "f1" })).statusCode).toBe(400);
    const ok = await decide(review.id, w.revisor, { findingId: "f1", decision: "drop" });
    expect(ok.statusCode).toBe(200);
    // With the only question withdrawn, the review goes to ready; the automatic merge waits for the reviewer's
    // Approve (the end of their turn), so the route answers right away and nothing is merged here.
    expect(ok.json().review.phase).toBe("ready");
    expect(deliver).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ mergeOnly: true }));
    expect((await decide("nao-existe", w.revisor, { findingId: "f1", decision: "drop" })).statusCode).toBe(404);
  });

  it("a resposta de quem decide vai junto e chega gravada no achado", async () => {
    const people = await world();
    const review = await withQuestion(people);
    const response = await decide(review.id, people.revisor, { findingId: "f1", decision: "block", answer: "  Renovar a sessão a cada passo  " });
    expect(response.statusCode).toBe(200);
    expect(response.json().review.findings[0]).toMatchObject({ humanDecision: "block", humanAnswer: "Renovar a sessão a cada passo" });
  });

  it.each([
    ["em branco", "   "],
    ["que não é texto", 42],
    ["longa demais", "x".repeat(2001)],
  ])("resposta %s é 400 e nada é decidido", async (_case, answer) => {
    const people = await world();
    const review = await withQuestion(people);
    const response = await decide(review.id, people.revisor, { findingId: "f1", decision: "block", answer });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "answer deve ser um texto de 1 a 2000 caracteres" });
    expect((await (await store()).getReview(review.id))?.findings[0]?.humanDecision).toBeUndefined();
  });

  it.each(["drop", "accept_risk"])("resposta junto de %s é 400: só bloquear ou manter levam ordem ao autor", async (decision) => {
    const people = await world();
    const review = await withQuestion(people);
    const response = await decide(review.id, people.revisor, { findingId: "f1", decision, answer: "faça X" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "answer só vale com block ou keep" });
  });

  it("owner também decide", async () => {
    const w = await world();
    const review = await withQuestion(w);
    const res = await decide(review.id, w.owner, { findingId: "f1", decision: "block" });
    expect(res.statusCode).toBe(200);
    expect(res.json().review).toMatchObject({ phase: "reviewing", round: 2 });
  });

  it("retry: revisor, merger ou owner; esperando a decisão humana é 409; vez parada ou impasse reenviam", async () => {
    const w = await world();
    // only a question, with the reviewer's round delivered: it is the human's turn, there is nothing to retry
    const review = await withQuestion(w);
    const retry = async (as: Person) =>
      await app.inject({ method: "POST", url: `/api/reviews/${review.id}/retry`, headers: { cookie: as.cookie } });
    for (const who of [w.autor, w.leitor]) expect((await retry(who)).statusCode).toBe(403);
    for (const who of [w.revisor, w.merger, w.owner]) {
      const res = await retry(who);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/nada_a_tentar/);
    }
    // the reviewer's turn stalled (the round was not delivered): resends without changing the phase
    await (await store()).mutateReview(review.id, (r) => {
      r.lastSubmitRound = undefined;
    });
    send.mockClear();
    const again = await retry(w.merger);
    expect(again.statusCode).toBe(200);
    expect(again.json().review.phase).toBe("reviewing");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe(review.reviewerCardId);

    await (await store()).mutateReview(review.id, (r) => {
      r.phase = "impasse";
      r.impasseReason = "IA não respondeu";
    });
    send.mockClear();
    const res = await retry(w.revisor);
    expect(res.statusCode).toBe(200);
    expect(res.json().review.phase).toBe("reviewing");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rodar os agentes de novo: revisor, merger ou owner abrem a rodada seguinte; com a vez de alguém ou encerrada é 409", async () => {
    const w = await world();
    const review = await withQuestion(w);
    const rerun = async (id: string, as: Person) =>
      await app.inject({ method: "POST", url: `/api/reviews/${id}/rounds`, headers: { cookie: as.cookie } });
    for (const who of [w.autor, w.leitor]) expect((await rerun(review.id, who)).statusCode).toBe(403);
    expect((await rerun("nao-existe", w.owner)).statusCode).toBe(404);
    send.mockClear();
    const opened = await rerun(review.id, w.revisor);
    expect(opened.statusCode).toBe(200);
    expect(opened.json().review).toMatchObject({ phase: "reviewing", round: 2, fullFleetRound: 2 });
    expect(send.mock.calls.map(([cardId]) => cardId)).toEqual([review.reviewerCardId]);
    const busy = await rerun(review.id, w.merger);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/rodada_em_andamento/);
    await (await store()).mutateReview(review.id, (r) => {
      r.phase = "cancelled";
    });
    const closed = await rerun(review.id, w.owner);
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toMatch(/revisao_encerrada/);
  });

  it("cancelar: revisor, autor, merger ou owner; encerrada é 409", async () => {
    const w = await world();
    const cancel = async (id: string, as: Person) =>
      await app.inject({ method: "POST", url: `/api/reviews/${id}/cancel`, headers: { cookie: as.cookie } });
    const first = (await startReview(w)).json().review as { id: string };
    expect((await cancel(first.id, w.leitor)).statusCode).toBe(403);
    const res = await cancel(first.id, w.autor);
    expect(res.statusCode).toBe(200);
    expect(res.json().review.phase).toBe("cancelled");
    expect((await cancel(first.id, w.autor)).statusCode).toBe(409);
    for (const who of [w.revisor, w.merger, w.owner]) {
      const id = (await startReview(w)).json().review.id as string;
      expect((await cancel(id, who)).statusCode).toBe(200);
    }
  });
});

describe("relatório da análise pela rota", () => {
  const savedReport = (cardId: string) => ({
    cardId, prUrl: PR.url, prNumber: 7, analysedSha: "e".repeat(40), stage: "analysed" as const, summary: "s",
    dimensions: [{ key: "correctness" as const, status: "ran" as const }], findings: [], refutedCount: 2, updatedAt: 1,
  });
  const saveReport = async (cardId: string) =>
    await (await import("../services/review/analysisStore.js")).saveAnalysis(cardId, () => ({ report: savedReport(cardId), archiveCurrent: false }));

  it("quem só vê o card lê a análise, com o estado por dimensão e o veredito já calculados", async () => {
    const w = await world();
    await saveReport(w.cardId);
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: w.leitor.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.json().analysis).toMatchObject({ cardId: w.cardId, refutedCount: 2 });
    expect(got.json().verdict).toBe("pending");
    expect(got.json().health).toMatchObject({ correctness: "ok", security: "not_run" });
    expect(got.json().uncheckedDimensions).toEqual(["security", "performance", "contracts", "tests", "repoRules"]);
  });

  it("análise pelo /code-review sem o /simplify mostra só as duas fontes, com o /simplify sem conferência", async () => {
    const w = await world();
    const { refutedCount: _refutedCount, ...reportWithoutRefutedCount } = savedReport(w.cardId);
    const report = { ...reportWithoutRefutedCount, stage: "done" as const, dimensions: [{ key: "codeReview" as const, status: "ran" as const }] };
    await (await import("../services/review/analysisStore.js")).saveAnalysis(w.cardId, () => ({ report, archiveCurrent: false }));
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: w.leitor.cookie } });
    expect(got.json().health).toEqual({ codeReview: "ok", simplify: "not_run" });
    expect(got.json().uncheckedDimensions).toEqual(["simplify"]);
    expect(got.json().verdict).toBe("not_apt");
  });

  it("quem só vê o card lê a linha do tempo da correção junto com a análise, em ordem", async () => {
    const w = await world();
    await saveReport(w.cardId);
    const analysisStore = await import("../services/review/analysisStore.js");
    await analysisStore.appendAnalysisTimeline(w.cardId, "keepRepeated", (saved) => saved && {
      kind: "delivered", reason: "pushed", stopped: false, cardId: w.cardId, analysedSha: saved.analysedSha, at: 2,
    });
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: w.leitor.cookie } });
    expect(got.json().timeline.map((entry: { kind: string }) => entry.kind)).toEqual(["report", "delivered"]);
  });

  it("quem não alcança o card não lê a análise", async () => {
    const w = await world();
    await saveReport(w.cardId);
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: w.outro.cookie } });
    expect(got.statusCode).toBe(404);
    expect(got.json().analysis).toBeUndefined();
  });

  it("card sem análise responde analysis: null, como a revisão responde review: null", async () => {
    const w = await world();
    const got = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: w.owner.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ analysis: null });
  });
});

describe("merge da análise pela rota", () => {
  const ANALYSED = "e".repeat(40);
  const worktree = { head: ANALYSED };
  beforeEach(() => {
    worktree.head = ANALYSED;
    prState = { state: "OPEN", headSha: ANALYSED };
    runScript.mockImplementation(async (script: string) => ({
      stdout: script.includes("rev-parse HEAD") ? `${worktree.head}\n` : "[]",
      stderr: "",
    }));
  });
  const RAN_EVERYWHERE = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
  const aptReport = (cardId: string, over: Partial<AnalysisReport> = {}): AnalysisReport => ({
    cardId, prUrl: PR.url, prNumber: 7, analysedSha: "e".repeat(40), stage: "done", summary: "s",
    dimensions: RAN_EVERYWHERE, findings: [], refutedCount: 0, updatedAt: 1, ...over,
  });
  const saveReport = async (report: AnalysisReport) =>
    await (await import("../services/review/analysisStore.js")).saveAnalysis(report.cardId, () => ({ report, archiveCurrent: false }));
  const saveAptWithGreenGate = async (report: AnalysisReport) => {
    await saveReport(report);
    const landed = await (await import("../services/review/analysisStore.js")).saveAnalysisMergeGate({
      cardId: report.cardId, analysedSha: report.analysedSha, sha: report.analysedSha, state: "passed", at: 1,
    });
    expect(landed).toBe(true);
  };
  const merge = async (w: World, as: Person) =>
    await app.inject({ method: "POST", url: `/api/cards/${w.cardId}/analysis/merge`, headers: { cookie: as.cookie } });
  const readAnalysis = async (w: World, as: Person) =>
    (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis`, headers: { cookie: as.cookie } })).json();
  const openFinding = (severity: AnalysisSeverity): AnalysisFinding => ({ id: "f1", severity, dimension: "codeReview", status: "open", title: "t" });

  it("quem trabalha no card mergeia a análise apta com a própria conexão GitHub, preso ao commit analisado e sem push, e o card vai para Concluído", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![0]).toBe(w.cardId);
    expect(deliver.mock.calls[0]![1]).toEqual({
      authorized: true, branch: PR.base, connectionId: w.gh.merger, by: "merger",
      mergeOnly: true, expectedHeadSha: "e".repeat(40), gatePassed: true,
    });
    expect((await (await registry()).getCard(w.cardId))?.column).toBe("done");
  });

  it("quem só vê o card recebe 403 e quem não alcança recebe 404, sem merge", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    deliver.mockClear();
    expect((await merge(w, w.leitor)).statusCode).toBe(403);
    expect((await merge(w, w.outro)).statusCode).toBe(404);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<AnalysisReport> | null]>([
    ["sem relatório", null],
    ["análise ainda não concluída", { stage: "analysed" }],
    ["bloqueante aberto", { findings: [openFinding("blocking")] }],
    ["dúvida sem resposta", { findings: [openFinding("question")] }],
    ["dimensão que não rodou", { dimensions: RAN_EVERYWHERE.filter((run) => run.key !== "simplify") }],
  ])("análise não apta (%s) recusa com 409 not_apt, sem merge, e o GET diz canMerge false", async (_case, over) => {
    const w = await world();
    if (over) await saveReport(aptReport(w.cardId, over));
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("not_apt");
    expect(deliver).not.toHaveBeenCalled();
    if (over) expect((await readAnalysis(w, w.merger)).canMerge).toBe(false);
  });

  it("o GET diz canMerge só para quem trabalha no card com a análise apta e o PR ainda aberto", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    expect((await readAnalysis(w, w.merger)).canMerge).toBe(true);
    expect((await readAnalysis(w, w.leitor)).canMerge).toBe(false);
    expect((await readAnalysis(w, w.merger)).mergedAt).toBeUndefined();
    await (await registry()).markCardPrMerged(w.cardId, PR.base, PR.number, 1234);
    expect(await readAnalysis(w, w.merger)).toMatchObject({ canMerge: false, mergedAt: 1234 });
  });

  it("PR já mergeado recusa com 409 already_merged, sem novo merge", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    await (await registry()).markCardPrMerged(w.cardId, PR.base, PR.number, 1234);
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("already_merged");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("quem trabalha no card sem conexão GitHub própria recebe 400 merger_sem_github, sem cair na conta do projeto", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    deliver.mockClear();
    const res = await merge(w, w.autor);
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("merger_sem_github");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("merge recusado pelo deliver volta 409 com o motivo e a saída, e o card fica onde estava", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliverResult = { merged: false, reason: "gate", branch: "dev", cardBranch: PR.branch, output: "CI vermelho" };
    onTestFinished(() => {
      deliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
    });
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "gate", error: "CI vermelho" });
    expect((await (await registry()).getCard(w.cardId))?.column).not.toBe("done");
  });

  it("card de análise no meio de um turno recusa com 409 card_working, sem merge: o que a IA commitar agora ninguém analisou", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    await (await registry()).applyCardStatus(w.cardId, "working");
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("card_working");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("dois cliques ao mesmo tempo disparam um merge só: o segundo recebe 409 merging", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliver.mockClear();
    const firstDeliver = Promise.withResolvers<void>();
    deliver.mockImplementationOnce(async () => {
      await firstDeliver.promise;
      return deliverResult;
    });
    const first = merge(w, w.merger);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const second = await merge(w, w.owner);
    firstDeliver.resolve();
    expect(second.statusCode).toBe(409);
    expect(second.json().reason).toBe("merging");
    expect((await first).statusCode).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("enquanto o merge roda o GET diz merging true, para o painel mostrar o andamento mesmo sem a resposta do clique", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    const deliverGate = Promise.withResolvers<void>();
    deliver.mockImplementationOnce(async () => {
      await deliverGate.promise;
      return deliverResult;
    });
    expect((await readAnalysis(w, w.leitor)).merging).toBe(false);
    const clicked = merge(w, w.merger);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).merging).toBe(true));
    deliverGate.resolve();
    await clicked;
    expect((await readAnalysis(w, w.leitor)).merging).toBe(false);
  });

  it("enquanto o merge roda o card do board diz analysisMerging, para o sidebar mostrar o merge fora do painel", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    const deliverGate = Promise.withResolvers<void>();
    deliver.mockImplementationOnce(async () => {
      await deliverGate.promise;
      return deliverResult;
    });
    const readBoardCard = async () =>
      (await app.inject({ method: "GET", url: `/api/cards/${w.cardId}`, headers: { cookie: w.leitor.cookie } })).json().card;
    expect((await readBoardCard()).analysisMerging).toBeUndefined();
    const clicked = merge(w, w.merger);
    await vi.waitFor(async () => expect((await readBoardCard()).analysisMerging).toBe(true));
    deliverGate.resolve();
    await clicked;
    expect((await readBoardCard()).analysisMerging).toBeUndefined();
  });

  it("merge recusado pelo deliver fica gravado no commit analisado: o GET diz o motivo e a saída antes do próximo clique", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliverResult = { merged: false, reason: "gate", branch: "dev", cardBranch: PR.branch, output: "npm test estourou 585 s" };
    onTestFinished(() => {
      deliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
    });
    await merge(w, w.merger);
    expect((await readAnalysis(w, w.leitor)).lastMergeRefusal).toMatchObject({ reason: "gate", output: "npm test estourou 585 s", by: "merger" });
  });

  it("PR mergeado fora do vibehub não carrega a recusa gravada antes: o GET não diz merge barrado de PR mergeado", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliverResult = { merged: false, reason: "gate", branch: "dev", cardBranch: PR.branch, output: "vermelho" };
    onTestFinished(() => {
      deliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
    });
    await merge(w, w.merger);
    await (await registry()).markCardPrMerged(w.cardId, PR.base, PR.number, 1234);
    const read = await readAnalysis(w, w.leitor);
    expect(read.mergedAt).toBe(1234);
    expect(read.lastMergeRefusal).toBeUndefined();
  });

  it("a recusa gravada some quando a análise passa a outro commit ou quando o merge sai", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliverResult = { merged: false, reason: "gate", branch: "dev", cardBranch: PR.branch, output: "vermelho" };
    onTestFinished(() => {
      deliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
    });
    await merge(w, w.merger);
    await saveAptWithGreenGate(aptReport(w.cardId, { analysedSha: "f".repeat(40) }));
    expect((await readAnalysis(w, w.leitor)).lastMergeRefusal).toBeUndefined();
    await merge(w, w.merger);
    expect((await readAnalysis(w, w.leitor)).lastMergeRefusal).toMatchObject({ reason: "gate" });
    deliverResult = { merged: true, reason: "merged", branch: "dev", cardBranch: "card/x" };
    await merge(w, w.merger);
    expect((await readAnalysis(w, w.leitor)).lastMergeRefusal).toBeUndefined();
  });

  it("caso real (PR #649): o PR mergeado direto no GitHub aparece mergeado já na leitura da análise, sem recusa antiga, e o freio segura o gh por um minuto", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    deliverResult = { merged: false, reason: "gate", branch: "dev", cardBranch: PR.branch, output: "gate timed out" };
    await merge(w, w.merger);
    prState = { state: "MERGED", headSha: "e".repeat(40) };
    afterPrMerged.mockImplementationOnce(async (cardId: string) => {
      await (await registry()).markCardPrMerged(cardId, PR.base, PR.number, 5678);
      return "kept" as unknown as "deleted";
    });
    readPrState.mockClear();
    const read = await readAnalysis(w, w.merger);
    expect(read).toMatchObject({ canMerge: false, mergedAt: 5678 });
    expect(read.lastMergeRefusal).toBeUndefined();
    expect(readPrState).toHaveBeenCalledTimes(1);
    expect(readPrState).toHaveBeenCalledWith(w.cardId, PR.url);
    expect(afterPrMerged).toHaveBeenCalledWith(w.cardId, PR.url, PR.base, PR.branch);
    await readAnalysis(w, w.merger);
    expect(readPrState).toHaveBeenCalledTimes(1);
  });

  it("PR ainda aberto no GitHub deixa a análise como estava", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    prState = { state: "OPEN", headSha: "e".repeat(40) };
    expect((await readAnalysis(w, w.merger)).canMerge).toBe(true);
    expect(afterPrMerged).not.toHaveBeenCalled();
  });

  it("caso real (PR #649): a análise apta roda o gate em segundo plano no commit analisado, e o clique com ele verde mergeia sem rodar o gate de novo", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    const first = await readAnalysis(w, w.leitor);
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
    expect(gateAtCommit).toHaveBeenCalledWith(w.cardId, PR.url, "e".repeat(40), PR.base);
    expect(first.mergeGate?.state).toBe("running");
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("passed"));
    deliver.mockClear();
    expect((await merge(w, w.merger)).statusCode).toBe(200);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ mergeOnly: true, expectedHeadSha: "e".repeat(40), gatePassed: true });
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
  });

  it("com o gate rodando o clique não espera por ele: 409 gate_running na hora, sem merge e sem um segundo gate", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    const gateRun = Promise.withResolvers<typeof mergeGateVerdict.answer>();
    gateAtCommit.mockImplementationOnce(async () => await gateRun.promise);
    onTestFinished(() => gateRun.resolve(mergeGateVerdict.answer));
    await readAnalysis(w, w.leitor);
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("gate_running");
    expect(deliver).not.toHaveBeenCalled();
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
  });

  it("clique sem veredito do gate (análise de antes desta versão) dispara o gate e responde gate_running, sem merge", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    const gateRun = Promise.withResolvers<typeof mergeGateVerdict.answer>();
    gateAtCommit.mockImplementationOnce(async () => await gateRun.promise);
    onTestFinished(() => gateRun.resolve(mergeGateVerdict.answer));
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("gate_running");
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("gate vermelho no commit analisado barra o clique na hora com a saída, e só o 'rodar de novo' roda outra vez", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    mergeGateVerdict.answer = { passed: false, output: "FAIL src/pix.test.ts" };
    await readAnalysis(w, w.leitor);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate).toMatchObject({ state: "failed", output: "FAIL src/pix.test.ts" }));
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "gate", error: "FAIL src/pix.test.ts" });
    expect(deliver).not.toHaveBeenCalled();
    expect(gateAtCommit).toHaveBeenCalledTimes(1);

    const rerun = (as: Person) =>
      app.inject({ method: "POST", url: `/api/cards/${w.cardId}/analysis/merge-gate`, headers: { cookie: as.cookie } });
    expect((await rerun(w.leitor)).statusCode).toBe(403);
    expect((await rerun(w.outro)).statusCode).toBe(404);
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
    mergeGateVerdict.answer = { passed: true, output: "" };
    const again = await rerun(w.merger);
    expect(again.statusCode).toBe(200);
    expect(again.json().mergeGate.state).toBe("running");
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("passed"));
    expect(gateAtCommit).toHaveBeenCalledTimes(2);
  });

  it("PR analisado em repo sem verify:changed: o veredito fica marcado e o clique responde no_verify_script, sem deliver", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    mergeGateVerdict.answer = { passed: false, output: "o repositório não tem o script verify:changed", noVerifyScript: true };
    await readAnalysis(w, w.leitor);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate).toMatchObject({ state: "failed", noVerifyScript: true }));
    deliver.mockClear();
    const res = await merge(w, w.merger);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "no_verify_script" });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("gate gravado 'rodando' por um processo que morreu (deploy) roda de novo na leitura seguinte", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    await (await import("../services/review/analysisStore.js")).saveAnalysisMergeGate({
      cardId: w.cardId, analysedSha: "e".repeat(40), state: "running", at: 1,
    });
    await readAnalysis(w, w.leitor);
    expect(gateAtCommit).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("passed"));
  });

  it("gate que nem chegou a rodar (runner fora) fica vermelho com o motivo, nunca verde", async () => {
    const w = await world();
    await saveReport(aptReport(w.cardId));
    gateAtCommit.mockRejectedValueOnce(new Error("runner down"));
    await readAnalysis(w, w.leitor);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("failed"));
    expect((await readAnalysis(w, w.leitor)).mergeGate.output).toContain("runner down");
  });

  it("o veredito vale só para o commit analisado: análise num commit novo roda o gate de novo nele", async () => {
    const w = await world();
    await saveAptWithGreenGate(aptReport(w.cardId));
    expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("passed");
    expect(gateAtCommit).not.toHaveBeenCalled();
    worktree.head = "f".repeat(40);
    prState = { state: "OPEN", headSha: "f".repeat(40) };
    await saveReport(aptReport(w.cardId, { analysedSha: "f".repeat(40) }));
    await readAnalysis(w, w.leitor);
    await vi.waitFor(() => expect(gateAtCommit).toHaveBeenCalledWith(w.cardId, PR.url, "f".repeat(40), PR.base));
  });

  it("caso real (PR #649): a análise que corrigiu e entregou prende o gate e o merge à cabeça que entregou, não ao sha do passo 1", async () => {
    const w = await world();
    const delivered = "c".repeat(40);
    worktree.head = delivered;
    prState = { state: "OPEN", headSha: delivered };
    await saveReport(aptReport(w.cardId));
    await readAnalysis(w, w.leitor);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate).toMatchObject({ state: "passed", sha: delivered }));
    expect(gateAtCommit).toHaveBeenCalledWith(w.cardId, PR.url, delivered, PR.base);
    deliver.mockClear();
    expect((await merge(w, w.merger)).statusCode).toBe(200);
    expect(deliver.mock.calls[0]![1]).toMatchObject({ mergeOnly: true, expectedHeadSha: delivered, gatePassed: true });
  });

  it("PR que andou depois da análise (cabeça diferente da worktree da análise) fica vermelho sem rodar o gate, e o clique não mergeia", async () => {
    const w = await world();
    worktree.head = "c".repeat(40);
    prState = { state: "OPEN", headSha: "d".repeat(40) };
    await saveReport(aptReport(w.cardId));
    await readAnalysis(w, w.leitor);
    await vi.waitFor(async () => expect((await readAnalysis(w, w.leitor)).mergeGate?.state).toBe("failed"));
    expect((await readAnalysis(w, w.leitor)).mergeGate.output).toMatch(/andou depois da análise/);
    expect(gateAtCommit).not.toHaveBeenCalled();
    deliver.mockClear();
    expect((await merge(w, w.merger)).statusCode).toBe(409);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each<[string, (w: World) => Promise<void>]>([
    ["análise não apta", async (w) => saveReport(aptReport(w.cardId, { stage: "analysed" }))],
    ["card de análise no meio de um turno", async (w) => {
      await saveReport(aptReport(w.cardId));
      await (await registry()).applyCardStatus(w.cardId, "working");
    }],
  ])("%s não dispara o gate na leitura", async (_case, arrange) => {
    const w = await world();
    await arrange(w);
    await readAnalysis(w, w.leitor);
    expect(gateAtCommit).not.toHaveBeenCalled();
  });
});

describe("conversa da frota da análise pela rota", () => {
  const conversation = (): FleetConversation => ({
    runId: "wf_abc1", finished: false,
    agents: [
      { id: "a01f", label: "revisão:security", phase: "Revisão", status: "done", model: "claude-sonnet-5-5" },
      { id: "a02f", label: "juiz", phase: "Julgamento", status: "running", model: "opus" },
      { id: "a03f", label: "contexto", phase: "Contexto", status: "done" },
    ],
    items: [{ agentId: "a01f", at: 1, kind: "text", text: "o token vaza no log" }],
  });
  const read = async (w: World, as: Person) =>
    await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/analysis/conversation`, headers: { cookie: as.cookie } });

  it("quem só vê o card lê a conversa da frota, lida do diretório de transcrições do card, com o modelo pelo nome da versão", async () => {
    const w = await world();
    fleetConversation.answer = conversation();
    onTestFinished(() => {
      fleetConversation.answer = null;
    });
    readFleetConversation.mockClear();
    const res = await read(w, w.leitor);
    expect(res.statusCode).toBe(200);
    expect(readFleetConversation).toHaveBeenCalledTimes(1);
    expect(readFleetConversation.mock.calls[0]![0]).toMatch(/\/projects\//);
    expect(res.json().conversation).toEqual({
      runId: "wf_abc1", finished: false,
      agents: [
        { id: "a01f", label: "revisão:security", phase: "Revisão", status: "done", modelLabel: "Sonnet 5.5" },
        { id: "a02f", label: "juiz", phase: "Julgamento", status: "running", modelLabel: "Opus" },
        { id: "a03f", label: "contexto", phase: "Contexto", status: "done" },
      ],
      items: [{ agentId: "a01f", at: 1, kind: "text", text: "o token vaza no log" }],
    });
  });

  it("card sem frota responde conversation: null", async () => {
    const w = await world();
    const res = await read(w, w.owner);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ conversation: null });
  });

  it("quem não alcança o card recebe 404, sem ler o runner", async () => {
    const w = await world();
    readFleetConversation.mockClear();
    expect((await read(w, w.outro)).statusCode).toBe(404);
    expect(readFleetConversation).not.toHaveBeenCalled();
  });

  it("runner que não responde volta 502 com o motivo, nunca uma conversa vazia", async () => {
    const w = await world();
    readFleetConversation.mockRejectedValueOnce(new Error("runner parado"));
    const res = await read(w, w.owner);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "runner parado" });
  });
});

describe("conversa de uma rodada da frota do revisor pela rota", () => {
  const roundConversation = (): FleetConversation => ({
    runId: "wf_abc12", finished: false,
    agents: [{ id: "a01f", label: "revisão:security", phase: "Revisão", status: "running", model: "claude-opus-5-5" }],
    items: [{ agentId: "a01f", at: 1, kind: "text", text: "Vou conferir se o runId é validado." }],
  });
  const read = async (people: World, viewer: Person, runIdAndQuery = "wf_abc12") =>
    await app.inject({ method: "GET", url: `/api/cards/${people.cardId}/review/conversation/${runIdAndQuery}`, headers: { cookie: viewer.cookie } });

  it("quem só vê o card lê as falas daquela rodada, do diretório de transcrições do card revisor", async () => {
    const people = await world();
    const review = (await startReview(people)).json().review as { reviewerCardId: string };
    fleetConversation.answer = roundConversation();
    onTestFinished(() => {
      fleetConversation.answer = null;
    });
    readFleetConversation.mockClear();
    const res = await read(people, people.leitor);
    expect(res.statusCode).toBe(200);
    expect(res.json().conversation).toEqual({
      runId: "wf_abc12", finished: false,
      agents: [{ id: "a01f", label: "revisão:security", phase: "Revisão", status: "running", modelLabel: "Opus 5.5" }],
      items: [{ agentId: "a01f", at: 1, kind: "text", text: "Vou conferir se o runId é validado." }],
    });
    expect(readFleetConversation).toHaveBeenCalledTimes(1);
    const [transcriptDir, runId] = readFleetConversation.mock.calls[0]!;
    expect(runId).toBe("wf_abc12");
    expect(transcriptDir).toContain(review.reviewerCardId.slice(0, 4));
  });

  it("rodada que o card revisor não tem mais responde conversation: null", async () => {
    const people = await world();
    await startReview(people);
    const res = await read(people, people.leitor);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ conversation: null });
  });

  it("o erro de runId fora do formato que a leitura lança vira 400", async () => {
    const people = await world();
    await startReview(people);
    const { InvalidWorkflowIdError } = await import("../services/sdk/workflowProbe.js");
    readFleetConversation.mockRejectedValueOnce(new InvalidWorkflowIdError("invalid workflow run id"));
    const res = await read(people, people.leitor, encodeURIComponent("x;rm"));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toHaveProperty("error");
  });

  it("pr fora do formato responde 400 e PR sem revisão responde 404, sem ir ao runner", async () => {
    const people = await world();
    await startReview(people);
    readFleetConversation.mockClear();
    expect((await read(people, people.leitor, "wf_abc12?pr=abc")).statusCode).toBe(400);
    expect((await read(people, people.leitor, `wf_abc12?pr=${PR.number + 1}`)).statusCode).toBe(404);
    expect(readFleetConversation).not.toHaveBeenCalled();
  });

  it("quem não alcança o card recebe 404, sem ler o runner", async () => {
    const people = await world();
    await startReview(people);
    readFleetConversation.mockClear();
    expect((await read(people, people.outro)).statusCode).toBe(404);
    expect(readFleetConversation).not.toHaveBeenCalled();
  });

  it("runner que não responde volta 502 com o motivo", async () => {
    const people = await world();
    await startReview(people);
    readFleetConversation.mockRejectedValueOnce(new Error("runner parado"));
    const res = await read(people, people.leitor);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "runner parado" });
  });
});

describe("rodada nova da análise pela rota", () => {
  const ANALYSED = "e".repeat(40);
  const DELIVERED = "d".repeat(40);
  const PR_HEAD_WITH_NEW_COMMIT = "f".repeat(40);
  const ANALYSIS_PR = { ...PR, branch: "feat/x" };

  async function analysisCardOf(w: World, over: Partial<AnalysisReport> = {}): Promise<string> {
    const reg = await registry();
    const card = await reg.createAnalysisCard({ projectId: w.projectId, accountSlug: undefined, prBranch: ANALYSIS_PR.branch, title: "Análise PR #7", ownerUserId: w.owner.id });
    await reg.recordCardPr(card.id, ANALYSIS_PR);
    for (const [who, level] of [[w.autor, "work"], [w.leitor, "view"]] as const) {
      const res = await app.inject({
        method: "POST", url: `/api/cards/${card.id}/shares`, headers: { cookie: w.owner.cookie }, payload: { userId: who.id, level },
      });
      expect(res.statusCode).toBe(200);
    }
    const analysisStore = await import("../services/review/analysisStore.js");
    const report: AnalysisReport = {
      cardId: card.id, prUrl: ANALYSIS_PR.url, prNumber: 7, analysedSha: ANALYSED, deliveredSha: DELIVERED, stage: "done", summary: "s",
      dimensions: ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const })),
      findings: [{ id: "f1", severity: "blocking", dimension: "codeReview", status: "open", title: "t", problem: "p", fix: "x" }],
      refutedCount: 0, updatedAt: 1, ...over,
    };
    await analysisStore.saveAnalysis(card.id, () => ({ report, archiveCurrent: false }));
    await analysisStore.saveAnalysisRoles({ cardId: card.id, reviewerUserId: w.revisor.id });
    return card.id;
  }
  const askRound = async (cardId: string, as: Person) =>
    await app.inject({ method: "POST", url: `/api/cards/${cardId}/analysis/rounds`, headers: { cookie: as.cookie } });
  const readAnalysis = async (cardId: string, as: Person) =>
    await app.inject({ method: "GET", url: `/api/cards/${cardId}/analysis`, headers: { cookie: as.cookie } });

  beforeEach(() => {
    prState = { state: "OPEN", headSha: PR_HEAD_WITH_NEW_COMMIT };
    send.mockClear();
    readPrState.mockClear();
  });

  it.each([
    ["dono", "owner", 200],
    ["quem trabalha no card", "autor", 200],
    ["quem só vê o card", "leitor", 403],
    ["quem não alcança o card", "outro", 404],
  ] as const)("%s pede a rodada: %s", async (_case, who, status) => {
    const w = await world();
    const cardId = await analysisCardOf(w);
    const res = await askRound(cardId, w[who]);
    expect(res.statusCode).toBe(status);
    if (status === 200) {
      expect(res.json()).toEqual({ round: 2, delivered: true });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![1]).toContain("rodada 2");
    } else {
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("recusa vira 409 no formato de erro das rotas, com o código na frente da mensagem", async () => {
    const w = await world();
    const cardId = await analysisCardOf(w);
    prState = { state: "OPEN", headSha: DELIVERED };
    const res = await askRound(cardId, w.autor);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: expect.stringMatching(/^sem_commit_novo: /) });
  });

  it("card que não é de análise responde 404", async () => {
    const w = await world();
    const res = await askRound(w.cardId, w.autor);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: expect.stringMatching(/^nao_e_analise: /) });
  });

  it("painel lista as rodadas anteriores e libera o botão com commit novo", async () => {
    const w = await world();
    const cardId = await analysisCardOf(w);
    await askRound(cardId, w.autor);
    const analysisStore = await import("../services/review/analysisStore.js");
    const round2: AnalysisReport = {
      cardId, prUrl: ANALYSIS_PR.url, prNumber: 7, analysedSha: PR_HEAD_WITH_NEW_COMMIT, deliveredSha: PR_HEAD_WITH_NEW_COMMIT,
      stage: "done", round: 2, summary: "s2", dimensions: ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const })),
      findings: [], refutedCount: 0, updatedAt: 2,
    };
    await analysisStore.saveAnalysis(cardId, () => ({ report: round2, archiveCurrent: true }));
    prState = { state: "OPEN", headSha: "c".repeat(40) };
    const read = (await readAnalysis(cardId, w.autor)).json();
    expect(read.analysis.round).toBe(2);
    expect(read.previousRounds.map((previous: AnalysisReport) => previous.analysedSha)).toEqual([ANALYSED]);
    expect(read.previousRounds[0]).toMatchObject({ verdict: "not_apt" });
    expect(read.previousRounds[0].nextRound).toBeUndefined();
    expect(read.canRequestRound).toBe(true);
    expect((await readAnalysis(cardId, w.leitor)).json().canRequestRound).toBe(false);
  });

  it("sem commit novo, com rodada pedida ou com o card concluído o botão não aparece", async () => {
    const w = await world();
    prState = { state: "OPEN", headSha: DELIVERED };
    const withoutNewCommit = await analysisCardOf(w);
    expect((await readAnalysis(withoutNewCommit, w.autor)).json().canRequestRound).toBe(false);
    prState = { state: "OPEN", headSha: PR_HEAD_WITH_NEW_COMMIT };
    const asked = await analysisCardOf(w, { nextRound: { round: 2, sinceSha: DELIVERED, requestedBy: "autor", at: 1 } });
    expect((await readAnalysis(asked, w.autor)).json().canRequestRound).toBe(false);
    const concluded = await analysisCardOf(w);
    await (await registry()).updateCard(concluded, { column: "done" });
    expect((await readAnalysis(concluded, w.autor)).json().canRequestRound).toBe(false);
  });

  it("head do PR lido antes do relatório concluído não libera o botão: o card pode ter acabado de entregar", async () => {
    const w = await world();
    const cardId = await analysisCardOf(w, { stage: "analysed", deliveredSha: undefined });
    await readAnalysis(cardId, w.autor);
    const analysisStore = await import("../services/review/analysisStore.js");
    const saved = (await analysisStore.getAnalysis(cardId))!;
    const doneAfterTheRead = { ...saved, stage: "done" as const, deliveredSha: DELIVERED, updatedAt: Date.now() + 1_000 };
    await analysisStore.saveAnalysis(cardId, () => ({ report: doneAfterTheRead, archiveCurrent: false }));
    expect((await readAnalysis(cardId, w.autor)).json().canRequestRound).toBe(false);
  });

  it("PR fechado sem merge não libera o botão", async () => {
    const w = await world();
    prState = { state: "CLOSED", headSha: PR_HEAD_WITH_NEW_COMMIT };
    const cardId = await analysisCardOf(w);
    expect((await readAnalysis(cardId, w.autor)).json().canRequestRound).toBe(false);
  });

  it("análise aberta antes das rodadas (sem revisor guardado) não mostra o botão que recusaria", async () => {
    const w = await world();
    const cardId = await analysisCardOf(w);
    const analysisStore = await import("../services/review/analysisStore.js");
    const reg = await registry();
    const legacy = await reg.createAnalysisCard({ projectId: w.projectId, accountSlug: undefined, prBranch: ANALYSIS_PR.branch, title: "Análise antiga" });
    await reg.recordCardPr(legacy.id, ANALYSIS_PR);
    const saved = (await analysisStore.getAnalysis(cardId))!;
    await analysisStore.saveAnalysis(legacy.id, () => ({ report: { ...saved, cardId: legacy.id }, archiveCurrent: false }));
    expect((await readAnalysis(legacy.id, w.owner)).json().canRequestRound).toBe(false);
  });

  it("vinte leituras seguidas do painel leem o GitHub uma vez", async () => {
    const w = await world();
    const cardId = await analysisCardOf(w);
    await Array.from({ length: 20 }).reduce<Promise<unknown>>(async (previousRead) => {
      await previousRead;
      return await readAnalysis(cardId, w.autor);
    }, Promise.resolve());
    expect(readPrState).toHaveBeenCalledTimes(1);
  });
});
