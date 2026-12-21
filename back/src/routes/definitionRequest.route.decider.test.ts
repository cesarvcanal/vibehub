import { describe, it, expect, vi } from "vitest";
import { createCentralWorld, type CentralWorld } from "../testkit/centralWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

function readDecider(world: CentralWorld, cookie: string | undefined, projectId: string = world.projectId) {
  return world.app.inject({ method: "GET", url: `/api/projects/${projectId}/decider`, headers: cookie ? { cookie } : {} });
}

function setDecider(world: CentralWorld, cookie: string | undefined, userId: unknown, projectId: string = world.projectId) {
  return world.app.inject({
    method: "PUT", url: `/api/projects/${projectId}/decider`, headers: cookie ? { cookie } : {}, payload: { userId },
  });
}

async function listedProject(world: CentralWorld, cookie: string): Promise<Record<string, unknown>> {
  const listing = await world.app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
  return (listing.json().projects as Array<Record<string, unknown> & { id: string }>).find((project) => project.id === world.projectId)!;
}

describe("quem decide em cada projeto", () => {
  it("o projeto que nunca teve o campo é lido sem ninguém que decide, com quem trabalha nele como candidato", async () => {
    const world = await createCentralWorld();

    const read = await readDecider(world, world.ownerCookie);

    expect(read.statusCode).toBe(200);
    expect(read.json().decider).toBeNull();
    expect((read.json().candidates as Array<{ username: string }>).map((candidate) => candidate.username).sort()).toEqual(["alex", "blake", "owner"]);
    expect(await listedProject(world, world.ownerCookie)).not.toHaveProperty("deciderUserId");
  });

  it("o dono da instalação escolhe quem decide, e o projeto passa a dizer quem é", async () => {
    const world = await createCentralWorld();

    const chosen = await setDecider(world, world.ownerCookie, world.blake.id);

    expect(chosen.statusCode).toBe(200);
    expect(chosen.json().decider).toEqual({ id: world.blake.id, username: "blake" });
    expect((await readDecider(world, world.ownerCookie)).json().decider).toEqual({ id: world.blake.id, username: "blake" });
    expect((await listedProject(world, world.alex.cookie)).deciderUserId).toBe(world.blake.id);
  });

  it("escolher ninguém tira o campo do projeto", async () => {
    const world = await createCentralWorld();
    await setDecider(world, world.ownerCookie, world.blake.id);

    const cleared = await setDecider(world, world.ownerCookie, null);

    expect(cleared.json().decider).toBeNull();
    expect(await listedProject(world, world.ownerCookie)).not.toHaveProperty("deciderUserId");
  });

  it("recusa quem não trabalha no projeto e mantém quem decidia", async () => {
    const world = await createCentralWorld();
    const outsider = await world.addMember("drew");
    await setDecider(world, world.ownerCookie, world.blake.id);

    const refused = await setDecider(world, world.ownerCookie, outsider.id);

    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/does not work on this project/);
    expect((await readDecider(world, world.ownerCookie)).json().decider).toEqual({ id: world.blake.id, username: "blake" });
  });

  it.each([
    ["um id que não é de ninguém", "no-such-user"],
    ["um valor que não é texto", 42],
    ["nenhum valor", undefined],
  ])("recusa %s com 400", async (_case, userId) => {
    const world = await createCentralWorld();

    expect((await setDecider(world, world.ownerCookie, userId)).statusCode).toBe(400);
  });

  it("quem decide e perde o acesso de trabalho ao projeto deixa de decidir, sem o projeto ser regravado", async () => {
    const world = await createCentralWorld();
    await setDecider(world, world.ownerCookie, world.blake.id);

    await world.app.inject({ method: "DELETE", url: `/api/projects/${world.projectId}/shares/${world.blake.id}`, headers: { cookie: world.ownerCookie } });

    expect((await readDecider(world, world.ownerCookie)).json().decider).toBeNull();
    expect((await listedProject(world, world.ownerCookie)).deciderUserId).toBe(world.blake.id);
  });

  it.each([
    ["trocar quem decide", "alex"],
    ["tirar quem decide", null],
  ] as const)("%s avisa o painel de quem decidia antes", async (_case, nextDecider) => {
    const world = await createCentralWorld();
    const sdkManager = await import("../services/sdk/manager.js");
    const registry = await import("../services/board/registry.js");
    const { fakeDriverChild } = await import("../testkit/fakeDriverChild.js");
    const { FakeSocket } = await import("../testkit/fakeSocket.js");
    await setDecider(world, world.ownerCookie, world.blake.id);
    const centralOfBlakeId = await world.ensureCentralOf(world.blake.cookie);
    await registry.applyOpenTerminal(centralOfBlakeId);
    sdkManager.setDriverSpawnerForTesting(() => fakeDriverChild() as never);
    const centralSession = sdkManager.ensureDriverSession({ cardId: centralOfBlakeId, label: "central", command: { file: "driver", args: [] } });
    const panelOfPreviousDecider = new FakeSocket();
    sdkManager.attachSocket(centralSession, panelOfPreviousDecider as never);
    const panelNotices = () => panelOfPreviousDecider.sent.filter((frame) => frame === JSON.stringify({ type: "central_panel_changed" })).length;
    const noticesBefore = panelNotices();

    await setDecider(world, world.ownerCookie, nextDecider === null ? null : world[nextDecider].id);

    expect(panelNotices()).toBe(noticesBefore + 1);
  });

  it("um membro não lê os candidatos nem escolhe quem decide: 403", async () => {
    const world = await createCentralWorld();

    expect((await readDecider(world, world.alex.cookie)).statusCode).toBe(403);
    expect((await setDecider(world, world.alex.cookie, world.alex.id)).statusCode).toBe(403);
    expect(await listedProject(world, world.ownerCookie)).not.toHaveProperty("deciderUserId");
  });

  it("sem sessão responde 401, e um projeto que não existe responde 404", async () => {
    const world = await createCentralWorld();

    expect((await readDecider(world, undefined)).statusCode).toBe(401);
    expect((await setDecider(world, undefined, world.blake.id)).statusCode).toBe(401);
    expect((await readDecider(world, world.ownerCookie, "no-such-project")).statusCode).toBe(404);
    expect((await setDecider(world, world.ownerCookie, world.blake.id, "no-such-project")).statusCode).toBe(404);
  });
});
