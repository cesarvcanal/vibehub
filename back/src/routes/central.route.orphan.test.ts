import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { describe, it, expect, vi } from "vitest";
import { bootBoardServer, type BoardServer } from "../testkit/boardServer.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

async function openCentral(server: BoardServer, cookie: string, projectId: string) {
  return server.app.inject({ method: "POST", url: `/api/projects/${projectId}/central`, headers: { cookie } });
}

async function createWorldWithCentrals() {
  const server = await bootBoardServer();
  const registry = await import("../services/board/registry.js");
  const shopProjectId = await server.createProject("shop");
  const blogProjectId = await server.createProject("blog");
  const alex = await server.addMember("alex");
  const blake = await server.addMember("blake");
  for (const [projectId, person] of [[shopProjectId, alex], [blogProjectId, alex], [shopProjectId, blake]] as const) {
    await server.shareProject(projectId, person.id, "work");
  }
  const alexShopCentralId = (await openCentral(server, alex.cookie, shopProjectId)).json().card.id as string;
  const alexBlogCentralId = (await openCentral(server, alex.cookie, blogProjectId)).json().card.id as string;
  const blakeShopCentralId = (await openCentral(server, blake.cookie, shopProjectId)).json().card.id as string;
  const alexShopCentral = (await registry.getCard(alexShopCentralId))!;
  const existingCentralIds = async () =>
    (await registry.listAllCards()).filter((card) => registry.cardRegistry.isCentralCard(card)).map((card) => card.id).sort();
  server.runnerScripts.length = 0;
  return { server, registry, shopProjectId, blogProjectId, alex, blake, alexShopCentralId, alexBlogCentralId, blakeShopCentralId, alexShopCentral, existingCentralIds };
}

type World = Awaited<ReturnType<typeof createWorldWithCentrals>>;

function removeProjectShare(world: World, projectId: string, userId: string) {
  return world.server.app.inject({
    method: "DELETE", url: `/api/projects/${projectId}/shares/${userId}`, headers: { cookie: world.server.ownerCookie },
  });
}

function purgedInRunner(world: World): boolean {
  return world.server.runnerScripts.some((script) => script.includes(world.alexShopCentral.tmuxSession));
}

describe("a central de quem deixou de existir ou de alcançar o projeto", () => {
  it("remover o usuário apaga todas as centrais dele, purga o que tinham no runner e deixa as dos outros", async () => {
    const world = await createWorldWithCentrals();

    const removed = await world.server.app.inject({
      method: "DELETE", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie },
    });

    expect(removed.statusCode).toBe(200);
    expect(await world.existingCentralIds()).toEqual([world.blakeShopCentralId]);
    expect(purgedInRunner(world)).toBe(true);
  });

  it("a vaga de navegador da central apagada é devolvida, sem ficar retida", async () => {
    const world = await createWorldWithCentrals();
    const slotsInUse = async () => (await world.registry.listAllCards()).map((card) => card.browserSlot);
    expect(await slotsInUse()).toContain(world.alexShopCentral.browserSlot);

    await world.server.app.inject({ method: "DELETE", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie } });

    expect(await slotsInUse()).not.toContain(world.alexShopCentral.browserSlot);
    expect(await world.registry.listBrowserSlotHolds()).toEqual([]);
  });

  it("tirar o compartilhamento do projeto apaga só a central daquela pessoa naquele projeto", async () => {
    const world = await createWorldWithCentrals();

    const unshared = await removeProjectShare(world, world.shopProjectId, world.alex.id);

    expect(unshared.statusCode).toBe(200);
    expect(await world.existingCentralIds()).toEqual([world.alexBlogCentralId, world.blakeShopCentralId].sort());
    expect(purgedInRunner(world)).toBe(true);
  });

  it("tirar o compartilhamento duas vezes responde igual e não apaga mais nada", async () => {
    const world = await createWorldWithCentrals();
    await removeProjectShare(world, world.shopProjectId, world.alex.id);

    const again = await removeProjectShare(world, world.shopProjectId, world.alex.id);

    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true, removed: false });
    expect(await world.existingCentralIds()).toEqual([world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });

  it("rebaixar o compartilhamento do projeto para só leitura apaga a central da pessoa nele", async () => {
    const world = await createWorldWithCentrals();

    await world.server.shareProject(world.shopProjectId, world.alex.id, "view");

    expect(await world.existingCentralIds()).toEqual([world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });

  it("compartilhar de novo para trabalhar dá à pessoa uma central nova, sem a conversa antiga", async () => {
    const world = await createWorldWithCentrals();
    await removeProjectShare(world, world.shopProjectId, world.alex.id);
    await world.server.shareProject(world.shopProjectId, world.alex.id, "work");

    const reopened = await openCentral(world.server, world.alex.cookie, world.shopProjectId);

    expect(reopened.statusCode).toBe(200);
    expect(reopened.json().card.id).not.toBe(world.alexShopCentralId);
  });

  it("confirmar de novo o mesmo compartilhamento de trabalho mantém a central", async () => {
    const world = await createWorldWithCentrals();

    await world.server.shareProject(world.shopProjectId, world.alex.id, "work");

    expect(await world.existingCentralIds()).toEqual([world.alexShopCentralId, world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });

  it("o dono que vira membro perde as centrais dos projetos que não foram compartilhados com ele", async () => {
    const world = await createWorldWithCentrals();
    const promoted = await world.server.app.inject({
      method: "PATCH", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie }, payload: { role: "owner" },
    });
    expect(promoted.statusCode).toBe(200);
    await removeProjectShare(world, world.blogProjectId, world.alex.id);
    expect(await world.existingCentralIds()).toHaveLength(3);

    const demoted = await world.server.app.inject({
      method: "PATCH", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie }, payload: { role: "member" },
    });

    expect(demoted.statusCode).toBe(200);
    expect(await world.existingCentralIds()).toEqual([world.alexShopCentralId, world.blakeShopCentralId].sort());
  });

  it("ao remover o usuário, as conexões abertas dele caem e a identidade git some antes de o runner começar a apagar a central", async () => {
    const world = await createWorldWithCentrals();
    const { trackSessionSockets } = await import("../auth/sessionSockets.js");
    const userGit = await import("../auth/userGit.js");
    await userGit.setUserGit(world.alex.id, { gitName: "Alex", gitEmail: "alex@example.com" });
    const upgradeSource = createServer();
    trackSessionSockets(upgradeSource);
    const openTerminalSocket = new PassThrough();
    upgradeSource.emit("upgrade", { headers: { cookie: world.alex.cookie } }, openTerminalSocket, Buffer.alloc(0));
    const whenRunnerStartedPurging: { socketClosed?: boolean; gitIdentity?: Promise<unknown> } = {};
    world.server.runnerScripts.push = (script: string) => {
      if (whenRunnerStartedPurging.gitIdentity === undefined && script.includes(world.alexShopCentral.tmuxSession)) {
        whenRunnerStartedPurging.socketClosed = openTerminalSocket.destroyed;
        whenRunnerStartedPurging.gitIdentity = userGit.getUserGit(world.alex.id);
      }
      return 0;
    };

    const removed = await world.server.app.inject({
      method: "DELETE", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie },
    });

    expect(removed.statusCode).toBe(200);
    expect(whenRunnerStartedPurging.socketClosed).toBe(true);
    expect(await whenRunnerStartedPurging.gitIdentity).toBeNull();
  });

  it("a central que a pessoa voltou a alcançar entre a decisão de apagar e a purga não é apagada", async () => {
    const world = await createWorldWithCentrals();
    const { isCentralOutOfReach } = await import("../auth/access.js");
    const { centralService } = await import("../services/central/central.service.js");
    await world.registry.unshare("project", world.shopProjectId, world.alex.id);
    const centralsWhenTheShareWasGone = await world.registry.cardRegistry.listCentralsOf(world.alex.id);
    await world.server.shareProject(world.shopProjectId, world.alex.id, "work");

    const purged = await centralService.purgeCentralsOutOfReach(centralsWhenTheShareWasGone, isCentralOutOfReach);

    expect(purged).toEqual([]);
    expect(await world.existingCentralIds()).toEqual([world.alexShopCentralId, world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });

  it("purga que o runner não completou aparece na resposta, com a etapa que ficou por fazer", async () => {
    const world = await createWorldWithCentrals();
    world.server.runnerScripts.push = () => {
      throw new Error("runner down");
    };

    const unshared = await removeProjectShare(world, world.shopProjectId, world.alex.id);

    expect(unshared.statusCode).toBe(200);
    const [purgedCentral] = unshared.json().purgedCentrals;
    expect(purgedCentral.cardId).toBe(world.alexShopCentralId);
    expect(purgedCentral.incomplete).toContain("runner");
    expect(unshared.json().purgedCentrals).toHaveLength(1);
    expect(await world.existingCentralIds()).toEqual([world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });

  it.each([
    ["tirar de novo o compartilhamento", (world: World) => removeProjectShare(world, world.shopProjectId, world.alex.id)],
    ["rebaixar de novo para membro", (world: World) => world.server.app.inject({
      method: "PATCH", url: `/api/users/${world.alex.id}`, headers: { cookie: world.server.ownerCookie }, payload: { role: "member" },
    })],
  ])("a central que não saiu do board na primeira tentativa aparece na resposta e sai ao %s", async (_retry, retry) => {
    const world = await createWorldWithCentrals();
    vi.spyOn(world.registry, "removeCard").mockRejectedValueOnce(new Error("disk refused the write"));

    const unshared = await removeProjectShare(world, world.shopProjectId, world.alex.id);

    expect(unshared.json().purgedCentrals).toMatchObject([{ cardId: world.alexShopCentralId, incomplete: expect.arrayContaining(["board"]) }]);
    expect(await world.existingCentralIds()).toContain(world.alexShopCentralId);

    const retried = await retry(world);

    expect(retried.json().purgedCentrals).toMatchObject([{ cardId: world.alexShopCentralId, incomplete: [] }]);
    expect(await world.existingCentralIds()).toEqual([world.alexBlogCentralId, world.blakeShopCentralId].sort());
  });
});
