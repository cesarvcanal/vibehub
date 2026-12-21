import { describe, it, expect, vi } from "vitest";
import { bootBoardServer, type BoardServer } from "../testkit/boardServer.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

interface CentralWorld extends BoardServer {
  projectId: string;
  alex: { id: string; cookie: string };
  blake: { id: string; cookie: string };
}

async function createWorld(): Promise<CentralWorld> {
  const server = await bootBoardServer();
  const projectId = await server.createProject("shop");
  const alex = await server.addMember("alex");
  const blake = await server.addMember("blake");
  await server.shareProject(projectId, alex.id, "work");
  await server.shareProject(projectId, blake.id, "work");
  return { ...server, projectId, alex, blake };
}

function ensureCentral(world: CentralWorld, cookie: string, projectId: string = world.projectId) {
  return world.app.inject({ method: "POST", url: `/api/projects/${projectId}/central`, headers: { cookie } });
}

async function createWorldWithCentralOfAlex() {
  const world = await createWorld();
  const centralId = (await ensureCentral(world, world.alex.cookie)).json().card.id as string;
  return { ...world, centralId };
}

async function listedCardIds(world: CentralWorld, cookie: string, url: string): Promise<string[]> {
  const listing = await world.app.inject({ method: "GET", url, headers: { cookie } });
  return (listing.json().cards as Array<{ id: string }>).map((card) => card.id);
}

describe("POST /api/projects/:id/central", () => {
  it("garante a central de quem está na sessão e devolve a mesma na segunda chamada", async () => {
    const world = await createWorld();
    const first = await ensureCentral(world, world.alex.cookie);
    expect(first.statusCode).toBe(200);
    expect(first.json().card).toMatchObject({ central: true, ownerUserId: world.alex.id, projectId: world.projectId });
    const second = await ensureCentral(world, world.alex.cookie);
    expect(second.json().card.id).toBe(first.json().card.id);
  });

  it("ignora a pessoa mandada no corpo: a central é sempre de quem está na sessão", async () => {
    const world = await createWorld();
    const asked = await world.app.inject({
      method: "POST", url: `/api/projects/${world.projectId}/central`, headers: { cookie: world.alex.cookie },
      payload: { userId: world.blake.id, ownerUserId: world.blake.id },
    });
    expect(asked.json().card.ownerUserId).toBe(world.alex.id);
  });

  it("cada pessoa recebe a sua central, e o dono da instalação também tem a dele", async () => {
    const world = await createWorld();
    const centralIds = await Promise.all(
      [world.alex.cookie, world.blake.cookie, world.ownerCookie].map(async (cookie) => (await ensureCentral(world, cookie)).json().card.id as string),
    );
    expect(new Set(centralIds).size).toBe(3);
  });

  it("prepara o espaço de trabalho no runner só quando a central nasce", async () => {
    const world = await createWorld();
    const created = (await ensureCentral(world, world.alex.cookie)).json().card as { worktreeSlug: string };
    const scriptsOfTheCentral = () => world.runnerScripts.filter((script) => script.includes(created.worktreeSlug));
    await vi.waitFor(() => expect(scriptsOfTheCentral().length).toBeGreaterThan(0));
    const scriptsAfterCreation = scriptsOfTheCentral().length;
    await ensureCentral(world, world.alex.cookie);
    await new Promise((resolve) => setImmediate(resolve));
    expect(scriptsOfTheCentral()).toHaveLength(scriptsAfterCreation);
  });

  it("sem sessão responde 401", async () => {
    const world = await createWorld();
    expect((await world.app.inject({ method: "POST", url: `/api/projects/${world.projectId}/central` })).statusCode).toBe(401);
  });

  it("projeto fora do alcance do membro responde 404, igual a um projeto que não existe", async () => {
    const world = await createWorld();
    const outsider = await world.addMember("drew");
    expect((await ensureCentral(world, outsider.cookie)).statusCode).toBe(404);
    expect((await ensureCentral(world, world.ownerCookie, "missing-project")).statusCode).toBe(404);
  });

  it("membro que vê o projeto sem poder trabalhar nele recebe 403 e nenhuma central é criada", async () => {
    const world = await createWorld();
    const reader = await world.addMember("casey");
    await world.shareProject(world.projectId, reader.id, "view");
    const refused = await ensureCentral(world, reader.cookie);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/not shared with you to work on/);
    const registry = await import("../services/board/registry.js");
    expect((await registry.listAllCards()).filter((card) => card.ownerUserId === reader.id)).toEqual([]);
  });
});

describe("a central fora da lista de conversas", () => {
  it.each([
    ["do projeto", (world: CentralWorld) => `/api/projects/${world.projectId}/cards`],
    ["de todos os projetos", () => "/api/cards"],
  ])("a listagem %s não traz a central, nem para a pessoa nem para o dono da instalação", async (_scope, urlOf) => {
    const world = await createWorldWithCentralOfAlex();
    const workCardId = (await world.app.inject({
      method: "POST", url: "/api/cards", headers: { cookie: world.alex.cookie }, payload: { projectId: world.projectId, title: "work" },
    })).json().card.id as string;
    expect(await listedCardIds(world, world.alex.cookie, urlOf(world))).toEqual([workCardId]);
    expect(await listedCardIds(world, world.ownerCookie, urlOf(world))).toEqual([workCardId]);
  });
});

describe("a central é só da pessoa", () => {
  it("a própria pessoa lê e escreve na central dela", async () => {
    const world = await createWorldWithCentralOfAlex();
    const read = await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}`, headers: { cookie: world.alex.cookie } });
    expect(read.statusCode).toBe(200);
    const renamed = await world.app.inject({
      method: "PATCH", url: `/api/cards/${world.centralId}`, headers: { cookie: world.alex.cookie }, payload: { title: "Coordination" },
    });
    expect(renamed.statusCode).toBe(200);
  });

  it("outro membro do mesmo projeto recebe 404 na rota do card, no envio de mensagem e nos websockets do chat", async () => {
    const world = await createWorldWithCentralOfAlex();
    const asBlake = { headers: { cookie: world.blake.cookie } };
    expect((await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}`, ...asBlake })).statusCode).toBe(404);
    const sent = await world.app.inject({ method: "POST", url: `/api/cards/${world.centralId}/messages`, ...asBlake, payload: { text: "hi" } });
    expect(sent.statusCode).toBe(404);
    await expect(world.app.injectWS(`/api/cards/${world.centralId}/sdk`, asBlake)).rejects.toThrow(/404/);
    await expect(world.app.injectWS(`/api/cards/${world.centralId}/chat`, asBlake)).rejects.toThrow(/404/);
    await expect(world.app.injectWS(`/api/cards/${world.centralId}/terminal`, asBlake)).rejects.toThrow(/404/);
  });

  it("o dono da instalação lê a central de outra pessoa, mas não envia mensagem nem abre o chat para digitar", async () => {
    const world = await createWorldWithCentralOfAlex();
    const asOwner = { headers: { cookie: world.ownerCookie } };
    const read = await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}`, ...asOwner });
    expect(read.statusCode).toBe(200);
    expect(read.json().card).toMatchObject({ id: world.centralId, central: true });
    const sent = await world.app.inject({ method: "POST", url: `/api/cards/${world.centralId}/messages`, ...asOwner, payload: { text: "hi" } });
    expect(sent.statusCode).toBe(403);
    await expect(world.app.injectWS(`/api/cards/${world.centralId}/sdk`, asOwner)).rejects.toThrow(/403/);
    const registry = await import("../services/board/registry.js");
    expect((await registry.getCard(world.centralId))?.lastMessageFrom).toBeUndefined();
  });

  it("o dono da instalação não renomeia, não abre e não reinicia a central de outra pessoa", async () => {
    const world = await createWorldWithCentralOfAlex();
    const asOwner = { headers: { cookie: world.ownerCookie } };
    const renamed = await world.app.inject({ method: "PATCH", url: `/api/cards/${world.centralId}`, ...asOwner, payload: { title: "taken" } });
    expect(renamed.statusCode).toBe(403);
    expect((await world.app.inject({ method: "POST", url: `/api/cards/${world.centralId}/open`, ...asOwner })).statusCode).toBe(403);
    expect((await world.app.inject({ method: "POST", url: `/api/cards/${world.centralId}/restart`, ...asOwner })).statusCode).toBe(403);
  });

  it("membro que perde o acesso de trabalho ao projeto deixa de alcançar a central que tinha nele", async () => {
    const world = await createWorldWithCentralOfAlex();
    await world.app.inject({
      method: "DELETE", url: `/api/projects/${world.projectId}/shares/${world.alex.id}`, headers: { cookie: world.ownerCookie },
    });
    const read = await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}`, headers: { cookie: world.alex.cookie } });
    expect(read.statusCode).toBe(404);
    const projects = await world.app.inject({ method: "GET", url: "/api/projects", headers: { cookie: world.alex.cookie } });
    expect(projects.json().projects).toEqual([]);
  });
});

describe("a central não sai do lugar nem some", () => {
  it.each([
    ["mudar de coluna", "PATCH", "", { column: "done" }],
    ["apagar", "DELETE", "", undefined],
    ["pausar", "POST", "/pause", undefined],
    ["hibernar", "POST", "/hibernate", undefined],
  ] as const)("%s a central responde 409 para a própria pessoa e nada muda", async (_action, method, suffix, payload) => {
    const world = await createWorldWithCentralOfAlex();
    const registry = await import("../services/board/registry.js");
    await registry.applyOpenTerminal(world.centralId);
    const readSituation = async () => {
      const central = await registry.getCard(world.centralId);
      return central && { column: central.column, position: central.position, pausedAt: central.pausedAt, hibernatedAt: central.hibernatedAt };
    };
    const before = await readSituation();
    const refused = await world.app.inject({
      method, url: `/api/cards/${world.centralId}${suffix}`, headers: { cookie: world.alex.cookie }, ...(payload ? { payload } : {}),
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/the project central cannot be/);
    expect(before).toBeDefined();
    expect(await readSituation()).toEqual(before);
  });

  it("compartilhar a central responde 409 e ninguém mais passa a alcançá-la", async () => {
    const world = await createWorldWithCentralOfAlex();
    const shared = await world.app.inject({
      method: "POST", url: `/api/cards/${world.centralId}/shares`, headers: { cookie: world.alex.cookie }, payload: { userId: world.blake.id },
    });
    expect(shared.statusCode).toBe(409);
    const read = await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}`, headers: { cookie: world.blake.cookie } });
    expect(read.statusCode).toBe(404);
  });

  it("pedir a revisão de um PR pela central responde 409 e nenhuma revisão começa", async () => {
    const world = await createWorldWithCentralOfAlex();
    const asked = await world.app.inject({
      method: "POST", url: `/api/cards/${world.centralId}/review`, headers: { cookie: world.alex.cookie },
      payload: { prNumber: 1, reviewerUserId: world.blake.id, authorUserId: world.alex.id, mergerUserId: world.alex.id },
    });
    expect(asked.statusCode).toBe(409);
    expect(asked.json().error).toMatch(/the project central cannot be reviewed/);
    const reviews = await import("../services/review/store.js");
    expect(await reviews.listReviewsForCards([world.centralId])).toEqual([]);
  });

  it("o dono da instalação também não apaga a central de outra pessoa", async () => {
    const world = await createWorldWithCentralOfAlex();
    const deleted = await world.app.inject({ method: "DELETE", url: `/api/cards/${world.centralId}`, headers: { cookie: world.ownerCookie } });
    expect(deleted.statusCode).toBe(409);
    const registry = await import("../services/board/registry.js");
    expect(await registry.getCard(world.centralId)).toBeDefined();
  });

  it("excluir o projeto apaga a central junto e purga o que ela tinha no runner", async () => {
    const world = await createWorldWithCentralOfAlex();
    const registry = await import("../services/board/registry.js");
    const central = await registry.getCard(world.centralId);
    world.runnerScripts.length = 0;
    const removed = await world.app.inject({ method: "DELETE", url: `/api/projects/${world.projectId}`, headers: { cookie: world.ownerCookie } });
    expect(removed.statusCode).toBe(200);
    expect((removed.json().cards as Array<{ id: string }>).map((card) => card.id)).toEqual([world.centralId]);
    expect(await registry.getCard(world.centralId)).toBeUndefined();
    await vi.waitFor(() => expect(world.runnerScripts.some((script) => script.includes(central!.tmuxSession))).toBe(true));
  });
});
