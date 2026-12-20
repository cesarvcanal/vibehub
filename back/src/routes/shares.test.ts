import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";

/**
 * SHARING — what a member can reach once a card (or a project) has been handed to them, and what
 * they still cannot.
 *
 * Every test boots a server and scrypt-hashes several passwords; the budget is wide on purpose.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let dir = "";
let app: FastifyInstance;
const accountUsage = vi.fn();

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
  // Creating a card pre-provisions its workspace in the background; there is no Docker here.
  vi.doMock("../services/board/workspace.js", async () => {
    const actual = await vi.importActual<typeof import("../services/board/workspace.js")>(
      "../services/board/workspace.js",
    );
    return {
      ...actual,
      prepareCard: vi.fn(async () => undefined),
      openCard: vi.fn(async () => undefined),
      applySessionChange: vi.fn(async () => null),
      killCardSession: vi.fn(async () => undefined),
    };
  });
  vi.doMock("../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../runtime/host.js")>("../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ ...actual.hostExecutor(), pipeCommand: () => ({ file: "tail", args: ["-f", "/dev/null"] }) }) };
  });
  // The plan usage reads a credential out of the runner and calls Anthropic; neither exists here.
  vi.doMock("../services/accounts/usage.js", async () => {
    const actual = await vi.importActual<typeof import("../services/accounts/usage.js")>("../services/accounts/usage.js");
    return { ...actual, accountUsage };
  });
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

function cookieOf(res: { cookies: { name: string; value: string }[] }): string {
  return `vibehub_session=${res.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
}

interface World {
  owner: string;
  member: string;
  memberId: string;
  projectId: string;
  cardId: string;
}

/** An owner with one project and one card, plus a member who has been given nothing yet. */
async function world(): Promise<World> {
  const owner = cookieOf(await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  }));
  const created = await app.inject({
    method: "POST", url: "/api/users", headers: { cookie: owner },
    payload: { username: "alex", password: "supersecret", role: "member" },
  });
  const memberId = created.json().user.id as string;
  const member = cookieOf(await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "alex", password: "supersecret" },
  }));
  const projectId = (await app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: owner }, payload: { name: "erp-aux" },
  })).json().project.id as string;
  const cardId = (await app.inject({
    method: "POST", url: "/api/cards", headers: { cookie: owner },
    payload: { projectId, title: "conciliação" },
  })).json().card.id as string;
  return { owner, member, memberId, projectId, cardId };
}

async function addMember(ownerCookie: string, username: string): Promise<{ id: string; cookie: string }> {
  const created = await app.inject({
    method: "POST", url: "/api/users", headers: { cookie: ownerCookie },
    payload: { username, password: "supersecret", role: "member" },
  });
  const cookie = cookieOf(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "supersecret" } }));
  return { id: created.json().user.id as string, cookie };
}

async function createCardAs(cookie: string, projectId: string) {
  return await app.inject({ method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId, title: "do membro" } });
}

async function share(w: World, path: string, id: string, level = "work") {
  return await app.inject({
    method: "POST", url: `/api/${path}/${id}/shares`, headers: { cookie: w.owner },
    payload: { userId: w.memberId, level },
  });
}

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "vibehub-shares-")); app = await boot(); });
afterEach(async () => { await app?.close(); await rm(dir, { recursive: true, force: true }); vi.unstubAllGlobals(); });

describe("a card shared to work on", () => {
  it("puts the card — and the project that holds it — on the member's board", async () => {
    const w = await world();
    expect((await share(w, "cards", w.cardId)).statusCode).toBe(200);

    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(cards.json().cards.map((c: { id: string }) => c.id)).toEqual([w.cardId]);

    // The card has to appear somewhere, and where it appears is under its project.
    const projects = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: w.member } });
    expect(projects.json().projects.map((p: { id: string }) => p.id)).toEqual([w.projectId]);
  });

  it("lets them read it and change it", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}`, headers: { cookie: w.member } })).statusCode)
      .toBe(200);
    const patched = await app.inject({
      method: "PATCH", url: `/api/cards/${w.cardId}`, headers: { cookie: w.member }, payload: { title: "conciliação v2" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().card.title).toBe("conciliação v2");
  });

  it("does not hand them the OTHER cards of the same project", async () => {
    const w = await world();
    const other = (await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie: w.owner },
      payload: { projectId: w.projectId, title: "outra coisa" },
    })).json().card.id as string;
    await share(w, "cards", w.cardId);

    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(cards.json().cards.map((c: { id: string }) => c.id)).toEqual([w.cardId]);
    expect((await app.inject({ method: "GET", url: `/api/cards/${other}`, headers: { cookie: w.member } })).statusCode)
      .toBe(404);
  });

  it("stops the moment it is unshared", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const removed = await app.inject({
      method: "DELETE", url: `/api/cards/${w.cardId}/shares/${w.memberId}`, headers: { cookie: w.owner },
    });
    expect(removed.json()).toMatchObject({ removed: true });
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}`, headers: { cookie: w.member } })).statusCode)
      .toBe(404);
  });

  it("is idempotent — sharing again only sets the level", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    await share(w, "cards", w.cardId, "view");
    const list = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner } });
    expect(list.json().shares).toHaveLength(1);
    expect(list.json().shares[0]).toMatchObject({ level: "view", username: "alex" });
  });
});

describe("a card shared read-only", () => {
  it("reads but does not touch", async () => {
    const w = await world();
    await share(w, "cards", w.cardId, "view");

    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}`, headers: { cookie: w.member } })).statusCode)
      .toBe(200);

    for (const [method, url] of [
      ["PATCH", `/api/cards/${w.cardId}`],
      ["POST", `/api/cards/${w.cardId}/messages`],
      ["POST", `/api/cards/${w.cardId}/pause`],
      ["POST", `/api/cards/${w.cardId}/restart`],
    ] as const) {
      const res = await app.inject({ method, url, headers: { cookie: w.member }, payload: { title: "x", text: "oi" } });
      expect({ url, status: res.statusCode }).toEqual({ url, status: 403 });
    }
  });

  it("is beaten by a work share on the same card", async () => {
    const w = await world();
    await share(w, "projects", w.projectId, "view");
    await share(w, "cards", w.cardId, "work");
    const patched = await app.inject({
      method: "PATCH", url: `/api/cards/${w.cardId}`, headers: { cookie: w.member }, payload: { title: "meu agora" },
    });
    expect(patched.statusCode).toBe(200);
  });
});

describe("a whole project shared", () => {
  it("does not show the member the cards other people created in it, before or after the share", async () => {
    const w = await world();
    await share(w, "projects", w.projectId);
    const later = (await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie: w.owner },
      payload: { projectId: w.projectId, title: "criado depois" },
    })).json().card.id as string;

    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(cards.json().cards).toEqual([]);
    const projectCards = await app.inject({ method: "GET", url: `/api/projects/${w.projectId}/cards`, headers: { cookie: w.member } });
    expect(projectCards.json().cards).toEqual([]);
    for (const cardId of [w.cardId, later]) {
      expect((await app.inject({ method: "GET", url: `/api/cards/${cardId}`, headers: { cookie: w.member } })).statusCode).toBe(404);
    }
    const projects = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: w.member } });
    expect(projects.json().projects.map((p: { id: string }) => p.id)).toEqual([w.projectId]);
  });

  it("lets the member create a card in it, which is theirs", async () => {
    const w = await world();
    await share(w, "projects", w.projectId);

    const created = await createCardAs(w.member, w.projectId);

    expect(created.statusCode).toBe(200);
    expect(created.json().card.ownerUserId).toBe(w.memberId);
    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(cards.json().cards.map((c: { id: string }) => c.id)).toEqual([created.json().card.id]);
  });

  it("shared read-only shows the project and refuses a new card with 403", async () => {
    const w = await world();
    await share(w, "projects", w.projectId, "view");
    expect((await createCardAs(w.member, w.projectId)).statusCode).toBe(403);
  });

  it("not shared at all answers 404 to a new card, like a project that does not exist", async () => {
    const w = await world();
    expect((await createCardAs(w.member, w.projectId)).statusCode).toBe(404);
    expect((await createCardAs(w.member, "nope")).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/cards", payload: { projectId: w.projectId, title: "x" } })).statusCode).toBe(401);
  });

  it("refuses a member's new card that picks what only the install owner decides, creating nothing", async () => {
    const w = await world();
    await share(w, "projects", w.projectId);
    const refused = await app.inject({
      method: "POST", url: "/api/cards", headers: { cookie: w.member },
      payload: { projectId: w.projectId, title: "com conta", accountSlug: "somebody-else" },
    });
    expect(refused.statusCode).toBe(403);
    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(cards.json().cards).toEqual([]);
  });

  it("taken away leaves the member with the cards they created in it", async () => {
    const w = await world();
    await share(w, "projects", w.projectId);
    const mine = (await createCardAs(w.member, w.projectId)).json().card.id as string;
    await app.inject({ method: "DELETE", url: `/api/projects/${w.projectId}/shares/${w.memberId}`, headers: { cookie: w.owner } });

    expect((await app.inject({ method: "GET", url: `/api/cards/${mine}`, headers: { cookie: w.member } })).statusCode).toBe(200);
    const projects = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: w.member } });
    expect(projects.json().projects.map((p: { id: string }) => p.id)).toEqual([w.projectId]);
    expect((await createCardAs(w.member, w.projectId)).statusCode).toBe(403);
  });
});

describe("a card a member created", () => {
  async function memberCard(): Promise<World & { mine: string; other: { id: string; cookie: string } }> {
    const w = await world();
    await share(w, "projects", w.projectId);
    const mine = (await createCardAs(w.member, w.projectId)).json().card.id as string;
    return { ...w, mine, other: await addMember(w.owner, "sam") };
  }

  it("is theirs to rename, pause and delete", async () => {
    const w = await memberCard();
    const renamed = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.member }, payload: { title: "novo nome" },
    });
    expect(renamed.json().card.title).toBe("novo nome");
    const paused = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.member }, payload: { column: "paused" },
    });
    expect(paused.statusCode).toBe(200);
    const resumed = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.member }, payload: { column: "backlog" },
    });
    expect(resumed.statusCode).toBe(200);

    const deleted = await app.inject({ method: "DELETE", url: `/api/cards/${w.mine}`, headers: { cookie: w.member } });
    expect(deleted.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.mine}`, headers: { cookie: w.owner } })).statusCode).toBe(404);
  });

  it("is seen and worked by the install owner like any other card", async () => {
    const w = await memberCard();
    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.owner } });
    expect(cards.json().cards.map((c: { id: string }) => c.id).sort()).toEqual([w.cardId, w.mine].sort());
    const renamed = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.owner }, payload: { title: "pelo dono" },
    });
    expect(renamed.statusCode).toBe(200);
  });

  it("does not exist for another member of the same project, in any listing or card route", async () => {
    const w = await memberCard();
    await app.inject({
      method: "POST", url: `/api/projects/${w.projectId}/shares`, headers: { cookie: w.owner }, payload: { userId: w.other.id, level: "work" },
    });

    const cards = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.other.cookie } });
    expect(cards.json().cards).toEqual([]);
    const projectCards = await app.inject({ method: "GET", url: `/api/projects/${w.projectId}/cards`, headers: { cookie: w.other.cookie } });
    expect(projectCards.json().cards).toEqual([]);
    for (const [method, path] of [
      ["GET", ""], ["PATCH", ""], ["DELETE", ""],
      ["GET", "/messages"], ["POST", "/messages"], ["GET", "/session"], ["GET", "/review"], ["GET", "/analysis"],
      ["GET", "/branch-pr"], ["GET", "/usage"], ["GET", "/people"], ["GET", "/browser"],
      ["POST", "/open"], ["POST", "/pause"], ["POST", "/restart"], ["POST", "/hibernate"],
      ["GET", "/shares"], ["POST", "/shares"], ["DELETE", `/shares/${w.memberId}`],
    ] as const) {
      const url = `/api/cards/${w.mine}${path}`;
      const res = await app.inject({ method, url, headers: { cookie: w.other.cookie }, payload: { title: "x", text: "oi", userId: w.other.id } });
      expect({ method, url, status: res.statusCode }).toEqual({ method, url, status: 404 });
    }
    for (const socketPath of ["terminal", "chat"]) {
      await expect(app.injectWS(`/api/cards/${w.mine}/${socketPath}`, { headers: { cookie: w.other.cookie } })).rejects.toThrow(/404/);
    }
    const untouched = await app.inject({ method: "GET", url: `/api/cards/${w.mine}`, headers: { cookie: w.member } });
    expect(untouched.json().card.title).toBe("do membro");
  });

  it("is shared and unshared by the member who created it, at the level they pick", async () => {
    const w = await memberCard();
    const shared = await app.inject({
      method: "POST", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member }, payload: { userId: w.other.id, level: "view" },
    });
    expect(shared.statusCode).toBe(200);
    const list = await app.inject({ method: "GET", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member } });
    expect(list.json().shares).toMatchObject([{ userId: w.other.id, username: "sam", level: "view" }]);
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.mine}`, headers: { cookie: w.other.cookie } })).statusCode).toBe(200);
    const patchedByViewer = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.other.cookie }, payload: { title: "x" },
    });
    expect(patchedByViewer.statusCode).toBe(403);

    await app.inject({
      method: "POST", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member }, payload: { userId: w.other.id, level: "work" },
    });
    const patchedByWorker = await app.inject({
      method: "PATCH", url: `/api/cards/${w.mine}`, headers: { cookie: w.other.cookie }, payload: { title: "a quatro mãos" },
    });
    expect(patchedByWorker.statusCode).toBe(200);

    const unshared = await app.inject({
      method: "DELETE", url: `/api/cards/${w.mine}/shares/${w.other.id}`, headers: { cookie: w.member },
    });
    expect(unshared.json()).toMatchObject({ removed: true });
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.mine}`, headers: { cookie: w.other.cookie } })).statusCode).toBe(404);
  });

  it("shared to work on is not the other member's to delete, share or list the shares of", async () => {
    const w = await memberCard();
    await app.inject({
      method: "POST", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member }, payload: { userId: w.other.id, level: "work" },
    });
    for (const [method, path] of [["DELETE", ""], ["GET", "/shares"], ["POST", "/shares"], ["DELETE", `/shares/${w.other.id}`]] as const) {
      const url = `/api/cards/${w.mine}${path}`;
      const res = await app.inject({ method, url, headers: { cookie: w.other.cookie }, payload: { userId: w.memberId } });
      expect({ method, url, status: res.statusCode }).toEqual({ method, url, status: 403 });
    }
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.mine}`, headers: { cookie: w.member } })).statusCode).toBe(200);
  });

  it("lists as its people the install owner, its creator and who it was shared with, not the rest of the project", async () => {
    const w = await memberCard();
    const bystander = await addMember(w.owner, "kim");
    for (const projectMember of [w.other, bystander]) {
      await app.inject({
        method: "POST", url: `/api/projects/${w.projectId}/shares`, headers: { cookie: w.owner }, payload: { userId: projectMember.id, level: "work" },
      });
    }
    await app.inject({
      method: "POST", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member }, payload: { userId: w.other.id, level: "view" },
    });

    const people = await app.inject({ method: "GET", url: `/api/cards/${w.mine}/people`, headers: { cookie: w.member } });

    expect(people.json().people.map((person: { username: string }) => person.username).sort()).toEqual(["alex", "owner", "sam"]);
  });

  it("cannot be shared with the member who owns it", async () => {
    const w = await memberCard();
    const res = await app.inject({
      method: "POST", url: `/api/cards/${w.mine}/shares`, headers: { cookie: w.member }, payload: { userId: w.memberId },
    });
    expect(res.statusCode).toBe(400);
  });

  it("does not make its creator able to share the project", async () => {
    const w = await memberCard();
    const res = await app.inject({
      method: "POST", url: `/api/projects/${w.projectId}/shares`, headers: { cookie: w.member }, payload: { userId: w.other.id },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("conexões abertas quando o compartilhamento muda", () => {
  async function openCardChat(cardId: string, cookie: string): Promise<{ socket: WebSocket; closed: Promise<void> }> {
    if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/cards/${cardId}/chat`, { headers: { cookie } });
    onTestFinished(() => socket.terminate());
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      socket.on("open", () => resolve());
      socket.on("error", reject);
    });
    return { socket, closed };
  }
  const reshare = (w: World, level: string) => app.inject({
    method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner }, payload: { userId: w.memberId, level },
  });

  it("descompartilhar encerra na hora as conexões que a pessoa tinha abertas no card", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const members = await openCardChat(w.cardId, w.member);
    const owners = await openCardChat(w.cardId, w.owner);

    await app.inject({ method: "DELETE", url: `/api/cards/${w.cardId}/shares/${w.memberId}`, headers: { cookie: w.owner } });

    await members.closed;
    expect(owners.socket.readyState).toBe(WebSocket.OPEN);
    await expect(app.injectWS(`/api/cards/${w.cardId}/terminal`, { headers: { cookie: w.member } })).rejects.toThrow(/404/);
  });

  it("descompartilhar encerra também a conexão aberta com o id do card escrito com escape de URL", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const escapedCardId = w.cardId.replace(/^./, (firstCharacter) => `%${firstCharacter.charCodeAt(0).toString(16)}`);
    const members = await openCardChat(escapedCardId, w.member);

    await app.inject({ method: "DELETE", url: `/api/cards/${w.cardId}/shares/${w.memberId}`, headers: { cookie: w.owner } });

    await members.closed;
  });

  it("descompartilhar de quem não tinha o card compartilhado não derruba conexão nenhuma", async () => {
    const w = await world();
    const owners = await openCardChat(w.cardId, w.owner);
    const ownerId = (await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: w.owner } })).json().user.id as string;

    const unshared = await app.inject({ method: "DELETE", url: `/api/cards/${w.cardId}/shares/${ownerId}`, headers: { cookie: w.owner } });

    expect(unshared.json()).toEqual({ ok: true, removed: false });
    const answeredPing = new Promise<void>((resolve) => owners.socket.once("pong", () => resolve()));
    owners.socket.ping();
    await answeredPing;
  });

  it("rebaixar de trabalhar para só ler encerra as conexões abertas: a pessoa volta só lendo", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const members = await openCardChat(w.cardId, w.member);

    await reshare(w, "view");

    await members.closed;
    const pressed = await app.inject({ method: "POST", url: `/api/cards/${w.cardId}/chat/key`, headers: { cookie: w.member }, payload: { key: "Escape" } });
    expect(pressed.statusCode).toBe(403);
  });

  it("compartilhar de novo no mesmo nível não derruba a conexão de quem está trabalhando", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const members = await openCardChat(w.cardId, w.member);

    await reshare(w, "work");

    expect(members.socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe("what sharing never does", () => {
  it("refuses to share with an owner — they already see everything", async () => {
    const w = await world();
    const ownerId = (await app.inject({ method: "GET", url: "/api/users", headers: { cookie: w.owner } }))
      .json().users.find((u: { role: string }) => u.role === "owner").id;
    const res = await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner }, payload: { userId: ownerId },
    });
    expect(res.statusCode).toBe(400);
  });

  it("refuses a share pointing at nothing", async () => {
    const w = await world();
    const res = await app.inject({
      method: "POST", url: "/api/cards/nope/shares", headers: { cookie: w.owner }, payload: { userId: w.memberId },
    });
    expect(res.statusCode).toBe(404);
  });

  it("does not let a member share their own card onwards", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    const res = await app.inject({
      method: "POST", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.member },
      payload: { userId: w.memberId },
    });
    expect(res.statusCode).toBe(403);
  });

  it("does not survive the card, the project, or the person", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    await share(w, "projects", w.projectId);

    await app.inject({ method: "DELETE", url: `/api/projects/${w.projectId}`, headers: { cookie: w.owner } });
    const list = await app.inject({ method: "GET", url: "/api/cards", headers: { cookie: w.member } });
    expect(list.json().cards).toEqual([]);
    const shares = await app.inject({
      method: "GET", url: `/api/projects/${w.projectId}/shares`, headers: { cookie: w.owner },
    });
    expect(shares.json().shares).toEqual([]);
  });

  it("drops the shares of a removed person", async () => {
    const w = await world();
    await share(w, "cards", w.cardId);
    await app.inject({ method: "DELETE", url: `/api/users/${w.memberId}`, headers: { cookie: w.owner } });
    const shares = await app.inject({
      method: "GET", url: `/api/cards/${w.cardId}/shares`, headers: { cookie: w.owner },
    });
    expect(shares.json().shares).toEqual([]);
  });
});

/**
 * The plan usage of the account a card runs on: a member does not pick the account, but the limit
 * stops their work just the same — so the card's own reading is theirs to see, and nothing more.
 */
describe("the plan usage of a card's account", () => {
  const reading = { available: true, fiveHour: { utilization: 91, resetsAt: "2026-10-19T20:00:00Z" }, fetchedAt: 1 };

  it("is readable by a member the card was shared with, for that card's account only", async () => {
    const w = await world();
    accountUsage.mockResolvedValue(reading);
    // Not shared yet: the card does not exist for them.
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/usage`, headers: { cookie: w.member } })).statusCode)
      .toBe(404);

    await share(w, "cards", w.cardId);
    const res = await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/usage`, headers: { cookie: w.member } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ slug: "default", usage: reading });
    // No pin on the card nor on the project: the runner's built-in profile.
    expect(accountUsage).toHaveBeenCalledWith(undefined);
    // The install-wide listing stays the owner's.
    expect((await app.inject({ method: "GET", url: "/api/accounts/usage", headers: { cookie: w.member } })).statusCode)
      .toBe(403);
  });

  it("answers 401 without a session", async () => {
    const w = await world();
    expect((await app.inject({ method: "GET", url: `/api/cards/${w.cardId}/usage` })).statusCode).toBe(401);
  });
});
