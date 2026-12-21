import { describe, it, expect, vi, onTestFinished } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import { bootBoardServer, type BoardServer } from "../testkit/boardServer.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DAY_MS = 24 * 60 * 60 * 1000;
const keepSocketOpen = () => ({ file: "tail", args: ["-f", "/dev/null"] });

interface GuestWorld {
  server: BoardServer;
  projectId: string;
  cardId: string;
  otherCardId: string;
}

async function createCard(server: BoardServer, cookie: string, projectId: string, title: string): Promise<string> {
  const created = await server.app.inject({ method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title } });
  const cardId = created.json().card.id as string;
  await vi.waitFor(async () => {
    const read = await server.app.inject({ method: "GET", url: `/api/cards/${cardId}`, headers: { cookie: server.ownerCookie } });
    expect(read.json().card.preparedAt).toBeTypeOf("number");
  });
  return cardId;
}

async function guestWorld(): Promise<GuestWorld> {
  const server = await bootBoardServer({ pipeCommand: keepSocketOpen });
  const projectId = await server.createProject("multi-hire-ai");
  const cardId = await createCard(server, server.ownerCookie, projectId, "ajustes recrutamento");
  const otherCardId = await createCard(server, server.ownerCookie, projectId, "outro card");
  return { server, projectId, cardId, otherCardId };
}

async function createLink(world: GuestWorld, payload: Record<string, unknown> = {}, cookie = world.server.ownerCookie) {
  return await world.server.app.inject({
    method: "POST", url: `/api/cards/${world.cardId}/guest-links`, headers: { cookie },
    payload: { withOwnerMcps: true, duration: "7d", label: "Diego", ...payload },
  });
}

async function openGuestSession(world: GuestWorld, token: string): Promise<string> {
  const exchanged = await world.server.app.inject({ method: "POST", url: "/api/guest/session", payload: { token } });
  expect(exchanged.statusCode).toBe(200);
  const cookie = exchanged.cookies.find((candidate) => candidate.name === "vibehub_session_guest");
  expect(cookie?.httpOnly).toBe(true);
  return `vibehub_session_guest=${cookie?.value ?? ""}`;
}

async function guestOfNewLink(world: GuestWorld, payload: Record<string, unknown> = {}): Promise<{ cookie: string; linkId: string; token: string }> {
  const created = (await createLink(world, payload)).json();
  return { cookie: await openGuestSession(world, created.token as string), linkId: created.link.id as string, token: created.token as string };
}

async function openCardSocket(world: GuestWorld, cookie: string, path = "chat"): Promise<{ socket: WebSocket; closed: Promise<void>; received: string[] }> {
  const { app } = world.server;
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/cards/${world.cardId}/${path}`, { headers: { cookie } });
  onTestFinished(() => socket.terminate());
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  const received: string[] = [];
  socket.on("message", (frame) => received.push(frame.toString()));
  await new Promise<void>((resolve, reject) => {
    socket.on("open", () => resolve());
    socket.on("error", reject);
  });
  return { socket, closed, received };
}

describe("link de convidado: quem cria e quem gerencia", () => {
  it("o dono cria o link e a lista mostra validade e permissão, nunca o token nem o hash", async () => {
    const world = await guestWorld();
    const created = await createLink(world, { withOwnerMcps: false, duration: "1d" });
    expect(created.statusCode).toBe(200);
    expect(created.json().token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const listed = await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}/guest-links`, headers: { cookie: world.server.ownerCookie } });
    const [link] = listed.json().links;
    expect(listed.json().links).toHaveLength(1);
    expect(link).toMatchObject({ cardId: world.cardId, withOwnerMcps: false, label: "Diego" });
    expect(link.expiresAt - link.createdAt).toBe(DAY_MS);
    expect(link).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(listed.json())).not.toContain(created.json().token);
  });

  it("o arquivo guarda só o hash do token", async () => {
    const world = await guestWorld();
    const { token } = (await createLink(world)).json();
    const env = await import("../config/env.js");
    const stored = readFileSync(join(env.config.dataDir, "guest-links.json"), "utf8");
    expect(stored).not.toContain(token);
    expect(stored).toMatch(/"tokenHash": "[0-9a-f]{64}"/);
  });

  it("sem validade, o link vale até ser desativado", async () => {
    const world = await guestWorld();
    const { token, link } = (await createLink(world, { duration: "never" })).json();
    expect(link.expiresAt).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 400 * DAY_MS });
    onTestFinished(() => vi.useRealTimers());
    const cookie = await openGuestSession(world, token);
    expect((await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie } })).statusCode).toBe(200);
  });

  it.each([
    ["sem permissão escolhida", { withOwnerMcps: undefined }],
    ["permissão que não é booleana", { withOwnerMcps: "yes" }],
    ["validade fora das opções", { duration: "90d" }],
    ["nome longo demais", { label: "x".repeat(61) }],
  ])("recusa a criação com %s", async (_case, payload) => {
    const world = await guestWorld();
    expect((await createLink(world, payload)).statusCode).toBe(400);
  });

  it("criações simultâneas não se perdem: cada uma vira um link com token próprio", async () => {
    const world = await guestWorld();
    const created = await Promise.all(Array.from({ length: 6 }, () => createLink(world)));
    const tokens = new Set(created.map((response) => response.json().token as string));
    expect(tokens.size).toBe(6);
    const listed = await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}/guest-links`, headers: { cookie: world.server.ownerCookie } });
    expect(listed.json().links).toHaveLength(6);
  });

  it("membro com o card compartilhado não cria nem lista links; sem o card, o card nem existe para ele", async () => {
    const world = await guestWorld();
    const member = await world.server.addMember("alex");
    const outsider = await createLink(world, {}, member.cookie);
    expect(outsider.statusCode).toBe(404);
    await world.server.app.inject({
      method: "POST", url: `/api/cards/${world.cardId}/shares`, headers: { cookie: world.server.ownerCookie },
      payload: { userId: member.id, level: "work" },
    });
    expect((await createLink(world, {}, member.cookie)).statusCode).toBe(403);
    const listed = await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}/guest-links`, headers: { cookie: member.cookie } });
    expect(listed.statusCode).toBe(403);
  });

  it("o membro que criou o card gera link para ele", async () => {
    const world = await guestWorld();
    const member = await world.server.addMember("alex");
    await world.server.shareProject(world.projectId, member.id, "work");
    const memberCardId = await createCard(world.server, member.cookie, world.projectId, "do membro");
    const created = await world.server.app.inject({
      method: "POST", url: `/api/cards/${memberCardId}/guest-links`, headers: { cookie: member.cookie },
      payload: { withOwnerMcps: true, duration: "1d" },
    });
    expect(created.statusCode).toBe(200);
  });

  it("a central do projeto não se compartilha por link", async () => {
    const world = await guestWorld();
    const central = await world.server.app.inject({ method: "POST", url: `/api/projects/${world.projectId}/central`, headers: { cookie: world.server.ownerCookie } });
    const centralId = central.json().card.id as string;
    const created = await world.server.app.inject({
      method: "POST", url: `/api/cards/${centralId}/guest-links`, headers: { cookie: world.server.ownerCookie },
      payload: { withOwnerMcps: true, duration: "1d" },
    });
    expect(created.statusCode).toBeGreaterThanOrEqual(400);
    expect(created.statusCode).toBeLessThan(500);
  });
});

describe("link de convidado: o que o convidado alcança", () => {
  it("abre direto no card e trabalha nele: lê, renomeia e abre a sessão", async () => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const { app } = world.server;
    const me = await app.inject({ method: "GET", url: "/api/guest/me", headers: { cookie } });
    expect(me.json().guest).toMatchObject({ cardId: world.cardId, project: { id: world.projectId, name: "multi-hire-ai" }, label: "Diego" });
    expect((await app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie } })).statusCode).toBe(200);
    const renamed = await app.inject({ method: "PATCH", url: `/api/cards/${world.cardId}`, headers: { cookie }, payload: { title: "novo título" } });
    expect(renamed.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/cards/${world.cardId}/open`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/features", headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/transcribe", headers: { cookie } })).statusCode).toBe(200);
  });

  it("não troca a conta Claude do card, que é decisão do dono", async () => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const patched = await world.server.app.inject({ method: "PATCH", url: `/api/cards/${world.cardId}`, headers: { cookie }, payload: { accountSlug: "outra" } });
    expect(patched.statusCode).toBe(403);
  });

  it.each([
    ["GET", "/api/projects"],
    ["GET", "/api/cards"],
    ["POST", "/api/cards"],
    ["GET", "/api/users"],
    ["GET", "/api/settings"],
    ["GET", "/api/runner"],
    ["GET", "/api/accounts"],
    ["GET", "/api/accounts/usage"],
    ["GET", "/api/mcps"],
    ["GET", "/api/brain"],
    ["GET", "/api/plugins"],
    ["GET", "/api/preview/ports"],
    ["POST", "/api/cards/restart-all"],
    ["GET", "/api/me/git"],
    ["POST", "/api/auth/password"],
    ["POST", "/api/voice/live/sessions"],
  ])("fora do card, %s %s responde 401", async (method, url) => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const answered = await world.server.app.inject({ method: method as "GET" | "POST", url, headers: { cookie }, payload: method === "POST" ? {} : undefined });
    expect(answered.statusCode).toBe(401);
  });

  it.each([
    ["GET", (world: GuestWorld) => `/api/projects/${world.projectId}/cards`, 401],
    ["POST", (world: GuestWorld) => `/api/projects/${world.projectId}/central`, 401],
    ["GET", (world: GuestWorld) => `/api/projects/${world.projectId}/shares`, 401],
    ["GET", (world: GuestWorld) => `/api/cards/${world.cardId}/shares`, 401],
    ["POST", (world: GuestWorld) => `/api/cards/${world.cardId}/shares`, 401],
    ["GET", (world: GuestWorld) => `/api/cards/${world.cardId}/guest-links`, 401],
    ["POST", (world: GuestWorld) => `/api/cards/${world.cardId}/guest-links`, 401],
    ["DELETE", (world: GuestWorld) => `/api/cards/${world.cardId}`, 401],
    ["GET", (world: GuestWorld) => `/api/cards/${world.otherCardId}`, 404],
    ["PATCH", (world: GuestWorld) => `/api/cards/${world.otherCardId}`, 404],
    ["POST", (world: GuestWorld) => `/api/cards/${world.otherCardId}/open`, 404],
    ["GET", (world: GuestWorld) => `/api/cards/${world.otherCardId}/messages`, 404],
  ])("%s %s responde o status de quem não alcança", async (method, urlOf, status) => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const answered = await world.server.app.inject({
      method: method as "GET" | "POST" | "PATCH" | "DELETE", url: urlOf(world), headers: { cookie }, payload: ["POST", "PATCH"].includes(method) ? { title: "x", withOwnerMcps: true, duration: "1d" } : undefined,
    });
    expect(answered.statusCode).toBe(status);
  });

  it("o shell do runner não abre pelo link, nem no card do convidado", async () => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const shell = await openCardSocket(world, cookie, "terminal?shell=1");
    await shell.closed;
    expect(shell.received.join("")).toContain("not available through a guest link");
  });

  it.each([
    ["GET", "people"],
    ["POST", "review"],
    ["POST", "analysis/rounds"],
    ["POST", "analysis/merge"],
    ["POST", "analysis/merge-gate"],
  ])("%s /api/cards/:id/%s, que chega a outras pessoas ou ao merge, recusa o convidado com 403", async (method, path) => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const answered = await world.server.app.inject({ method: method as "GET" | "POST", url: `/api/cards/${world.cardId}/${path}`, headers: { cookie }, payload: method === "POST" ? {} : undefined });
    expect(answered.statusCode).toBe(403);
  });

  it("a lista de pessoas do card continua para quem tem conta", async () => {
    const world = await guestWorld();
    await guestOfNewLink(world);
    const answered = await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}/people`, headers: { cookie: world.server.ownerCookie } });
    expect(answered.statusCode).toBe(200);
  });

  it("o terminal de outro card recusa o convidado", async () => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    await expect(world.server.app.injectWS(`/api/cards/${world.otherCardId}/terminal`, { headers: { cookie } })).rejects.toThrow(/404/);
  });

  it.each([
    ["token desconhecido", "A".repeat(43)],
    ["token curto", "abc"],
    ["token que não é texto", 42],
  ])("%s não abre sessão", async (_case, token) => {
    const world = await guestWorld();
    await createLink(world);
    const exchanged = await world.server.app.inject({ method: "POST", url: "/api/guest/session", payload: { token } });
    expect(exchanged.statusCode).toBe(401);
  });

  it("cookie de convidado adulterado não passa", async () => {
    const world = await guestWorld();
    const { cookie } = await guestOfNewLink(world);
    const forgedMac = cookie.replace(/[0-9a-f]$/, (last) => (last === "0" ? "1" : "0"));
    const otherLink = (await createLink(world)).json().link.id as string;
    const swappedLink = cookie.replace(/=[0-9a-f-]{36}\./, `=${otherLink}.`);
    for (const forged of [forgedMac, swappedLink]) {
      expect((await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie: forged } })).statusCode).toBe(401);
    }
  });

  it("link vencido corta o acesso e não abre sessão nova", async () => {
    const world = await guestWorld();
    const { cookie, token } = await guestOfNewLink(world, { duration: "1d" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY_MS + 1 });
    onTestFinished(() => vi.useRealTimers());
    const { app } = world.server;
    expect((await app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/guest/me", headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/guest/session", payload: { token } })).statusCode).toBe(401);
  });
});

describe("link de convidado: desativar", () => {
  it("desativar corta na hora as requisições e as conexões abertas do convidado, e não as do dono", async () => {
    const world = await guestWorld();
    const { cookie, linkId } = await guestOfNewLink(world);
    const guestSocket = await openCardSocket(world, cookie);
    const ownerSocket = await openCardSocket(world, world.server.ownerCookie);

    const revoked = await world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${linkId}`, headers: { cookie: world.server.ownerCookie } });
    expect(revoked.json()).toEqual({ ok: true, removed: true });

    await guestSocket.closed;
    expect(ownerSocket.socket.readyState).toBe(WebSocket.OPEN);
    expect((await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie } })).statusCode).toBe(401);
  });

  it("desativar fecha também o terminal aberto pelo convidado", async () => {
    const world = await guestWorld();
    const { cookie, linkId } = await guestOfNewLink(world);
    const terminal = await openCardSocket(world, cookie, "terminal");

    await world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${linkId}`, headers: { cookie: world.server.ownerCookie } });
    await terminal.closed;
  });

  it("uma conexão do convidado que termina de abrir depois da desativação é fechada", async () => {
    const world = await guestWorld();
    const { cookie, linkId } = await guestOfNewLink(world);
    const me = (await world.server.app.inject({ method: "GET", url: "/api/guest/me", headers: { cookie } })).json().guest;
    await world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${linkId}`, headers: { cookie: world.server.ownerCookie } });

    const { trackCallerCardSocket } = await import("../auth/access.js");
    const socket = new PassThrough();
    const guest = { id: `guest-${linkId}`, username: "Diego", role: "member" as const, guestLink: { id: linkId, cardId: me.cardId, expiresAt: null, withOwnerMcps: true } };
    trackCallerCardSocket(guest, world.cardId, socket);
    await vi.waitFor(() => expect(socket.destroyed).toBe(true));
  });

  it("desativar de novo não é erro", async () => {
    const world = await guestWorld();
    const { linkId } = await guestOfNewLink(world);
    const revoke = () => world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${linkId}`, headers: { cookie: world.server.ownerCookie } });
    expect((await revoke()).json()).toEqual({ ok: true, removed: true });
    expect((await revoke()).json()).toEqual({ ok: true, removed: false });
  });

  it("desativar um link não afeta os outros links do mesmo card", async () => {
    const world = await guestWorld();
    const first = await guestOfNewLink(world);
    const second = await guestOfNewLink(world);
    await world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${first.linkId}`, headers: { cookie: world.server.ownerCookie } });
    expect((await world.server.app.inject({ method: "GET", url: `/api/cards/${world.cardId}`, headers: { cookie: second.cookie } })).statusCode).toBe(200);
  });
});

describe("link de convidado: os MCPs do dono", () => {
  async function registerMcp(world: GuestWorld): Promise<void> {
    const registered = await world.server.app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie: world.server.ownerCookie },
      payload: { name: "erp-multiverso", kind: "http", url: "https://erp.example/mcp" },
    });
    expect(registered.statusCode).toBe(200);
  }

  async function openScriptOfCard(world: GuestWorld): Promise<string> {
    world.server.runnerScripts.length = 0;
    expect((await world.server.app.inject({ method: "POST", url: `/api/cards/${world.cardId}/open`, headers: { cookie: world.server.ownerCookie } })).statusCode).toBe(200);
    const script = world.server.runnerScripts.find((candidate) => candidate.includes("tmux new-session -d"));
    expect(script).toBeDefined();
    return script ?? "";
  }

  it("link sem os meus MCPs: a sessão do card nasce sem os MCPs cadastrados", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    await createLink(world, { withOwnerMcps: false });
    const script = await openScriptOfCard(world);
    expect(script).toContain("--disallowedTools");
    expect(script).toContain("mcp__erp-multiverso__*");
    expect(script).not.toContain("mcp__vibehub__*");
    expect(script).not.toContain("mcp__navegador__*");
  });

  it("gerar o link sem MCPs reinicia a sessão viva do card, para ela perder os MCPs agora", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    await openScriptOfCard(world);
    const created = await createLink(world, { withOwnerMcps: false });
    expect(created.json().session).toBe("restarted");
  });

  it("com o Claude no meio de um turno, o reinício fica para quando ele terminar", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    await openScriptOfCard(world);
    const reported = await world.server.app.inject({
      method: "POST", url: "/api/runner/status", headers: { "x-vibehub-token": "runner-token" }, payload: { card: world.cardId, status: "working" },
    });
    expect(reported.statusCode).toBe(200);
    const created = await createLink(world, { withOwnerMcps: false });
    expect(created.json().session).toBe("pending");
  });

  it("card sem sessão aberta não reinicia nada", async () => {
    const world = await guestWorld();
    const created = await createLink(world, { withOwnerMcps: false });
    expect(created.json().session).toBe("none");
  });

  it("link com os meus MCPs: a sessão do card segue com eles", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    await createLink(world, { withOwnerMcps: true });
    expect(await openScriptOfCard(world)).not.toContain("--disallowedTools");
  });

  it("desativado o link sem MCPs, a próxima sessão volta a ter os MCPs", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    const { link } = (await createLink(world, { withOwnerMcps: false })).json();
    await world.server.app.inject({ method: "DELETE", url: `/api/cards/${world.cardId}/guest-links/${link.id}`, headers: { cookie: world.server.ownerCookie } });
    expect(await openScriptOfCard(world)).not.toContain("--disallowedTools");
  });

  it("link sem MCPs só tira os MCPs daquele card", async () => {
    const world = await guestWorld();
    await registerMcp(world);
    await createLink(world, { withOwnerMcps: false });
    world.server.runnerScripts.length = 0;
    await world.server.app.inject({ method: "POST", url: `/api/cards/${world.otherCardId}/open`, headers: { cookie: world.server.ownerCookie } });
    const otherScript = world.server.runnerScripts.find((candidate) => candidate.includes("tmux new-session -d")) ?? "";
    expect(otherScript).toContain("tmux new-session -d");
    expect(otherScript).not.toContain("--disallowedTools");
  });
});
