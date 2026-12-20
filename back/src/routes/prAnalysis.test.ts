import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { OpenPull } from "../services/github/client.js";

/**
 * PR ANALYSIS ROUTES — who sees the project's open PRs and who may start an analysis. The server, the
 * board, the users and the shares are REAL; GitHub (`listOpenPulls`), typing into the card
 * (`sendToTerminal`) and the runner (`runScript`) are mocked at the boundary.
 *
 * Every test boots a server and scrypt-hashes several passwords; the budget is wide on purpose.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let dir = "";
let app: FastifyInstance;
let githubDown = false;
let repoHidden = false;
const PULL: OpenPull = {
  number: 636, title: "Conciliação", url: "https://github.com/acme/erp/pull/636", author: "albert-gh",
  branch: "feat/conciliacao", base: "dev", fromFork: false, draft: false, updatedAt: "2026-11-16T12:00:00Z",
};
const listOpenPulls = vi.fn(async (): Promise<OpenPull[] | null> => {
  if (githubDown) throw new Error("GitHub returned 502 while listing pull requests");
  return repoHidden ? null : [PULL];
});
const readPull = vi.fn(async (_c: unknown, _o: string, _r: string, n: number) => (n === PULL.number ? { ...PULL, open: true } : null));
const sendToTerminal = vi.fn(async (cardId: string) => ({ sent: true, cardId, title: "", project: "" }));
const runScriptOnHost = vi.fn(async (_script: string, _opts?: unknown) => ({ stdout: "", stderr: "" }));
const canWorkOnProject = vi.fn<typeof import("../auth/access.js").canWorkOnProject>();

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
  vi.doMock("../services/board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../services/board/workspace.js")>("../services/board/workspace.js")),
    prepareCard: vi.fn(async () => undefined),
    openCard: vi.fn(async () => undefined),
    reapplyCardIdentity: vi.fn(async () => true),
  }));
  vi.doMock("../services/github/client.js", async () => ({
    ...(await vi.importActual<typeof import("../services/github/client.js")>("../services/github/client.js")),
    listOpenPulls,
    readPull,
  }));
  vi.doMock("../services/maestro/maestro.js", async () => ({
    ...(await vi.importActual<typeof import("../services/maestro/maestro.js")>("../services/maestro/maestro.js")),
    sendToTerminal,
  }));
  vi.doMock("../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../runtime/host.js")>("../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ ...actual.hostExecutor(), runScript: runScriptOnHost }) };
  });
  vi.doMock("../auth/access.js", async () => {
    const actual = await vi.importActual<typeof import("../auth/access.js")>("../auth/access.js");
    canWorkOnProject.mockImplementation(actual.canWorkOnProject);
    return { ...actual, canWorkOnProject };
  });
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

function cookieOf(res: { cookies: { name: string; value: string }[] }): string {
  return `vibehub_session=${res.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
}

/** An owner with a project on GitHub, plus a member who has been given nothing yet. */
async function world() {
  const owner = cookieOf(await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  }));
  const memberId = (await app.inject({
    method: "POST", url: "/api/users", headers: { cookie: owner },
    payload: { username: "albert", password: "supersecret", role: "member" },
  })).json().user.id as string;
  const member = cookieOf(await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "albert", password: "supersecret" },
  }));
  const projectId = (await app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: owner },
    payload: { name: "erp", repoFullName: "acme/erp", cloneUrl: "https://github.com/acme/erp.git", baseBranch: "dev" },
  })).json().project.id as string;
  const shareProject = (level: "work" | "view") => app.inject({
    method: "POST", url: `/api/projects/${projectId}/shares`, headers: { cookie: owner }, payload: { userId: memberId, level },
  });
  const ownerId = (await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: owner } })).json().user.id as string;
  // The install's GitHub account: whoever has none of their own reads GitHub through it.
  await (await import("../services/board/registry.js")).addGithubConnection({ login: "acme-bot" });
  return { owner, ownerId, member, memberId, projectId, shareProject };
}

const list = (cookie: string, projectId: string) =>
  app.inject({ method: "GET", url: `/api/projects/${projectId}/prs`, headers: { cookie } });
const analyse = (cookie: string, projectId: string, pr: number | string, body: Record<string, unknown>) =>
  app.inject({ method: "POST", url: `/api/projects/${projectId}/prs/${pr}/analysis`, headers: { cookie }, payload: body });
const people = (cookie: string, projectId: string) =>
  app.inject({ method: "GET", url: `/api/projects/${projectId}/analysis-people`, headers: { cookie } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-pr-analysis-"));
  githubDown = false;
  repoHidden = false;
  listOpenPulls.mockClear();
  sendToTerminal.mockClear();
  canWorkOnProject.mockReset();
  app = await boot();
});
afterEach(async () => {
  await app.close();
  for (const mod of ["../runtime/runner.js", "../services/board/workspace.js", "../services/github/client.js", "../services/maestro/maestro.js", "../auth/access.js"]) {
    vi.doUnmock(mod);
  }
  await rm(dir, { recursive: true, force: true });
});

describe("GET /api/projects/:id/prs", () => {
  it("lista as PRs abertas para quem alcança o projeto, e esconde de quem não alcança", async () => {
    const w = await world();
    expect((await list(w.member, w.projectId)).statusCode).toBe(404);
    await w.shareProject("view");
    const res = await list(w.member, w.projectId);
    expect(res.statusCode).toBe(200);
    expect(res.json().pulls).toEqual([PULL]);
    expect((await list(w.owner, w.projectId)).json().pulls).toHaveLength(1);
  });

  it("sem sessão é 401; GitHub fora do ar é 502 com o motivo, nunca lista vazia", async () => {
    const w = await world();
    expect((await app.inject({ method: "GET", url: `/api/projects/${w.projectId}/prs` })).statusCode).toBe(401);
    githubDown = true;
    const res = await list(w.owner, w.projectId);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/502/);
  });

  it("conta GitHub sem acesso ao repositório é 403 com o motivo, não 502", async () => {
    const w = await world();
    repoHidden = true;
    const res = await list(w.owner, w.projectId);
    expect(res.statusCode).toBe(403);
    // the account and the repository in their own fields, for the panel to say it in the person's language
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/^sem_acesso_repo:/), login: "acme-bot", repo: "acme/erp" });
  });
});

describe("POST /api/projects/:id/prs/:number/analysis", () => {
  it("quem trabalha no projeto dispara a análise; a PR passa a apontar para o card", async () => {
    const w = await world();
    await w.shareProject("work");
    const res = await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId });
    expect(res.statusCode).toBe(200);
    const { card, created } = res.json() as { card: { id: string; title: string }; created: boolean };
    expect(created).toBe(true);
    expect(card.title).toBe("Análise PR #636 · Conciliação");
    await vi.waitFor(() => expect(sendToTerminal).toHaveBeenCalledTimes(1));
    expect((await list(w.member, w.projectId)).json().pulls[0].analysisCardId).toBe(card.id);
    // the second click answers with the same card
    expect((await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId })).json()).toMatchObject({ created: false, card: { id: card.id } });
  });

  it("um card compartilhado mostra o projeto, mas não dá trabalho no projeto: vê a lista, não dispara", async () => {
    const w = await world();
    const cardId = (await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie: w.owner }, payload: { projectId: w.projectId, title: "conciliação" },
    })).json().card.id as string;
    await app.inject({ method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie: w.owner }, payload: { userId: w.memberId, level: "work" } });
    expect((await list(w.member, w.projectId)).statusCode).toBe(200);
    expect((await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId })).statusCode).toBe(403);
    expect(sendToTerminal).not.toHaveBeenCalled();
    // the owner's analysis card was not shared with this member: the list does not reveal it
    const ownersCard = (await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId })).json().card.id as string;
    expect((await list(w.owner, w.projectId)).json().pulls[0].analysisCardId).toBe(ownersCard);
    expect((await list(w.member, w.projectId)).json().pulls[0].analysisCardId).toBeUndefined();
  });

  it("PR já em análise no card de outra pessoa: quem trabalha no projeto é avisado, sem receber o card nem o id dele", async () => {
    const w = await world();
    await w.shareProject("work");
    const ownersCardId = (await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId })).json().card.id as string;
    await vi.waitFor(() => expect(sendToTerminal).toHaveBeenCalledTimes(1));

    const refused = await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId });

    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: "analise_de_outra_pessoa: o PR #636 já está em análise por outra pessoa" });
    expect(refused.body).not.toContain(ownersCardId);
    expect(sendToTerminal).toHaveBeenCalledTimes(1);
    const [listedToMember] = (await list(w.member, w.projectId)).json().pulls;
    expect(listedToMember).toMatchObject({ number: 636, analysisByAnotherPerson: true });
    expect(listedToMember).not.toHaveProperty("analysisCardId");
    const [listedToOwner] = (await list(w.owner, w.projectId)).json().pulls;
    expect(listedToOwner.analysisCardId).toBe(ownersCardId);
    expect(listedToOwner).not.toHaveProperty("analysisByAnotherPerson");
  });

  it("PR em análise num card compartilhado com a pessoa: ela recebe o card, como quem pediu", async () => {
    const w = await world();
    await w.shareProject("work");
    const ownersCardId = (await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId })).json().card.id as string;
    await app.inject({ method: "POST", url: `/api/cards/${ownersCardId}/shares`, headers: { cookie: w.owner }, payload: { userId: w.memberId, level: "view" } });

    const again = await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId });

    expect(again.json()).toMatchObject({ created: false, card: { id: ownersCardId } });
  });

  it("leitura não dispara (403), sem acesso é 404, PR inválida ou fechada é 400", async () => {
    const w = await world();
    expect((await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId })).statusCode).toBe(404);
    await w.shareProject("view");
    expect((await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId })).statusCode).toBe(403);
    expect((await analyse(w.owner, w.projectId, "abc", { reviewerUserId: w.ownerId })).statusCode).toBe(400);
    const closed = await analyse(w.owner, w.projectId, 999, { reviewerUserId: w.ownerId });
    expect(closed.statusCode).toBe(400);
    expect(closed.json().error).toMatch(/pr_nao_aberta/);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });
});

describe("pessoas e papéis da análise", () => {
  it("lista quem trabalha no projeto para escolher revisor e coautor; quem não alcança o projeto não lista", async () => {
    const w = await world();
    expect((await people(w.member, w.projectId)).statusCode).toBe(404);
    await w.shareProject("work");
    const res = await people(w.member, w.projectId);
    expect(res.statusCode).toBe(200);
    expect((res.json().people as { username: string }[]).map((p) => p.username).sort()).toEqual(["albert", "owner"]);
  });

  it("revisor é obrigatório e o coautor vai junto para o card", async () => {
    const w = await world();
    expect((await analyse(w.owner, w.projectId, 636, {})).statusCode).toBe(400);
    expect((await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId, coauthorUserId: 7 })).statusCode).toBe(400);
    await w.shareProject("work");
    const res = await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.memberId, coauthorUserId: w.ownerId });
    // the owner has no git identity in this install: no credit to give, so it is refused rather than dropped
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/coautor_sem_identidade/);
  });
});

type LiveFrame = { type: string; claims?: { prNumber: number; userId: string; username: string }[]; prNumber?: number; username?: string; code?: string };

async function live(cookie: string, projectId: string, { answersPing = true } = {}) {
  const frames: LiveFrame[] = [];
  const socket = await app.injectWS(`/api/projects/${projectId}/prs/live`, { headers: { cookie } }, {
    onInit: (ws) => {
      ws.on("message", (data) => frames.push(JSON.parse(String(data)) as LiveFrame));
      // injectWS builds its client without autoPong; a browser always answers the ping (RFC 6455 §5.5.2).
      if (answersPing) ws.on("ping", (data) => ws.pong(data));
    },
  });
  const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame));
  const lastClaims = () => frames.filter((frame) => frame.type === "claims").at(-1)?.claims;
  return { socket, frames, send, lastClaims };
}

describe("WS /api/projects/:id/prs/live", () => {
  it("a montagem de uma PR aparece na hora para quem está com o diálogo aberto", async () => {
    const w = await world();
    await w.shareProject("work");
    const ownerLive = await live(w.owner, w.projectId);
    const memberLive = await live(w.member, w.projectId);
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([]));
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([{ prNumber: 636, userId: w.memberId, username: "albert" }]));
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("quem chega depois recebe as montagens que já estão em curso", async () => {
    const w = await world();
    await w.shareProject("work");
    const memberLive = await live(w.member, w.projectId);
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(memberLive.lastClaims()).toHaveLength(1));
    const ownerLive = await live(w.owner, w.projectId);
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([{ prNumber: 636, userId: w.memberId, username: "albert" }]));
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("enquanto alguém monta a análise de uma PR, outra pessoa não toma a PR nem inicia a análise", async () => {
    const w = await world();
    await w.shareProject("work");
    const memberLive = await live(w.member, w.projectId);
    const ownerLive = await live(w.owner, w.projectId);
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
    const memberClaimsFrames = memberLive.frames.filter((frame) => frame.type === "claims").length;
    ownerLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.frames).toContainEqual({ type: "claim-refused", prNumber: 636, username: "albert" }));
    expect(ownerLive.lastClaims()).toEqual([{ prNumber: 636, userId: w.memberId, username: "albert" }]);
    expect(memberLive.frames.filter((frame) => frame.type === "claims")).toHaveLength(memberClaimsFrames);
    const res = await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/^pr_em_montagem:/), username: "albert" });
    expect(sendToTerminal).not.toHaveBeenCalled();
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("quem segura a PR inicia a análise, e quem está com o diálogo aberto é avisado para reler a lista", async () => {
    const w = await world();
    await w.shareProject("work");
    const memberLive = await live(w.member, w.projectId);
    const ownerLive = await live(w.owner, w.projectId);
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
    const res = await analyse(w.member, w.projectId, 636, { reviewerUserId: w.memberId });
    expect(res.json()).toMatchObject({ created: true });
    await vi.waitFor(() => expect(ownerLive.frames).toContainEqual({ type: "pulls-changed" }));
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("soltar a PR ou fechar o diálogo libera a montagem para os outros", async () => {
    const w = await world();
    await w.shareProject("work");
    const memberLive = await live(w.member, w.projectId);
    const ownerLive = await live(w.owner, w.projectId);
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
    memberLive.send({ type: "release", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([]));
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
    memberLive.socket.terminate();
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([]));
    expect((await analyse(w.owner, w.projectId, 636, { reviewerUserId: w.ownerId })).json()).toMatchObject({ created: true });
    ownerLive.socket.terminate();
  });

  it("soltar a PR que outra pessoa segura não a libera", async () => {
    const w = await world();
    await w.shareProject("work");
    const memberLive = await live(w.member, w.projectId);
    const ownerLive = await live(w.owner, w.projectId);
    memberLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
    ownerLive.send({ type: "release", prNumber: 636 });
    ownerLive.send({ type: "claim", prNumber: 637 });
    await vi.waitFor(() => expect(memberLive.lastClaims()).toContainEqual({ prNumber: 637, userId: w.ownerId, username: "owner" }));
    expect(memberLive.lastClaims()).toContainEqual({ prNumber: 636, userId: w.memberId, username: "albert" });
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("a trava é da pessoa: com duas abas montando a mesma PR, ela só solta quando a última aba solta ou fecha", async () => {
    const w = await world();
    await w.shareProject("work");
    const firstTab = await live(w.member, w.projectId);
    const secondTab = await live(w.member, w.projectId);
    const ownerLive = await live(w.owner, w.projectId);
    firstTab.send({ type: "claim", prNumber: 636 });
    secondTab.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(secondTab.lastClaims()).toHaveLength(1));
    secondTab.send({ type: "release", prNumber: 636 });
    secondTab.socket.terminate();
    ownerLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.frames).toContainEqual({ type: "claim-refused", prNumber: 636, username: "albert" }));
    firstTab.socket.terminate();
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([]));
    ownerLive.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([{ prNumber: 636, userId: w.ownerId, username: "owner" }]));
    ownerLive.socket.terminate();
  });

  it("cada conexão monta uma PR por vez: travar outra solta a anterior, mesmo quando a nova é recusada", async () => {
    const w = await world();
    await w.shareProject("work");
    const ownerLive = await live(w.owner, w.projectId);
    const memberLive = await live(w.member, w.projectId);
    ownerLive.send({ type: "claim", prNumber: 636 });
    ownerLive.send({ type: "claim", prNumber: 637 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toContainEqual({ prNumber: 637, userId: w.ownerId, username: "owner" }));
    expect(ownerLive.lastClaims()).toEqual([{ prNumber: 637, userId: w.ownerId, username: "owner" }]);
    memberLive.send({ type: "claim", prNumber: 638 });
    await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(2));
    ownerLive.send({ type: "claim", prNumber: 638 });
    await vi.waitFor(() => expect(ownerLive.frames).toContainEqual({ type: "claim-refused", prNumber: 638, username: "albert" }));
    expect(ownerLive.lastClaims()).toEqual([{ prNumber: 638, userId: w.memberId, username: "albert" }]);
    ownerLive.socket.terminate();
    memberLive.socket.terminate();
  });

  it("uma conexão que para de responder ao ping cai e solta a PR que segurava", async () => {
    const w = await world();
    await w.shareProject("work");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const silentLive = await live(w.member, w.projectId, { answersPing: false });
      const ownerLive = await live(w.owner, w.projectId);
      silentLive.send({ type: "claim", prNumber: 636 });
      await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(1));
      const ownerPinged = new Promise((settle) => ownerLive.socket.once("ping", settle));
      vi.advanceTimersByTime(25_000);
      await ownerPinged;
      ownerLive.send({ type: "claim", prNumber: 637 });
      await vi.waitFor(() => expect(ownerLive.lastClaims()).toHaveLength(2));
      vi.advanceTimersByTime(25_000);
      await vi.waitFor(() => expect(ownerLive.lastClaims()).toEqual([{ prNumber: 637, userId: w.ownerId, username: "owner" }]));
      expect(ownerLive.socket.readyState).toBe(ownerLive.socket.OPEN);
      ownerLive.socket.terminate();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falha ao sentar o espectador fecha o canal com 1011, e a próxima conexão entra normalmente", async () => {
    const w = await world();
    canWorkOnProject.mockRejectedValueOnce(new Error("shares unreadable"));
    const failed = await live(w.owner, w.projectId);
    const closed = new Promise<number>((settle) => failed.socket.on("close", (code) => settle(code)));
    expect(await closed).toBe(1011);
    const next = await live(w.owner, w.projectId);
    next.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(next.lastClaims()).toEqual([{ prNumber: 636, userId: w.ownerId, username: "owner" }]));
    next.socket.terminate();
  });

  it("quem só vê o projeto não monta; sem acesso ao projeto é 404; sem sessão é 401; frame inválido fecha o socket", async () => {
    const w = await world();
    await expect(live(w.member, w.projectId)).rejects.toThrow(/404/);
    await expect(app.injectWS(`/api/projects/${w.projectId}/prs/live`)).rejects.toThrow(/401/);
    await w.shareProject("view");
    const viewer = await live(w.member, w.projectId);
    viewer.send({ type: "claim", prNumber: 636 });
    await vi.waitFor(() => expect(viewer.frames).toContainEqual({ type: "error", code: "read_only" }));
    expect(viewer.lastClaims()).toEqual([]);
    const closed = new Promise<number>((settle) => viewer.socket.on("close", (code) => settle(code)));
    viewer.send({ type: "claim", prNumber: -1 });
    expect(await closed).toBe(1008);
  });
});
