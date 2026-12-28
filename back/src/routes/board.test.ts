import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

let dir = "";
let app: FastifyInstance;
let cookie = "";

const RUNNER_TOKEN = "runner-token-abcdef";

/** The status hook's only side effect on the runner: the deferred restart of a flagged card. */
const restartCard = vi.fn(async (id: string) => ({ id }));
/** Creating a card kicks the workspace off in the BACKGROUND — the runner is not part of this suite. */
const prepareCard = vi.fn(async (id: string) => ({ id }));
/** Session side effects of a DRAG between columns. The pause still writes the board for real, so
 *  the response the route sends back is the honest one. */
const pauseCard = vi.fn(async (id: string) => (await registry()).pauseCard(id, { effective: true }));
const resumeCard = vi.fn(async (id: string) => ({ id }));
/** Ending the tmux sessions of a card — what a pause that comes DUE has to do in the runner. */
const killCardSession = vi.fn(async () => undefined);
/** The card purge a deleted PROJECT cascades into (its own tests live next to the purge). */
const purgeRemovedCards = vi.fn(async () => []);
/** The PR-review store read the board listings use — the real one, counted (one read per request). */
const listReviewsFollowedBy = vi.fn();

/** The registry the running app is using (same module instance — boot() resets the graph first). */
async function registry(): Promise<typeof import("../services/board/registry.js")> {
  return await import("../services/board/registry.js");
}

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
    runnerToken: vi.fn(async () => RUNNER_TOKEN),
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true,
      container: "vibehub-runner", host: "this machine",
    })),
  }));
  vi.doMock("../services/board/workspace.js", async () => {
    const actual = await vi.importActual<typeof import("../services/board/workspace.js")>("../services/board/workspace.js");
    return { ...actual, restartCard, prepareCard, pauseCard, resumeCard, killCardSession };
  });
  vi.doMock("../services/board/purge.js", async () => {
    const actual = await vi.importActual<typeof import("../services/board/purge.js")>("../services/board/purge.js");
    return { ...actual, purgeRemovedCards };
  });
  vi.doMock("../services/review/store.js", async () => {
    const actual = await vi.importActual<typeof import("../services/review/store.js")>("../services/review/store.js");
    listReviewsFollowedBy.mockImplementation(actual.listReviewsFollowedBy);
    return { ...actual, listReviewsFollowedBy };
  });
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

async function signIn(): Promise<string> {
  const res = await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  });
  return `vibehub_session=${res.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
}

async function makeProject(name = "vibehub"): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } });
  return res.json().project.id as string;
}

async function makeCard(projectId: string, title = "first card"): Promise<string> {
  const res = await app.inject({
    method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title },
  });
  return res.json().card.id as string;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-board-routes-"));
  vi.clearAllMocks();
  app = await boot();
  cookie = await signIn();
});
afterEach(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

describe("projects", () => {
  it("creates, lists and deletes", async () => {
    const id = await makeProject();
    const list = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(list.json().projects).toHaveLength(1);
    const del = await app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers: { cookie } });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } })).json().projects).toHaveLength(0);
  });

  it("cascades to its cards AND purges each of them (deleting a project is not a way around it)", async () => {
    const id = await makeProject();
    await makeCard(id, "one");
    await makeCard(id, "two");
    const del = await app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers: { cookie } });
    expect(del.json().cards).toHaveLength(2);
    // The purge runs in the background (a project with thirty cards must not hold the request
    // open), so what is asserted here is that it was HANDED the cards and the project record —
    // without that record their paths in the runner cannot be derived. The purge itself is pinned
    // in services/board/purge.test.ts.
    expect(purgeRemovedCards).toHaveBeenCalledTimes(1);
    const [cards, project] = purgeRemovedCards.mock.calls[0] as [unknown[], { id: string }];
    expect(cards).toHaveLength(2);
    expect(project.id).toBe(id);
  });

  it("400s a project with no name and 404s an unknown id", async () => {
    const bad = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: " " } });
    expect(bad.statusCode).toBe(400);
    const missing = await app.inject({
      method: "PATCH", url: "/api/projects/does-not-exist", headers: { cookie }, payload: { name: "x" },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("rejects a repository name that is not owner/repo", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "p", repoFullName: "not-a-repo; rm -rf /" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("reorders the sidebar", async () => {
    const first = await makeProject("first");
    await makeProject("second");
    const res = await app.inject({
      method: "PATCH", url: `/api/projects/${first}/order`, headers: { cookie }, payload: { position: 1 },
    });
    expect(res.json().projects.map((p: { name: string }) => p.name)).toEqual(["second", "first"]);
  });

  it("400s a bogus position", async () => {
    const id = await makeProject();
    const res = await app.inject({
      method: "PATCH", url: `/api/projects/${id}/order`, headers: { cookie }, payload: { position: -1 },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("cards", () => {
  it("creates a card in the backlog with derived session and worktree names", async () => {
    const projectId = await makeProject();
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "Refatorar Ação!" },
    });
    const card = res.json().card;
    expect(card.column).toBe("backlog");
    expect(card.tmuxSession).toMatch(/^card-[0-9a-f]{8}$/);
    expect(card.worktreeSlug).toMatch(/^[a-z0-9-]+$/);
  });

  it("applies optional fields through the same validation an edit uses", async () => {
    const projectId = await makeProject();
    const ok = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie },
      payload: { projectId, title: "with model", model: "opus", effort: "high" },
    });
    expect(ok.json().card).toMatchObject({ model: "opus", effort: "high" });
    const bad = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie },
      payload: { projectId, title: "bad model", model: "gpt-9" },
    });
    expect(bad.statusCode).toBe(400);
    // All-or-nothing: a refused optional field must not leave the bare card behind on the board.
    const cards = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards;
    expect(cards.map((c: { title: string }) => c.title)).not.toContain("bad model");
  });

  it("404s an unknown card and 400s an unknown project", async () => {
    expect((await app.inject({ method: "GET", url: "/api/cards/nope", headers: { cookie } })).statusCode).toBe(404);
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId: "nope", title: "x" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a branch name carrying shell metacharacters", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId);
    const res = await app.inject({
      method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { branch: "feat/x; rm -rf /" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("creating a card PRE-PROVISIONS its workspace in the background (instant first open)", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId, "brand new");
    // The response does not wait for the runner...
    expect(prepareCard).toHaveBeenCalledWith(id, expect.any(String));
    // ...and a failing prepare never turns into a failed creation.
    prepareCard.mockRejectedValueOnce(new Error("docker is down"));
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "another" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("dragging a card INTO Paused really pauses it (the session is not left running)", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId);
    await (await registry()).applyOpenTerminal(id);

    const res = await app.inject({
      method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { column: "paused", position: 0 },
    });
    expect(res.statusCode).toBe(200);
    expect(pauseCard).toHaveBeenCalledWith(id, expect.any(String));
    expect(res.json().card.column).toBe("paused");
    expect(res.json().card.pausedAt).toBeTypeOf("number");
  });

  it("dragging a card that never ran into Paused just moves it — there is nothing to end", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId);
    const res = await app.inject({
      method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { column: "paused" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().card.column).toBe("paused");
    expect(pauseCard).not.toHaveBeenCalled();
  });

  it("dragging a paused card back to Waiting RESUMES it; Backlog and Done leave it dormant", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId);
    const reg = await registry();
    await reg.applyOpenTerminal(id);
    await reg.pauseCard(id);

    const res = await app.inject({
      method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { column: "waiting", position: 0 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().card.column).toBe("waiting");
    expect(resumeCard).toHaveBeenCalledWith(id, expect.any(String));

    // Back to paused, then dropped in the backlog: a card parked there stays parked.
    await reg.pauseCard(id);
    resumeCard.mockClear();
    await app.inject({
      method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { column: "backlog" },
    });
    expect(resumeCard).not.toHaveBeenCalled();
  });

  it("a rename or a move between live columns touches no session at all", async () => {
    const projectId = await makeProject();
    const id = await makeCard(projectId);
    await (await registry()).applyOpenTerminal(id);
    await app.inject({ method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { title: "renamed" } });
    await app.inject({ method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: { column: "working" } });
    expect(pauseCard).not.toHaveBeenCalled();
    expect(resumeCard).not.toHaveBeenCalled();
  });

  it("lists cards per project", async () => {
    const a = await makeProject("a");
    const b = await makeProject("b");
    await makeCard(a, "a1");
    await makeCard(b, "b1");
    const res = await app.inject({ method: "GET", url: `/api/projects/${a}/cards`, headers: { cookie } });
    expect(res.json().cards.map((c: { title: string }) => c.title)).toEqual(["a1"]);
  });
});

describe("revisão de PR no board", () => {
  /** A review recorded directly in the store (the routes and the orchestrator have their own tests). */
  async function review(cardId: string, projectId: string, over: { id: string; phase: string; createdAt: number; round?: number; prNumber?: number; hubCardId?: string }) {
    const store = await import("../services/review/store.js");
    await store.insertReview({
      cardId, projectId, prNumber: over.prNumber ?? 7, prUrl: "https://github.com/acme/w/pull/7", prBranch: "card/x", base: "dev",
      reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "rc", round: over.round ?? 1,
      findings: [], log: [], nudges: 0, updatedAt: over.createdAt, ...over,
    } as never);
  }

  it("card do revisor não aparece na lista e o do autor traz o resumo da revisão", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    const otherId = await makeCard(projectId, "sem revisão");
    const reg = await registry();
    await reg.createAccount({ name: "Mussa" });
    const reviewerCard = await reg.createReviewerCard({
      authorCard: (await reg.getCard(authorId))!, reviewerAccountSlug: "mussa", prBranch: "card/login-ab12", title: "Revisão PR #7 · login",
    });
    await review(authorId, projectId, { id: "r-old", phase: "merged", createdAt: 1_000, prNumber: 6 });
    await review(authorId, projectId, { id: "r-new", phase: "fixing", createdAt: 2_000, round: 2 });

    for (const url of ["/api/cards", `/api/projects/${projectId}/cards`]) {
      listReviewsFollowedBy.mockClear();
      const cards = (await app.inject({ method: "GET", url, headers: { cookie } })).json().cards as
        { id: string; review?: unknown }[];
      expect(cards.map((c) => c.id).sort()).toEqual([authorId, otherId].sort());
      expect(cards.some((c) => c.id === reviewerCard.id)).toBe(false);
      // the most recent one, only the summary (the findings list and the log stay in the review's GET)
      expect(cards.find((c) => c.id === authorId)!.review).toEqual({ id: "r-new", prNumber: 7, phase: "fixing", round: 2 });
      expect(cards.find((c) => c.id === otherId)!.review).toBeUndefined();
      // one store read per request, not one per card
      expect(listReviewsFollowedBy).toHaveBeenCalledTimes(1);
    }
    // the reviewer's card stays reachable by id (the panel opens its session)
    expect((await app.inject({ method: "GET", url: `/api/cards/${reviewerCard.id}`, headers: { cookie } })).statusCode).toBe(200);
  });

  it("caso real (PR #633): PR anexado com card de correção — o resumo diz qual card corrige e qual só acompanha", async () => {
    const projectId = await makeProject();
    const hubId = await makeCard(projectId, "PR #633");
    const fixId = await makeCard(projectId, "Correção PR #633");
    const ownId = await makeCard(projectId, "login");
    await review(fixId, projectId, { id: "r-633", phase: "reviewing", createdAt: 1_000, prNumber: 633, hubCardId: hubId });
    await review(ownId, projectId, { id: "r-own", phase: "reviewing", createdAt: 1_000 });

    const cards = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards as
      { id: string; review?: unknown }[];
    const summaryOf = (cardId: string) => cards.find((card) => card.id === cardId)?.review;
    expect(summaryOf(fixId)).toEqual({ id: "r-633", prNumber: 633, phase: "reviewing", round: 1, side: "author" });
    expect(summaryOf(hubId)).toEqual({ id: "r-633", prNumber: 633, phase: "reviewing", round: 1, side: "hub" });
    expect(summaryOf(ownId)).toEqual({ id: "r-own", prNumber: 7, phase: "reviewing", round: 1 });
  });

  it("o resumo conta as dúvidas sem decisão humana (a linha diz 'aguardando decisão')", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    await review(authorId, projectId, {
      id: "r-q", phase: "reviewing", createdAt: 1_000,
      findings: [
        { id: "f1", severity: "question", title: "expira?", status: "open", introducedInRound: 1 },
        { id: "f2", severity: "question", title: "cache?", status: "dropped", introducedInRound: 1, humanDecision: "drop" },
        { id: "f3", severity: "blocking", title: "vaza", status: "open", introducedInRound: 1 },
      ],
    } as never);
    const listed = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards[0];
    expect(listed.review).toEqual({ id: "r-q", prNumber: 7, phase: "reviewing", round: 1, pendingQuestions: 1 });
    const one = (await app.inject({ method: "GET", url: `/api/cards/${authorId}`, headers: { cookie } })).json().card;
    expect(one.review).toEqual(listed.review);
  });

  it("revisão pronta com a IA do autor num turno: o resumo leva authorWorking (a linha diz 'IA trabalhando')", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    await review(authorId, projectId, { id: "r-ready", phase: "ready", createdAt: 1_000 });
    const read = async () => (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards[0].review;
    expect(await read()).toEqual({ id: "r-ready", prNumber: 7, phase: "ready", round: 1 });
    await (await registry()).applyCardStatus(authorId, "working");
    expect(await read()).toEqual({ id: "r-ready", prNumber: 7, phase: "ready", round: 1, authorWorking: true });
  });

  it("caso real (PR #247): pronta com o gate do merge vermelho ou rodando no commit aprovado — o resumo leva mergeGateState (corrigindo sozinho ≠ falhou)", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    const sha = "a".repeat(40);
    await review(authorId, projectId, {
      id: "r-gate", phase: "ready", createdAt: 1_000, reviewedSha: sha, mergeGate: { sha, state: "failed", output: "CI do PR vermelho: back", at: 1 },
    } as never);
    const read = async () => (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards[0].review;
    // a red that still comes back on its own (the author's AI is fixing it): the line says it is fixing, not "falhou"
    expect(await read()).toEqual({ id: "r-gate", prNumber: 7, phase: "ready", round: 1, mergeGateState: "fixing" });
    const store = await import("../services/review/store.js");
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "failed", at: 2, failures: 4, exhausted: true }; });
    expect(await read()).toMatchObject({ mergeGateState: "failed" });
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "running", at: 2 }; });
    expect(await read()).toMatchObject({ mergeGateState: "running" });
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "failed", at: 2, failures: 1, conflict: true }; });
    expect(await read()).toMatchObject({ mergeGateState: "conflict" });
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "failed", at: 2, failures: 4, conflict: true, exhausted: true }; });
    expect(await read()).toMatchObject({ mergeGateState: "conflictFailed" });
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "failed", at: 2, failures: 1, exhausted: true, noVerifyScript: true }; });
    expect(await read()).toMatchObject({ mergeGateState: "noVerifyScript" });
    const gateRecordedBeforeVerifyScript = { sha, state: "failed" as const, at: 2, failures: 1, exhausted: true as const, noCi: true };
    await store.mutateReview("r-gate", (r) => { Object.assign(r, { mergeGate: gateRecordedBeforeVerifyScript }); });
    expect(await read()).toMatchObject({ mergeGateState: "failed" });
    // green, or a verdict from a commit that is not the approved one: the line goes back to "pronto pra merge"
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha, state: "passed", at: 3 }; });
    expect(await read()).toEqual({ id: "r-gate", prNumber: 7, phase: "ready", round: 1 });
    await store.mutateReview("r-gate", (r) => { r.mergeGate = { sha: "b".repeat(40), state: "failed", at: 4 }; });
    expect((await read()).mergeGateState).toBeUndefined();
  });

  it("revisão cancelada some do resumo; mergeada continua (a linha diz mergeado)", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    await review(authorId, projectId, { id: "r-merged", phase: "merged", createdAt: 1_000, prNumber: 6 });
    await review(authorId, projectId, { id: "r-cancel", phase: "cancelled", createdAt: 2_000 });
    const card = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards[0];
    expect(card.review).toEqual({ id: "r-merged", prNumber: 6, phase: "merged", round: 1 });

    const only = await makeCard(projectId, "só cancelada");
    await review(only, projectId, { id: "r-only", phase: "cancelled", createdAt: 3_000 });
    const cards = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards as
      { id: string; review?: unknown }[];
    expect(cards.find((c) => c.id === only)!.review).toBeUndefined();
  });

  it("GET /api/cards/:id traz o mesmo resumo da revisão que a lista (o deep link não pisca 'sem revisão')", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    await review(authorId, projectId, { id: "r-old", phase: "merged", createdAt: 1_000, prNumber: 6 });
    await review(authorId, projectId, { id: "r-new", phase: "fixing", createdAt: 2_000, round: 2 });
    await review(authorId, projectId, { id: "r-cancel", phase: "cancelled", createdAt: 3_000 });

    listReviewsFollowedBy.mockClear();
    const one = (await app.inject({ method: "GET", url: `/api/cards/${authorId}`, headers: { cookie } })).json().card;
    // the same rule as the list: the most recent one that was not cancelled, only the summary
    expect(one.review).toEqual({ id: "r-new", prNumber: 7, phase: "fixing", round: 2 });
    expect(one.id).toBe(authorId);
    const listed = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards
      .find((c: { id: string }) => c.id === authorId);
    expect(one.review).toEqual(listed.review);

    // no review (or only a cancelled one): the field does not exist
    const bare = await makeCard(projectId, "sem revisão");
    expect((await app.inject({ method: "GET", url: `/api/cards/${bare}`, headers: { cookie } })).json().card.review).toBeUndefined();
    await review(bare, projectId, { id: "r-only", phase: "cancelled", createdAt: 4_000 });
    expect((await app.inject({ method: "GET", url: `/api/cards/${bare}`, headers: { cookie } })).json().card.review).toBeUndefined();
  });

  it("reviewOf e prs no corpo do POST e do PATCH são ignorados", async () => {
    const projectId = await makeProject();
    const authorId = await makeCard(projectId, "login");
    const smuggled = { reviewOf: authorId, prs: [{ number: 1, url: "https://github.com/acme/w/pull/1", base: "dev", branch: "b", openedAt: 1 }] };

    const created = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "intruso", ...smuggled },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().card.reviewOf).toBeUndefined();
    expect(created.json().card.prs).toBeUndefined();
    const id = created.json().card.id as string;
    // it stays in the list: it did not become a reviewer card
    const listed = (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards as { id: string }[];
    expect(listed.some((c) => c.id === id)).toBe(true);

    const patched = await app.inject({ method: "PATCH", url: `/api/cards/${id}`, headers: { cookie }, payload: smuggled });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().card.reviewOf).toBeUndefined();
    expect(patched.json().card.prs).toBeUndefined();

    // and the PATCH neither undoes a reviewer card nor erases an author's recorded PR
    const reg = await registry();
    await reg.createAccount({ name: "Mussa" });
    await reg.recordCardPr(authorId, { number: 7, url: "https://github.com/acme/w/pull/7", base: "dev", branch: "card/login-ab12" });
    const reviewer = await reg.createReviewerCard({
      authorCard: (await reg.getCard(authorId))!, reviewerAccountSlug: "mussa", prBranch: "card/login-ab12", title: "Revisão",
    });
    await app.inject({ method: "PATCH", url: `/api/cards/${reviewer.id}`, headers: { cookie }, payload: { reviewOf: null } });
    await app.inject({ method: "PATCH", url: `/api/cards/${authorId}`, headers: { cookie }, payload: { prs: [] } });
    expect((await reg.getCard(reviewer.id))?.reviewOf).toBe(authorId);
    expect((await reg.getCard(authorId))?.prs).toMatchObject([{ number: 7 }]);
  });
});

describe("status callback", () => {
  async function postStatus(card: string, status: string, token?: string) {
    return await app.inject({
      method: "POST", url: "/api/runner/status",
      headers: token ? { "x-vibehub-token": token } : {},
      payload: { card, status },
    });
  }

  async function postPromptSubmitted(card: string) {
    return await app.inject({
      method: "POST", url: "/api/runner/status",
      headers: { "x-vibehub-token": RUNNER_TOKEN, accept: "text/plain" },
      payload: { card, status: "working" },
    });
  }

  it("401s without the service token — and a session cookie is NOT enough", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    expect((await postStatus(card, "working")).statusCode).toBe(401);
    const withCookie = await app.inject({
      method: "POST", url: "/api/runner/status", headers: { cookie }, payload: { card, status: "working" },
    });
    expect(withCookie.statusCode).toBe(401);
  });

  it("a lista de cards devolve a última fala depois que o prompt do usuário abre o turno e o agente o fecha", async () => {
    const projectId = await makeProject();
    const cardId = await makeCard(projectId);
    const listCards = async () => (await app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards;
    expect((await listCards())[0].lastMessageAt).toBeUndefined();
    await postPromptSubmitted(cardId);
    const [duringTurn] = await listCards();
    expect(duringTurn).toMatchObject({ id: cardId, lastMessageAt: expect.any(Number), lastMessageFrom: "user" });
    await postStatus(cardId, "waiting", RUNNER_TOKEN);
    const [afterTurn] = await listCards();
    expect(afterTurn.lastMessageFrom).toBe("agent");
    expect(afterTurn.lastMessageAt).toBeGreaterThanOrEqual(duringTurn.lastMessageAt);
  });

  it("o aviso de trabalhando que não vem do envio de um prompt não grava fala do usuário", async () => {
    const projectId = await makeProject();
    const cardId = await makeCard(projectId);
    await postStatus(cardId, "working", RUNNER_TOKEN);
    const card = await (await registry()).getCard(cardId);
    expect(card?.status).toBe("working");
    expect(card?.lastMessageFrom).toBeUndefined();
  });

  it("o prompt enviado no meio de um turno já aberto também grava a fala do usuário", async () => {
    const projectId = await makeProject();
    const cardId = await makeCard(projectId);
    await postStatus(cardId, "working", RUNNER_TOKEN);
    await postPromptSubmitted(cardId);
    expect((await (await registry()).getCard(cardId))?.lastMessageFrom).toBe("user");
  });

  it("o prompt com token errado não grava fala nenhuma", async () => {
    const projectId = await makeProject();
    const cardId = await makeCard(projectId);
    const refused = await app.inject({
      method: "POST", url: "/api/runner/status",
      headers: { "x-vibehub-token": "token-errado", accept: "text/plain" }, payload: { card: cardId, status: "working" },
    });
    expect(refused.statusCode).toBe(401);
    expect((await (await registry()).getCard(cardId))?.lastMessageAt).toBeUndefined();
  });

  it("ignora um waiting atrasado enquanto o chat nativo tem turno rodando — e aplica quando o turno fecha", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const { EventEmitter } = await import("node:events");
    const manager = await import("../services/sdk/manager.js");
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, kill: () => {},
      stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end: () => {} }),
    });
    manager.setDriverSpawnerForTesting(() => child as never);
    try {
      const session = manager.ensureDriverSession({ cardId: card, label: "t", command: { file: "docker", args: [] } });
      manager.dispatchClientFrame(session, `{"type":"user","text":"oi"}`);
      await vi.waitFor(async () => expect((await (await registry()).getCard(card))?.status).toBe("working"));

      await postStatus(card, "waiting", RUNNER_TOKEN);
      expect((await (await registry()).getCard(card))?.status).toBe("working");

      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", isError: false }) + "\n"));
      expect((await postStatus(card, "waiting", RUNNER_TOKEN)).json()).toEqual({ ok: true, applied: true });
      expect((await (await registry()).getCard(card))?.status).toBe("waiting");
    } finally {
      manager.resetSdkSessionsForTesting();
      manager.setDriverSpawnerForTesting(null);
      // the chat log append may still be in the queue: let it drain before the afterEach's rm
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  it("401s a wrong token of the same length", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const wrong = "x".repeat(RUNNER_TOKEN.length);
    expect((await postStatus(card, "working", wrong)).statusCode).toBe(401);
  });

  it("moves a card between waiting and working — the mirror rule", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    // A card in the backlog is sticky: a hook must not drag it out.
    await postStatus(card, "working", RUNNER_TOKEN);
    let current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.column).toBe("backlog");

    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "waiting" } });
    await postStatus(card, "working", RUNNER_TOKEN);
    current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.column).toBe("working");

    await postStatus(card, "waiting", RUNNER_TOKEN);
    current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.column).toBe("waiting");
  });

  it("a Stop while the native chat holds a background task keeps the card working", async () => {
    // Production, 2026-10-20: the turn fired the suite in the background and closed; `Stop` put the card
    // in "aguardando" with the chat showing "1 tarefa rodando em segundo plano".
    const { onCardBackgroundProbe } = await import("../services/board/agentState.js");
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "waiting" } });
    await postStatus(card, "working", RUNNER_TOKEN);
    let holding = true;
    const off = onCardBackgroundProbe((id) => holding && id === card);
    try {
      await postStatus(card, "waiting", RUNNER_TOKEN);
      let current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
      expect(current.status).toBe("working");
      expect(current.column).toBe("working");

      holding = false; // the task finished: the next Stop counts again
      await postStatus(card, "waiting", RUNNER_TOKEN);
      current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
      expect(current.status).toBe("waiting");
      expect(current.column).toBe("waiting");
    } finally {
      off();
    }
  });

  it("a late Stop leaves a stopped card in done while the native chat waits for the turn that reports a finished task", async () => {
    const { onCardBackgroundProbe, onCardDriverProbe } = await import("../services/board/agentState.js");
    const card = await makeCard(await makeProject());
    await postStatus(card, "waiting", RUNNER_TOKEN);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    onTestFinished(onCardBackgroundProbe((id) => id === card));
    onTestFinished(onCardDriverProbe((id) => (id === card ? "idle" : "none")));

    await postStatus(card, "waiting", RUNNER_TOKEN);

    const current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current).toMatchObject({ column: "done", status: "waiting" });
  });

  it("a late Stop keeps a lit card working while the native chat waits for the turn that reports a finished task", async () => {
    const { onCardBackgroundProbe, onCardDriverProbe } = await import("../services/board/agentState.js");
    const card = await makeCard(await makeProject());
    await postStatus(card, "working", RUNNER_TOKEN);
    onTestFinished(onCardBackgroundProbe((id) => id === card));
    onTestFinished(onCardDriverProbe((id) => (id === card ? "idle" : "none")));

    await postStatus(card, "waiting", RUNNER_TOKEN);

    const current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.status).toBe("working");
  });

  it("never drags a card out of done on an idle report", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    // `waiting` fires on SessionStart/Stop/Notification, without anybody asking for anything.
    await postStatus(card, "waiting", RUNNER_TOKEN);
    const current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.column).toBe("done");
  });

  it("brings a done card back when somebody actually types in it", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    // `working` means a prompt was submitted in that terminal — the work came back.
    await postStatus(card, "working", RUNNER_TOKEN);
    const current = (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card;
    expect(current.column).toBe("working");
  });

  it("o prompt que tira o card de done recebe, em texto, o aviso de que ele não está mais concluído", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });

    const resposta = await app.inject({
      method: "POST", url: "/api/runner/status",
      headers: { "x-vibehub-token": RUNNER_TOKEN, accept: "text/plain" },
      payload: { card, status: "working" },
    });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.body).toContain("Este card estava em Concluído");
    expect(resposta.body).toContain("vibehub_move_cards");
  });

  it("chat nativo: o driver reabre o card antes do hook chegar, e o hook do prompt ainda recebe o aviso — uma vez só", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    const emTexto = { "x-vibehub-token": RUNNER_TOKEN, accept: "text/plain" };

    // the native chat's manager reports `working` (syncBoardStatus) before the CLI fires UserPromptSubmit
    const { reportCardStatus } = await import("../services/board/status.js");
    await reportCardStatus(card, "working");
    const hookDoPrompt = await app.inject({
      method: "POST", url: "/api/runner/status", headers: emTexto, payload: { card, status: "working" },
    });
    const proximoPrompt = await app.inject({
      method: "POST", url: "/api/runner/status", headers: emTexto, payload: { card, status: "working" },
    });

    expect(hookDoPrompt.body).toContain("Este card estava em Concluído");
    expect(proximoPrompt.body).toBe("");
  });

  it("o prompt de um card que não estava em done recebe texto vazio — nada vai para o contexto do agente", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const emTexto = { "x-vibehub-token": RUNNER_TOKEN, accept: "text/plain" };

    const primeiroPrompt = await app.inject({
      method: "POST", url: "/api/runner/status", headers: emTexto, payload: { card, status: "working" },
    });
    // completed mid-turn: the following tools of the same turn neither reopen it nor notify
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    const mesmoTurno = await app.inject({
      method: "POST", url: "/api/runner/status", headers: emTexto, payload: { card, status: "working" },
    });

    expect(primeiroPrompt.statusCode).toBe(200);
    expect(primeiroPrompt.body).toBe("");
    expect(mesmoTurno.body).toBe("");
  });

  it("um card concluído no meio do turno fica em done até a pessoa abrir um turno novo", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    await postStatus(card, "working", RUNNER_TOKEN); // the turn in which the agent completes itself
    await app.inject({ method: "PATCH", url: `/api/cards/${card}`, headers: { cookie }, payload: { column: "done" } });
    const column = async () => (await app.inject({ method: "GET", url: `/api/cards/${card}`, headers: { cookie } })).json().card.column;
    await postStatus(card, "working", RUNNER_TOKEN); // PreToolUse das ferramentas seguintes do mesmo turno
    expect(await column()).toBe("done");
    await postStatus(card, "waiting", RUNNER_TOKEN); // Stop
    expect(await column()).toBe("done");
    await postStatus(card, "working", RUNNER_TOKEN); // a pessoa escreveu de novo
    expect(await column()).toBe("working");
  });

  it("carries out a PENDING restart once the flagged card goes idle", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const reg = await import("../services/board/registry.js");
    await reg.applyOpenTerminal(card); // live session
    await postStatus(card, "working", RUNNER_TOKEN);
    // the brain was saved while Claude was busy on this card
    await reg.markRestartPending(card, "brain");

    // still working: the flag stays and nothing is restarted mid-task
    await postStatus(card, "working", RUNNER_TOKEN);
    expect(restartCard).not.toHaveBeenCalled();
    expect((await reg.getCard(card))?.restartPendingAt).toBeGreaterThan(0);

    // Claude finished -> the restart happens now, and the flag is cleared
    expect((await postStatus(card, "waiting", RUNNER_TOKEN)).statusCode).toBe(200);
    expect(restartCard).toHaveBeenCalledTimes(1);
    expect(restartCard).toHaveBeenCalledWith(card);
    expect((await reg.getCard(card))?.restartPendingAt).toBeNull();

    // idempotent: a second idle report has nothing left to do
    await postStatus(card, "waiting", RUNNER_TOKEN);
    expect(restartCard).toHaveBeenCalledTimes(1);
  });

  it("a PAUSE BEATS a pending restart: the card goes to sleep instead of restarting", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const reg = await import("../services/board/registry.js");
    await reg.applyOpenTerminal(card);
    await postStatus(card, "working", RUNNER_TOKEN);
    await reg.pauseCard(card); // pending pause: still working, session alive
    await reg.markRestartPending(card, "mcp");

    expect((await postStatus(card, "waiting", RUNNER_TOKEN)).statusCode).toBe(200);
    expect(restartCard).not.toHaveBeenCalled();
    const after = await reg.getCard(card);
    expect(after?.pausedAt).toBeGreaterThan(0); // the pause happened
    expect(after?.restartPendingAt).toBeNull(); // the restart was dropped
    // ...and `pausedAt` means the session is DEAD, so it really was ended — Claude's and the shell's.
    expect(killCardSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: card }),
      { includeShell: true },
    );
  });

  it("a pending pause that comes DUE ends the tmux sessions — a parked card is not left resident", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const reg = await import("../services/board/registry.js");
    await reg.applyOpenTerminal(card);
    await postStatus(card, "working", RUNNER_TOKEN);
    await reg.pauseCard(card); // dragged into Paused while Claude was really working
    expect(killCardSession).not.toHaveBeenCalled();

    // Claude finishes: the Stop hook is what carries the pause out.
    expect((await postStatus(card, "waiting", RUNNER_TOKEN)).statusCode).toBe(200);
    expect(killCardSession).toHaveBeenCalledTimes(1);
    expect((await reg.getCard(card))?.pausedAt).toBeGreaterThan(0);

    // Idempotent: a later hook on a card with no session left kills nothing again.
    killCardSession.mockClear();
    expect((await postStatus(card, "waiting", RUNNER_TOKEN)).statusCode).toBe(200);
    expect(killCardSession).not.toHaveBeenCalled();
  });

  it("a failing restart does not turn the fire-and-forget hook into an error", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    const reg = await import("../services/board/registry.js");
    await reg.applyOpenTerminal(card);
    await postStatus(card, "working", RUNNER_TOKEN);
    await reg.markRestartPending(card, "brain");

    restartCard.mockRejectedValueOnce(new Error("the runner is not running") as never);
    const res = await postStatus(card, "waiting", RUNNER_TOKEN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, applied: true });
  });

  it("400s an unknown status value", async () => {
    const projectId = await makeProject();
    const card = await makeCard(projectId);
    expect((await postStatus(card, "thinking", RUNNER_TOKEN)).statusCode).toBe(400);
  });

  it("answers 200 for an unknown card — a fire-and-forget hook must not retry", async () => {
    const res = await postStatus("no-such-card", "working", RUNNER_TOKEN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, applied: false });
  });
});

describe("accounts", () => {
  it("creates an account and refuses to delete it while a project points at it", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/accounts", headers: { cookie }, payload: { name: "Work Account" },
    });
    const slug = created.json().account.slug;
    await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "p", defaultAccountSlug: slug },
    });
    const res = await app.inject({ method: "DELETE", url: `/api/accounts/${slug}`, headers: { cookie } });
    expect(res.statusCode).toBe(400);
  });
});

describe("account rename", () => {
  it("PATCH /api/accounts/:slug troca o nome exibido e o GET devolve o nome novo", async () => {
    await app.inject({ method: "POST", url: "/api/accounts", headers: { cookie }, payload: { name: "tech" } });
    const res = await app.inject({
      method: "PATCH", url: "/api/accounts/tech", headers: { cookie }, payload: { name: "César" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().account).toMatchObject({ slug: "tech", name: "César" });
    const listed = (await app.inject({ method: "GET", url: "/api/accounts", headers: { cookie } })).json();
    expect(listed.accounts).toEqual([expect.objectContaining({ slug: "tech", name: "César" })]);
  });

  it.each([
    { label: "nome vazio dá 400", slug: "tech", payload: { name: " " }, status: 400 },
    { label: "nome ausente dá 400", slug: "tech", payload: {}, status: 400 },
    { label: "conta que não existe dá 404", slug: "ghost", payload: { name: "x" }, status: 404 },
  ])("$label", async ({ slug, payload, status }) => {
    await app.inject({ method: "POST", url: "/api/accounts", headers: { cookie }, payload: { name: "tech" } });
    const res = await app.inject({ method: "PATCH", url: `/api/accounts/${slug}`, headers: { cookie }, payload });
    expect(res.statusCode).toBe(status);
  });

  it("sem sessão dá 401", async () => {
    const res = await app.inject({ method: "PATCH", url: "/api/accounts/tech", payload: { name: "x" } });
    expect(res.statusCode).toBe(401);
  });
});

describe("board routes require a session", () => {
  it("401s every board route without a cookie", async () => {
    for (const url of ["/api/projects", "/api/cards", "/api/accounts"]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });
});

describe("card creation", () => {
  it("PRE-PROVISIONS the new card in the background, without making the response wait for it", async () => {
    const projectId = await makeProject();
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "nova" },
    });
    expect(res.statusCode).toBe(200);
    const card = res.json().card;
    // The response is the CARD, not the workspace: the clone happens alongside it.
    expect(card.preparedAt).toBeUndefined();
    await vi.waitFor(() => expect(prepareCard).toHaveBeenCalledWith(card.id, "card.create"));
  });

  it("pre-provisions with the OPTIONAL fields already applied (account/model/branch reach the script)", async () => {
    const projectId = await makeProject();
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie },
      payload: { projectId, title: "com conta", model: "opus", branch: "feat/x" },
    });
    const card = res.json().card;
    expect(card.model).toBe("opus");
    expect(card.branch).toBe("feat/x");
    // Fired AFTER the patch: the id is the same card, and by then it already carries the fields.
    await vi.waitFor(() => expect(prepareCard).toHaveBeenCalledWith(card.id, "card.create"));
  });

  it("a pre-provisioning that BLOWS UP never reaches the caller (the first open covers it)", async () => {
    prepareCard.mockRejectedValueOnce(new Error("docker died"));
    const projectId = await makeProject();
    const res = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "sem runner" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().card.title).toBe("sem runner");
  });
});

describe("a member with a WORK share editing the card", () => {
  /** A member signed in, with `work` on this card. */
  async function memberWorking(cardId: string): Promise<string> {
    const created = await app.inject({
      method: "POST", url: "/api/users", headers: { cookie },
      payload: { username: "alex", password: "supersecret", role: "member" },
    });
    await app.inject({
      method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie },
      payload: { userId: created.json().user.id, level: "work" },
    });
    const login = await app.inject({
      method: "POST", url: "/api/auth/login", payload: { username: "alex", password: "supersecret" },
    });
    return `vibehub_session=${login.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
  }

  it("renames, moves and picks the model and the intelligence — what the card screen offers them", async () => {
    const cardId = await makeCard(await makeProject());
    const member = await memberWorking(cardId);
    const res = await app.inject({
      method: "PATCH", url: `/api/cards/${cardId}`, headers: { cookie: member },
      payload: { title: "renomeado", column: "backlog", position: 0, model: "opus", effort: "max" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().card).toMatchObject({ title: "renomeado", model: "opus", effort: "max" });
  });

  it("does NOT repoint the install's account, branch, base or imported session — 403, nothing stored", async () => {
    const cardId = await makeCard(await makeProject());
    await app.inject({ method: "POST", url: "/api/accounts", headers: { cookie }, payload: { name: "tech" } });
    const member = await memberWorking(cardId);
    for (const payload of [
      { accountSlug: "tech" },
      { accountSlug: null },
      { branch: "feat/mine" },
      { base: "develop" },
      { resumeSessionId: "0b6f7a52-0000-4000-8000-000000000000" },
      { sdkChat: true },
      // The lock is the owner's: a `work` share must not be able to unlock the card it was given,
      // nor lock somebody else's.
      { locked: true },
      { locked: false },
      { title: "carona", branch: "feat/mine" },
    ]) {
      const res = await app.inject({ method: "PATCH", url: `/api/cards/${cardId}`, headers: { cookie: member }, payload });
      expect({ payload, status: res.statusCode }).toEqual({ payload, status: 403 });
    }
    const card = (await app.inject({ method: "GET", url: `/api/cards/${cardId}`, headers: { cookie } })).json().card;
    expect(card.title).toBe("first card");
    expect(card.branch).toBeUndefined();
    expect(card.accountSlug).toBeUndefined();
  });
});
