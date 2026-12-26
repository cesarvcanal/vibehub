import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { BranchPr } from "../services/github/branchPr.types.js";
import { sessionCookie } from "../testkit/sessionCookie.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const OPEN_PR: BranchPr = {
  number: 46, title: "fix: issue 46", url: "https://github.com/acme/erp/pull/46",
  state: "open", head: "fix-issue-46", base: "dev", checks: { state: "pending", passed: 1, total: 3 },
};
const findPullByHead = vi.fn<(...args: unknown[]) => Promise<BranchPr | null>>();

async function bootServer(dataDir: string): Promise<FastifyInstance> {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "";
  env.config.sessionSecret = "";
  env.config.insecureCookies = true;
  vi.doMock("../runtime/runner.js", () => ({
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "runner-token"),
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true, container: "vibehub-runner", host: "this machine",
    })),
  }));
  vi.doMock("../services/board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../services/board/workspace.js")>("../services/board/workspace.js")),
    prepareCard: vi.fn(async () => undefined),
    openCard: vi.fn(async () => undefined),
  }));
  vi.doMock("../services/github/client.js", async () => {
    const actual = await vi.importActual<typeof import("../services/github/client.js")>("../services/github/client.js");
    return { ...actual, githubClient: { ...actual.githubClient, findPullByHead } };
  });
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

const state = { dir: "", app: undefined as unknown as FastifyInstance };

async function createWorld() {
  const { app } = state;
  const ownerSetup = await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  });
  const owner = sessionCookie(ownerSetup);
  const ownerUserId = ownerSetup.json().user.id as string;
  const memberId = (await app.inject({
    method: "POST", url: "/api/users", headers: { cookie: owner },
    payload: { username: "mussa", password: "supersecret", role: "member" },
  })).json().user.id as string;
  const member = sessionCookie(await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "mussa", password: "supersecret" },
  }));
  const projectId = (await app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: owner },
    payload: { name: "erp", repoFullName: "acme/erp", cloneUrl: "https://github.com/acme/erp.git", baseBranch: "dev" },
  })).json().project.id as string;
  await (await import("../services/board/registry.js")).addGithubConnection({ login: "acme-bot" });
  const createCard = async (patch: Record<string, unknown> = {}) => (await app.inject({
    method: "POST", url: "/api/cards", headers: { cookie: owner }, payload: { projectId, title: "card", ...patch },
  })).json().card.id as string;
  const shareCard = (cardId: string, level: "work" | "view") => app.inject({
    method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie: owner }, payload: { userId: memberId, level },
  });
  return { owner, ownerUserId, member, projectId, createCard, shareCard };
}

const readBranchPr = (cookie: string, cardId: string) =>
  state.app.inject({ method: "GET", url: `/api/cards/${cardId}/branch-pr`, headers: { cookie } });

beforeEach(async () => {
  state.dir = await mkdtemp(join(tmpdir(), "vibehub-branch-pr-"));
  findPullByHead.mockReset();
  findPullByHead.mockResolvedValue(OPEN_PR);
  state.app = await bootServer(state.dir);
});
afterEach(async () => {
  await state.app.close();
  for (const mod of ["../runtime/runner.js", "../services/board/workspace.js", "../services/github/client.js"]) vi.doUnmock(mod);
  await rm(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("GET /api/cards/:id/branch-pr", () => {
  it("card cortado de uma branch mostra o PR aberto dessa branch, com qualquer base", async () => {
    const world = await createWorld();
    const cardId = await world.createCard({ base: "fix-issue-46" });
    const res = await readBranchPr(world.owner, cardId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ kind: "sourceBranch", pr: OPEN_PR });
    expect(findPullByHead).toHaveBeenCalledWith(expect.anything(), "acme", "erp", { head: "fix-issue-46", openOnly: true });
  });

  it("card que trabalha dentro da branch mostra o PR dela para a base do card", async () => {
    const world = await createWorld();
    const cardId = await world.createCard({ branch: "fix-issue-46" });
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: "workBranch", pr: OPEN_PR });
    expect(findPullByHead).toHaveBeenCalledWith(expect.anything(), "acme", "erp", { head: "fix-issue-46", base: "dev" });
  });

  it("card comum mostra o PR aberto à mão pela própria branch card/<slug>, sem esperar o deliver", async () => {
    const world = await createWorld();
    const cardId = await world.createCard();
    const { getCardWithProject } = await import("../services/board/registry.js");
    const { card } = await getCardWithProject(cardId);
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: "workBranch", pr: OPEN_PR });
    expect(findPullByHead).toHaveBeenCalledWith(expect.anything(), "acme", "erp", { head: `card/${card.worktreeSlug}`, base: "dev" });
  });

  it("card de análise de PR não consulta o GitHub: o PR dele já está no card", async () => {
    const world = await createWorld();
    const { createAnalysisCard } = await import("../services/board/registry.js");
    const analysisCard = await createAnalysisCard({
      projectId: world.projectId, accountSlug: undefined, prBranch: "fix-issue-46", title: "análise", ownerUserId: world.ownerUserId,
    });
    const res = await readBranchPr(world.owner, analysisCard.id);
    expect(res.json()).toEqual({ kind: null });
    expect(findPullByHead).not.toHaveBeenCalled();
  });

  it("card que já entregou o PR da própria branch não consulta o GitHub: o bloco do PR do card já o mostra", async () => {
    const world = await createWorld();
    const cardId = await world.createCard();
    const { getCardWithProject, recordCardPr } = await import("../services/board/registry.js");
    const { card } = await getCardWithProject(cardId);
    await recordCardPr(cardId, { number: 46, url: OPEN_PR.url, base: "dev", branch: `card/${card.worktreeSlug}` });
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: null });
    expect(findPullByHead).not.toHaveBeenCalled();
  });

  it("card que anexou o PR da própria branch segue consultando o GitHub, mas a faixa não repete o PR que o bloco do card já mostra", async () => {
    const world = await createWorld();
    const cardId = await world.createCard();
    const { getCardWithProject, attachCardPrs } = await import("../services/board/registry.js");
    const { card } = await getCardWithProject(cardId);
    await attachCardPrs(cardId, [{ number: 46, url: OPEN_PR.url, base: "dev", branch: `card/${card.worktreeSlug}` }]);
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: "workBranch", pr: null });
    expect(findPullByHead).toHaveBeenCalledOnce();
  });

  it("PR anexado da própria branch fechado e substituído por outro: a faixa mostra o PR novo sem esperar um novo anexo", async () => {
    const world = await createWorld();
    const cardId = await world.createCard();
    const { getCardWithProject, attachCardPrs } = await import("../services/board/registry.js");
    const { card } = await getCardWithProject(cardId);
    await attachCardPrs(cardId, [{ number: 46, url: OPEN_PR.url, base: "dev", branch: `card/${card.worktreeSlug}` }]);
    const replacementPr: BranchPr = { ...OPEN_PR, number: 50, url: "https://github.com/acme/erp/pull/50" };
    findPullByHead.mockResolvedValue(replacementPr);
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: "workBranch", pr: replacementPr });
  });

  it("card cortado de uma branch cujo PR o card anexou: a faixa não repete o PR que o bloco do card já mostra", async () => {
    const world = await createWorld();
    const cardId = await world.createCard({ base: "fix-issue-46" });
    const { attachCardPrs } = await import("../services/board/registry.js");
    await attachCardPrs(cardId, [{ number: 46, url: OPEN_PR.url, base: "dev", branch: "fix-issue-46" }]);
    const res = await readBranchPr(world.owner, cardId);
    expect(res.json()).toEqual({ kind: "sourceBranch", pr: null });
  });

  it("branch sem PR responde pr nulo", async () => {
    const world = await createWorld();
    findPullByHead.mockResolvedValue(null);
    const cardId = await world.createCard({ base: "fix-issue-46" });
    expect((await readBranchPr(world.owner, cardId)).json()).toEqual({ kind: "sourceBranch", pr: null });
  });

  it("falha do GitHub chega à tela como erro, não como branch sem PR", async () => {
    const world = await createWorld();
    findPullByHead.mockRejectedValue(new Error("GitHub returned 502 while looking up the branch's pull request"));
    const cardId = await world.createCard({ base: "fix-issue-46" });
    const res = await readBranchPr(world.owner, cardId);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "GitHub returned 502 while looking up the branch's pull request" });
  });

  it("quem não alcança o card recebe 404; quem só vê, lê", async () => {
    const world = await createWorld();
    const cardId = await world.createCard({ base: "fix-issue-46" });
    expect((await readBranchPr(world.member, cardId)).statusCode).toBe(404);
    await world.shareCard(cardId, "view");
    expect((await readBranchPr(world.member, cardId)).statusCode).toBe(200);
  });
});
