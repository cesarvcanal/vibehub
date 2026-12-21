import { describe, it, expect, vi } from "vitest";
import {
  createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld, type StoredRequest,
} from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CHOSEN = DEFINITION_OPTIONS[0]!;
const OTHER_OPTION = DEFINITION_OPTIONS[1]!;
const INSTRUCTION = "Keep two decimal places.";

async function shareWorkCard(world: DefinitionWorld, userId: string, level: "work" | "view"): Promise<void> {
  await world.app.inject({
    method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId, level },
  });
}

function answerOnCard(world: DefinitionWorld, cookie: string | undefined, requestId: string, reply: Record<string, unknown>, cardId = world.workCardId) {
  return world.app.inject({
    method: "POST", url: `/api/cards/${cardId}/definition-requests/${requestId}/answer`, headers: cookie ? { cookie } : {}, payload: reply,
  });
}

async function readCardRequests(world: DefinitionWorld, cookie: string): Promise<{ canAnswer: boolean; requests: StoredRequest[] }> {
  const listed = await world.app.inject({ method: "GET", url: `/api/cards/${world.workCardId}/definition-requests`, headers: { cookie } });
  return listed.json() as { canAnswer: boolean; requests: StoredRequest[] };
}

async function readDeliveredRequest(world: DefinitionWorld, requestId: string): Promise<StoredRequest> {
  return await vi.waitFor(async () => {
    const recorded = (await world.requestsOfProject(world.ownerCookie)).requests.find((request) => request.id === requestId)!;
    expect(recorded.deliveredAt).toBeDefined();
    return recorded;
  }, { timeout: 10_000 });
}

function turnsCarrying(driver: { stdin: { written: string[] } }, text: string): number {
  return driver.stdin.written.filter((line) => line.includes(text)).length;
}

describe("quem decide responde o pedido direto no card", () => {
  it("a lista do card diz a quem decide que ele pode responder ali, e a mais ninguém", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "work");
    await world.draftRequest();

    expect((await readCardRequests(world, world.blake.cookie)).canAnswer).toBe(true);
    expect((await readCardRequests(world, world.alex.cookie)).canAnswer).toBe(false);
    expect((await readCardRequests(world, world.ownerCookie)).canAnswer).toBe(false);
  });

  it("a resposta ao rascunho vale como enviada e respondida de uma vez, em nome da pessoa do card, e entra na conversa uma vez só", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "work");
    const workDriver = await world.startWorkChat();
    const draft = await world.draftRequest();
    const answeredAfter = Date.now();

    const answered = await answerOnCard(world, world.blake.cookie, draft.id, { answer: CHOSEN, instruction: INSTRUCTION });
    const delivered = await readDeliveredRequest(world, draft.id);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().request).toMatchObject({ id: draft.id, state: "answered", answer: CHOSEN, instruction: INSTRUCTION, answeredByUserId: world.blake.id });
    expect(delivered).toMatchObject({
      question: DEFINITION_QUESTION, answeredBy: { id: world.blake.id, username: "blake" }, requestedBy: { id: world.alex.id, username: "alex" },
    });
    expect(delivered.answeredAt).toBeGreaterThanOrEqual(answeredAfter);
    expect(turnsCarrying(workDriver, INSTRUCTION)).toBe(1);
    const sentByAlex = await world.app.inject({
      method: "GET", url: `/api/projects/${world.projectId}/definition-requests/sent`, headers: { cookie: world.alex.cookie },
    });
    expect(sentByAlex.json().requests).toEqual([expect.objectContaining({ id: draft.id, state: "answered", answer: CHOSEN })]);
  });

  it("o pedido já enviado também se responde pelo card, guardando quem o enviou", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "work");
    const workDriver = await world.startWorkChat();
    const sent = await world.sendRequest();

    const answered = await answerOnCard(world, world.blake.cookie, sent.id, { answer: CHOSEN });
    const delivered = await readDeliveredRequest(world, sent.id);

    expect(answered.statusCode).toBe(200);
    expect(delivered).toMatchObject({ state: "answered", answer: CHOSEN, requestedBy: { id: world.alex.id, username: "alex" } });
    expect(turnsCarrying(workDriver, CHOSEN)).toBe(1);
  });

  it("dois cliques na mesma opção entregam uma vez só, e uma segunda resposta diferente é recusada com 409", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "work");
    const workDriver = await world.startWorkChat();
    const draft = await world.draftRequest();

    const clicks = await Promise.all([
      answerOnCard(world, world.blake.cookie, draft.id, { answer: CHOSEN }), answerOnCard(world, world.blake.cookie, draft.id, { answer: CHOSEN }),
    ]);
    await readDeliveredRequest(world, draft.id);
    const changedMind = await answerOnCard(world, world.blake.cookie, draft.id, { answer: OTHER_OPTION });

    expect(clicks.map((click) => click.statusCode)).toEqual([200, 200]);
    expect(turnsCarrying(workDriver, `blake: ${CHOSEN}`)).toBe(1);
    expect(changedMind.statusCode).toBe(409);
  });

  it.each([
    ["quem trabalha no card e não decide", "alex" as const, 403],
    ["quem só lê o card", "casey" as const, 403],
    ["quem não alcança o card", "drew" as const, 404],
  ])("%s não responde pelo card, e o rascunho fica como estava", async (_case, person, status) => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    const refused = await answerOnCard(world, world[person].cookie, draft.id, { answer: CHOSEN });

    expect(refused.statusCode).toBe(status);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: draft.id, state: "draft" });
    expect((await world.requestsOfCard(world.alex.cookie))[0]).not.toHaveProperty("answer");
  });

  it("o dono da instalação que não decide não responde pelo card: 403", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    const refused = await answerOnCard(world, world.ownerCookie, sent.id, { answer: CHOSEN });

    expect(refused.statusCode).toBe(403);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: sent.id, state: "sent" });
  });

  it("quem decide mas só lê o card responde pela central, não pelo card: 403", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "view");
    const sent = await world.sendRequest();

    expect((await answerOnCard(world, world.blake.cookie, sent.id, { answer: CHOSEN })).statusCode).toBe(403);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: sent.id, state: "sent" });
  });

  it("quem decide sem acesso ao card recebe 404, e sem sessão 401", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    expect((await answerOnCard(world, world.blake.cookie, sent.id, { answer: CHOSEN })).statusCode).toBe(404);
    expect((await answerOnCard(world, undefined, sent.id, { answer: CHOSEN })).statusCode).toBe(401);
  });

  it("o pedido de um card não se responde pelo endereço de outro card, e a resposta fora das opções é recusada com 400", async () => {
    const world = await createDefinitionWorld();
    await shareWorkCard(world, world.blake.id, "work");
    const draft = await world.draftRequest();

    expect((await answerOnCard(world, world.blake.cookie, draft.id, { answer: CHOSEN }, world.centralId)).statusCode).toBe(404);
    expect((await answerOnCard(world, world.blake.cookie, draft.id, { answer: "Neither" })).statusCode).toBe(400);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: draft.id, state: "draft" });
  });
});
