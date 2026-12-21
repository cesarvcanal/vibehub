import { describe, it, expect, vi } from "vitest";
import { createDefinitionWorld, DEFINITION_QUESTION, type DefinitionWorld } from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const SHOP_PENDENCY = "Which store do I use for the test with real data?";
const DEPOT_PENDENCY = "Do I keep the old stock report?";
const DEPOT_REQUEST = "Does the depot count damaged boxes?";

interface AwaitingProject {
  projectId: string;
  projectName: string;
  centralId?: string;
  pendencies: Array<{ id: string; question: string; state: string }>;
  requests: Array<{ id: string; question: string; state: string; cardReachable: boolean; requestedBy?: { username: string } }>;
}

interface TwoProjectWorld extends DefinitionWorld {
  depotId: string;
  blakeShopCentralId: string;
  blakeDepotCentralId: string;
}

function readAwaitingAnswers(world: DefinitionWorld, cookie: string | undefined) {
  return world.app.inject({ method: "GET", url: "/api/me/awaiting-answers", headers: cookie ? { cookie } : {} });
}

async function awaitingProjectsOf(world: DefinitionWorld, cookie: string): Promise<AwaitingProject[]> {
  return (await readAwaitingAnswers(world, cookie)).json().projects as AwaitingProject[];
}

async function createPendency(world: DefinitionWorld, centralId: string, question: string): Promise<string> {
  const created = await world.callTool("vibehub_central_pendency_create", { card: centralId, question, blocks: "The next step", options: ["Yes", "No"] });
  return (created.pendency as { id: string }).id;
}

async function setDeciderOf(world: DefinitionWorld, projectId: string, userId: string): Promise<void> {
  await world.app.inject({ method: "PUT", url: `/api/projects/${projectId}/decider`, headers: { cookie: world.ownerCookie }, payload: { userId } });
}

async function createTwoProjectWorld(): Promise<TwoProjectWorld> {
  const world = await createDefinitionWorld();
  const registry = await import("../services/board/registry.js");
  const depotId = await world.createProject("depot");
  await world.shareProject(depotId, world.alex.id, "work");
  await world.shareProject(depotId, world.blake.id, "work");
  await setDeciderOf(world, depotId, world.blake.id);
  const blakeShopCentralId = await world.ensureCentralOf(world.blake.cookie);
  const blakeDepotCentralId = await world.ensureCentralOf(world.blake.cookie, depotId);
  await createPendency(world, world.centralId, "A question for alex only");
  await createPendency(world, blakeShopCentralId, SHOP_PENDENCY);
  await createPendency(world, blakeDepotCentralId, DEPOT_PENDENCY);
  const depotCard = await registry.createCard({ projectId: depotId, title: "depot work" }, {}, { ownerUserId: world.alex.id, actorUserId: world.alex.id });
  await world.sendRequest();
  await world.sendRequest({ card: depotCard.id, question: DEPOT_REQUEST });
  return { ...world, depotId, blakeShopCentralId, blakeDepotCentralId };
}

describe("GET /api/me/awaiting-answers — o que espera resposta da pessoa em todos os projetos", () => {
  it("devolve, por projeto, as pendências abertas das centrais da pessoa e os pedidos em que ela decide", async () => {
    const world = await createTwoProjectWorld();

    const projects = await awaitingProjectsOf(world, world.blake.cookie);

    expect(projects.map((project) => [project.projectId, project.projectName, project.centralId])).toEqual([
      [world.depotId, "depot", world.blakeDepotCentralId],
      [world.projectId, "shop", world.blakeShopCentralId],
    ]);
    expect(projects.map((project) => project.pendencies.map((pendency) => pendency.question))).toEqual([[DEPOT_PENDENCY], [SHOP_PENDENCY]]);
    expect(projects.map((project) => project.requests.map((request) => request.question))).toEqual([[DEPOT_REQUEST], [DEFINITION_QUESTION]]);
    expect(projects[0]!.requests[0]).toMatchObject({ state: "sent", cardReachable: false });
    expect(projects[0]!.requests[0]).not.toHaveProperty("cardId");
    expect(projects[0]!.requests[0]).not.toHaveProperty("requestedBy");
  });

  it("cada pessoa vê só o que é dela: outra pessoa, o dono da instalação e quem não tem acesso não veem as pendências nem os pedidos alheios", async () => {
    const world = await createTwoProjectWorld();

    const ofAlex = await awaitingProjectsOf(world, world.alex.cookie);

    expect(ofAlex).toEqual([expect.objectContaining({ projectId: world.projectId, centralId: world.centralId, requests: [] })]);
    expect(ofAlex[0]!.pendencies.map((pendency) => pendency.question)).toEqual(["A question for alex only"]);
    expect(await awaitingProjectsOf(world, world.ownerCookie)).toEqual([]);
    expect(await awaitingProjectsOf(world, world.drew.cookie)).toEqual([]);
    expect(await awaitingProjectsOf(world, world.casey.cookie)).toEqual([]);
  });

  it("sem sessão responde 401", async () => {
    const world = await createDefinitionWorld();

    expect((await readAwaitingAnswers(world, undefined)).statusCode).toBe(401);
  });

  it("o pedido respondido, a pendência fechada e o rascunho não entram, e o projeto sem nada aberto some da lista", async () => {
    const world = await createTwoProjectWorld();
    await world.draftRequest({ question: "A draft nobody sent" });
    const [depot, shop] = await awaitingProjectsOf(world, world.blake.cookie);

    await world.callTool("vibehub_central_pendency_cancel", { card: world.blakeDepotCentralId, pendency: depot!.pendencies[0]!.id });
    await world.app.inject({
      method: "POST", url: `/api/projects/${world.depotId}/definition-requests/${depot!.requests[0]!.id}/answer`,
      headers: { cookie: world.blake.cookie }, payload: { answer: "Round down" },
    });

    const afterAnswering = await awaitingProjectsOf(world, world.blake.cookie);
    expect(afterAnswering.map((project) => project.projectId)).toEqual([world.projectId]);
    expect(afterAnswering[0]!.requests.map((request) => request.id)).toEqual(shop!.requests.map((request) => request.id));
  });

  it("quando outra pessoa passa a decidir no projeto, os pedidos dele mudam de dono e as pendências da central ficam", async () => {
    const world = await createTwoProjectWorld();

    await setDeciderOf(world, world.depotId, world.alex.id);

    const ofBlake = await awaitingProjectsOf(world, world.blake.cookie);
    const ofAlex = await awaitingProjectsOf(world, world.alex.cookie);
    expect(ofBlake.find((project) => project.projectId === world.depotId)).toMatchObject({ requests: [], pendencies: [{ question: DEPOT_PENDENCY }] });
    const depotOfAlex = ofAlex.find((project) => project.projectId === world.depotId)!;
    expect(depotOfAlex.requests).toEqual([expect.objectContaining({ question: DEPOT_REQUEST, cardReachable: true, requestedBy: expect.objectContaining({ username: "alex" }) })]);
    expect(depotOfAlex).not.toHaveProperty("centralId");
    expect(depotOfAlex.pendencies).toEqual([]);
  });

  it("quem perde o acesso ao projeto deixa de ver as pendências e os pedidos dele", async () => {
    const world = await createTwoProjectWorld();
    const registry = await import("../services/board/registry.js");

    await registry.unshare("project", world.depotId, world.blake.id);

    expect((await awaitingProjectsOf(world, world.blake.cookie)).map((project) => project.projectId)).toEqual([world.projectId]);
  });
});
