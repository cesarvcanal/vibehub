import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { PassThrough } from "node:stream";

/**
 * The registry works on the server's `upgrade` event, not on any one route: a plain `ws` server
 * stands in here for the terminal, /sdk, /chat and VNC routes (the preview tunnel is covered end to
 * end in routes/preview.test.ts).
 */

let dir = "";
let server: Server;
let wss: WebSocketServer;
let port = 0;

async function fresh() {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dir;
  env.config.sessionSecret = "";
  return {
    users: await import("./users.js"),
    session: await import("./session.js"),
    sockets: await import("./sessionSockets.js"),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-sockets-"));
  server = createServer();
  wss = new WebSocketServer({ noServer: true });
});
afterEach(async () => {
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});

async function start(track: (s: Server) => void): Promise<void> {
  server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => undefined));
  track(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
}

async function open(token: string): Promise<{ ws: WebSocket; closed: Promise<void> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { cookie: `vibehub_session=${token}` } });
  const closed = new Promise<void>((r) => ws.on("close", () => r()));
  await new Promise<void>((resolve, reject) => { ws.on("open", () => resolve()); ws.on("error", reject); });
  return { ws, closed };
}

describe("endRevokedSessionSockets", () => {
  it("closes the sockets of a revoked session and leaves a still-valid one open", async () => {
    const { users, session, sockets } = await fresh();
    await start(sockets.trackSessionSockets);
    const ada = await users.createUser("ada", "supersecret");
    const old = await open(await session.issueToken(ada.id, Date.now() - 1000));

    await users.changePassword(ada.id, "anothersecret");
    const renewed = await open(await session.issueToken(ada.id, Date.now() + 1000));
    await sockets.endRevokedSessionSockets(ada.id);

    await old.closed;
    expect(renewed.ws.readyState).toBe(WebSocket.OPEN);
    renewed.ws.close();
  });

  it("touches nobody else's sockets", async () => {
    const { users, session, sockets } = await fresh();
    await start(sockets.trackSessionSockets);
    const ada = await users.createUser("ada", "supersecret");
    const bob = await users.createUser("bob", "supersecret");
    const bobs = await open(await session.issueToken(bob.id));
    const adas = await open(await session.issueToken(ada.id));

    await users.removeUser(ada.id);
    await sockets.endRevokedSessionSockets(ada.id);

    await adas.closed;
    expect(bobs.ws.readyState).toBe(WebSocket.OPEN);
    bobs.ws.close();
  });
});

describe("endCardSockets", () => {
  async function openTracked(sockets: Awaited<ReturnType<typeof fresh>>["sockets"], userId: string, cardId: string, token: string) {
    const upgraded = new Promise<void>((resolve) => {
      server.once("upgrade", (_req, rawSocket) => {
        sockets.trackCardSocket(userId, cardId, rawSocket);
        resolve();
      });
    });
    const opened = await open(token);
    await upgraded;
    return opened;
  }

  it("encerra as conexões da pessoa naquele card, e só elas", async () => {
    const { users, session, sockets } = await fresh();
    await start(sockets.trackSessionSockets);
    const ada = await users.createUser("ada", "supersecret");
    const bob = await users.createUser("bob", "supersecret");
    const adaToken = await session.issueToken(ada.id);
    const terminal = await openTracked(sockets, ada.id, "card-1", adaToken);
    const chat = await openTracked(sockets, ada.id, "card-1", adaToken);
    const otherCard = await openTracked(sockets, ada.id, "card-10", adaToken);
    const otherPerson = await openTracked(sockets, bob.id, "card-1", await session.issueToken(bob.id));

    sockets.endCardSockets(ada.id, "card-1");

    await Promise.all([terminal.closed, chat.closed]);
    expect(otherCard.ws.readyState).toBe(WebSocket.OPEN);
    expect(otherPerson.ws.readyState).toBe(WebSocket.OPEN);
    otherCard.ws.close();
    otherPerson.ws.close();
  });
});

describe("endSocketAt", () => {
  it("encerra a conexão quando o link do convidado vence, e não antes", async () => {
    const { sockets } = await fresh();
    vi.useFakeTimers();
    try {
      const socket = new PassThrough();
      sockets.endSocketAt(socket, Date.now() + 60_000);
      vi.advanceTimersByTime(59_999);
      expect(socket.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(socket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validade além do maior timer do Node rearma até vencer", async () => {
    const { sockets } = await fresh();
    vi.useFakeTimers();
    try {
      const socket = new PassThrough();
      sockets.endSocketAt(socket, Date.now() + 30 * 24 * 60 * 60 * 1000);
      vi.advanceTimersByTime(25 * 24 * 60 * 60 * 1000);
      expect(socket.destroyed).toBe(false);
      vi.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
      expect(socket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("já vencido encerra na hora", async () => {
    const { sockets } = await fresh();
    const socket = new PassThrough();
    sockets.endSocketAt(socket, Date.now() - 1);
    expect(socket.destroyed).toBe(true);
  });
});
