import { describe, it, expect, vi } from "vitest";
import {
  createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld, type StoredRequest,
} from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CHOSEN = DEFINITION_OPTIONS[0]!;

function turnsCarrying(driver: { stdin: { written: string[] } }, text: string): number {
  return driver.stdin.written.filter((line) => line.includes(text)).length;
}

async function openPendenciesOnBadge(world: DefinitionWorld, cookie: string): Promise<number> {
  const summary = await world.app.inject({ method: "GET", url: `/api/projects/${world.projectId}/central/summary`, headers: { cookie } });
  return summary.json().openPendencies as number;
}

async function storedRequest(world: DefinitionWorld, requestId: string): Promise<StoredRequest> {
  return (await world.requestsOfProject(world.ownerCookie)).requests.find((request) => request.id === requestId)!;
}

function deliverAnswer(world: DefinitionWorld, cookie: string, requestId: string) {
  return world.app.inject({
    method: "POST", url: `/api/cards/${world.workCardId}/definition-requests/${requestId}/deliver`, headers: { cookie },
  });
}

async function pauseWorkCard(world: DefinitionWorld): Promise<void> {
  const registry = await import("../services/board/registry.js");
  await registry.applyOpenTerminal(world.workCardId);
  await registry.pauseCard(world.workCardId, { effective: true });
}

describe("o pedido de definição no painel de quem decide", () => {
  it("quem decide lê a pergunta sempre, e só lê de qual conversa e de quem ela veio quando a conversa é compartilhada com ele", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    const unreachable = await world.requestsOfProject(world.blake.cookie);
    await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId: world.blake.id, level: "view" },
    });
    const reachable = await world.requestsOfProject(world.blake.cookie);

    expect(unreachable.canAnswer).toBe(true);
    expect(unreachable.requests).toEqual([
      expect.objectContaining({
        id: sent.id, question: DEFINITION_QUESTION, options: DEFINITION_OPTIONS, state: "sent", blocksWorkNow: false, cardReachable: false,
      }),
    ]);
    expect(unreachable.requests[0]).not.toHaveProperty("cardTitle");
    expect(unreachable.requests[0]).not.toHaveProperty("requestedBy");
    expect(unreachable.requests[0]).not.toHaveProperty("sentByUserId");
    expect(unreachable.requests[0]).not.toHaveProperty("cardId");
    expect(reachable.requests[0]).toMatchObject({
      cardReachable: true, cardId: world.workCardId, cardTitle: "work", requestedBy: { id: world.alex.id, username: "alex" },
    });
  });

  it("o pedido conta no selo da central de quem decide, mesmo sem ele nunca ter aberto a central do projeto", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const sent = await world.sendRequest();
    await world.draftRequest({ question: "Still a draft?" });

    expect((await registry.cardRegistry.listCentralsOf(world.blake.id))).toEqual([]);
    expect(await openPendenciesOnBadge(world, world.blake.cookie)).toBe(1);
    expect(await openPendenciesOnBadge(world, world.alex.cookie)).toBe(0);
    expect(await openPendenciesOnBadge(world, world.ownerCookie)).toBe(0);
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);
    expect(await openPendenciesOnBadge(world, world.blake.cookie)).toBe(0);
  });

  it("o selo soma os pedidos de definição às pendências da própria central", async () => {
    const world = await createDefinitionWorld();
    await world.setDecider(world.alex.id);
    await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId: world.blake.id, level: "work" },
    });
    await world.callTool("vibehub_central_pendency_create", { card: world.centralId, question: "Own pendency?", blocks: "A task" });
    const registry = await import("../services/board/registry.js");
    const cardOfBlake = await registry.createCard({ projectId: world.projectId, title: "blake" }, {}, { ownerUserId: world.blake.id, actorUserId: world.blake.id });
    const draft = await world.draftRequest({ card: cardOfBlake.id });
    await world.app.inject({ method: "POST", url: `/api/cards/${cardOfBlake.id}/definition-requests/${draft.id}/send`, headers: { cookie: world.blake.cookie } });

    expect(await openPendenciesOnBadge(world, world.alex.cookie)).toBe(2);
  });

  it("quem perdeu o acesso de trabalho ao projeto deixa de decidir também no selo, mesmo alcançando o projeto por um card", async () => {
    const world = await createDefinitionWorld();
    await world.sendRequest();
    await world.app.inject({ method: "DELETE", url: `/api/projects/${world.projectId}/shares/${world.blake.id}`, headers: { cookie: world.ownerCookie } });
    await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId: world.blake.id, level: "view" },
    });

    expect((await world.requestsOfProject(world.blake.cookie)).requests).toEqual([]);
    expect(await openPendenciesOnBadge(world, world.blake.cookie)).toBe(0);
  });

  it("o dono da instalação lê os pedidos sem poder responder: 403, e o pedido continua aberto", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const driver = await world.startWorkChat();

    const read = await world.requestsOfProject(world.ownerCookie);
    const refused = await world.answerRequest(world.ownerCookie, sent.id, CHOSEN);

    expect(read).toMatchObject({ canAnswer: false, requests: [{ id: sent.id }] });
    expect(refused.statusCode).toBe(403);
    expect((await storedRequest(world, sent.id)).state).toBe("sent");
    expect(turnsCarrying(driver, CHOSEN)).toBe(0);
  });

  it.each([
    ["quem pediu", "alex" as const],
    ["quem só lê o card", "casey" as const],
  ])("%s não lê os pedidos do projeto nem responde: lista vazia e 404", async (_case, person) => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    const read = await world.requestsOfProject(world[person].cookie);
    const refused = await world.answerRequest(world[person].cookie, sent.id, CHOSEN);

    expect(read).toEqual({ canAnswer: false, requests: [] });
    expect(refused.statusCode).toBe(404);
    expect((await storedRequest(world, sent.id)).state).toBe("sent");
  });

  it("quem não alcança o projeto recebe 404 ao ler e ao responder, e sem sessão 401", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const projectUrl = `/api/projects/${world.projectId}/definition-requests`;

    expect((await world.app.inject({ method: "GET", url: projectUrl, headers: { cookie: world.drew.cookie } })).statusCode).toBe(404);
    expect((await world.answerRequest(world.drew.cookie, sent.id, CHOSEN)).statusCode).toBe(404);
    expect((await world.app.inject({ method: "GET", url: projectUrl })).statusCode).toBe(401);
    expect((await world.answerRequest(undefined, sent.id, CHOSEN)).statusCode).toBe(401);
  });

  it("quem deixou de decidir não lê nem responde mais, e quem passou a decidir herda o pedido aberto", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    await world.setDecider(world.ownerId);

    expect(await world.requestsOfProject(world.blake.cookie)).toEqual({ canAnswer: false, requests: [] });
    expect((await world.answerRequest(world.blake.cookie, sent.id, CHOSEN)).statusCode).toBe(404);
    expect((await world.answerRequest(world.ownerCookie, sent.id, CHOSEN)).statusCode).toBe(200);
  });

  it("o rascunho ainda não enviado não se responde: para quem decide ele não existe", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    expect((await world.answerRequest(world.blake.cookie, draft.id, CHOSEN)).statusCode).toBe(404);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ state: "draft" });
  });
});

describe("a resposta de quem decide", () => {
  it("fica gravada com quem respondeu e quando, e chega à conversa do card que pediu dizendo quem respondeu", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();
    const answeredAfter = Date.now();

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().request).toMatchObject({ id: sent.id, state: "answered", answer: CHOSEN, answeredByUserId: world.blake.id });
    expect(answered.json().request.answeredAt).toBeGreaterThanOrEqual(answeredAfter);
    expect((await storedRequest(world, sent.id)).deliveredAt).toBeGreaterThanOrEqual(answeredAfter);
    expect(await storedRequest(world, sent.id)).toMatchObject({
      question: DEFINITION_QUESTION, answer: CHOSEN, answeredBy: { id: world.blake.id, username: "blake" }, requestedBy: { id: world.alex.id, username: "alex" },
    });
    const delivered = workDriver.stdin.written.filter((line) => line.includes(CHOSEN));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(JSON.stringify(`> ${DEFINITION_QUESTION}\nblake: ${CHOSEN}`).slice(1, -1));
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([expect.objectContaining({ id: sent.id, deliveredAt: expect.any(Number) })]);
  });

  it("não entra na conversa da central de quem decide", async () => {
    const world = await createDefinitionWorld();
    const sdkManager = await import("../services/sdk/manager.js");
    const registry = await import("../services/board/registry.js");
    const { fakeDriverChild } = await import("../testkit/fakeDriverChild.js");
    const sent = await world.sendRequest();
    const centralOfBlakeId = await world.ensureCentralOf(world.blake.cookie);
    const centralDriver = fakeDriverChild();
    await registry.applyOpenTerminal(centralOfBlakeId);
    sdkManager.setDriverSpawnerForTesting(() => centralDriver as never);
    sdkManager.ensureDriverSession({ cardId: centralOfBlakeId, label: "central", command: { file: "driver", args: [] } });
    const workDriver = await world.startWorkChat();

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(turnsCarrying(workDriver, CHOSEN)).toBe(1);
    expect(turnsCarrying(centralDriver, CHOSEN)).toBe(0);
    expect(turnsCarrying(centralDriver, DEFINITION_QUESTION)).toBe(0);
  });

  it("a resposta de quem decide não troca a pessoa em nome de quem o card faz commit e push", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const sent = await world.sendRequest();
    await world.startWorkChat();
    const actorBefore = (await registry.getCard(world.workCardId))!.actorUserId;

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(actorBefore).toBe(world.alex.id);
    expect((await registry.getCard(world.workCardId))!.actorUserId).toBe(world.alex.id);
  });

  it("dois cliques ao mesmo tempo na mesma opção entregam a resposta uma vez só", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();

    const answers = await Promise.all([
      world.answerRequest(world.blake.cookie, sent.id, CHOSEN), world.answerRequest(world.blake.cookie, sent.id, CHOSEN),
    ]);

    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(turnsCarrying(workDriver, CHOSEN)).toBe(1);
  });

  it("duas respostas diferentes ao mesmo tempo: a primeira vale e a segunda é recusada com 409", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();

    const [first, second] = await Promise.all([
      world.answerRequest(world.blake.cookie, sent.id, DEFINITION_OPTIONS[0]), world.answerRequest(world.blake.cookie, sent.id, DEFINITION_OPTIONS[1]),
    ]);

    expect([first.statusCode, second.statusCode]).toEqual([200, 409]);
    expect((await storedRequest(world, sent.id)).answer).toBe(DEFINITION_OPTIONS[0]);
    expect(turnsCarrying(workDriver, DEFINITION_OPTIONS[1]!)).toBe(0);
    expect(workDriver.stdin.written.filter((line) => line.includes("blake: "))).toHaveLength(1);
  });

  it("responder de novo depois de entregue devolve a mesma resposta e não entrega outra vez", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    const again = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);
    const redelivered = await deliverAnswer(world, world.alex.cookie, sent.id);

    expect(again.statusCode).toBe(200);
    expect(redelivered.statusCode).toBe(200);
    expect(turnsCarrying(workDriver, CHOSEN)).toBe(1);
  });

  it.each([
    ["fora das opções", "Round sideways"],
    ["vazia", "   "],
    ["que não é texto", 7],
  ])("recusa a resposta %s com 400 e o pedido continua aberto", async (_case, answer) => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    const refused = await world.answerRequest(world.blake.cookie, sent.id, answer);

    expect(refused.statusCode).toBe(400);
    expect((await storedRequest(world, sent.id)).state).toBe("sent");
  });

  it.each([
    ["acima do limite", "x".repeat(2001)],
    ["com caractere de controle", "Round down\u0007"],
  ])("recusa a resposta escrita %s com 400", async (_case, answer) => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest({ options: undefined });

    expect((await world.answerRequest(world.blake.cookie, sent.id, answer)).statusCode).toBe(400);
  });

  it("a pergunta aberta aceita a resposta escrita em mais de uma linha", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest({ options: undefined });
    const workDriver = await world.startWorkChat();

    const answered = await world.answerRequest(world.blake.cookie, sent.id, "Round down.\nKeep two decimal places.");

    expect(answered.json().request).toMatchObject({ state: "answered", answer: "Round down.\nKeep two decimal places." });
    expect(turnsCarrying(workDriver, "Keep two decimal places.")).toBe(1);
  });

  it("com o card que pediu apagado, a resposta fica só no registro, sem erro para quem decide", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const sent = await world.sendRequest();
    await registry.removeCard(world.workCardId);

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().request).toMatchObject({ state: "answered", answer: CHOSEN });
    expect(await storedRequest(world, sent.id)).toMatchObject({ answer: CHOSEN, cardReachable: false, cardGoneAt: expect.any(Number) });
    expect(await storedRequest(world, sent.id)).not.toHaveProperty("deliveredAt");
    expect(await storedRequest(world, sent.id)).not.toHaveProperty("cardTitle");
  });

  it("com o card pausado a resposta fica gravada e espera: quem trabalha nele a vê e a leva à conversa depois, uma vez só", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    await pauseWorkCard(world);

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);
    const waitingOnCard = await world.requestsOfCard(world.alex.cookie);
    const stillPaused = await deliverAnswer(world, world.alex.cookie, sent.id);
    const workDriver = await world.startWorkChat();
    const deliveries = await Promise.all([deliverAnswer(world, world.alex.cookie, sent.id), deliverAnswer(world, world.alex.cookie, sent.id)]);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().request).toMatchObject({ state: "answered", answer: CHOSEN });
    expect(answered.json().request).not.toHaveProperty("deliveredAt");
    expect(waitingOnCard).toEqual([
      expect.objectContaining({ id: sent.id, state: "answered", answer: CHOSEN, answeredBy: { id: world.blake.id, username: "blake" }, deliveryError: expect.stringMatching(/paused/) }),
    ]);
    expect(stillPaused.statusCode).toBe(502);
    expect(stillPaused.json().error).toMatch(/paused/);
    expect(deliveries.map((delivery) => delivery.statusCode)).toEqual([200, 200]);
    expect(turnsCarrying(workDriver, CHOSEN)).toBe(1);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([expect.objectContaining({ id: sent.id, deliveredAt: expect.any(Number) })]);
    expect(await storedRequest(world, sent.id)).not.toHaveProperty("deliveryFailed");
  });

  it("levar a resposta à conversa exige acesso de trabalho ao card", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();
    await pauseWorkCard(world);
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect((await deliverAnswer(world, world.casey.cookie, sent.id)).statusCode).toBe(403);
    expect((await deliverAnswer(world, world.blake.cookie, sent.id)).statusCode).toBe(404);
  });

  it("avisa a tela do card e o painel de quem decide, sem levar pergunta nem resposta no aviso", async () => {
    const world = await createDefinitionWorld();
    const sdkManager = await import("../services/sdk/manager.js");
    const registry = await import("../services/board/registry.js");
    const { FakeSocket } = await import("../testkit/fakeSocket.js");
    const centralOfBlakeId = await world.ensureCentralOf(world.blake.cookie);
    await registry.applyOpenTerminal(centralOfBlakeId);
    const centralScreen = new FakeSocket();
    const centralOfAlexScreen = new FakeSocket();
    const workScreen = new FakeSocket();
    await world.startCentralChat();
    sdkManager.attachSocket(sdkManager.liveDriverSession(world.centralId)!, centralOfAlexScreen as never);
    await world.startWorkChat(centralOfBlakeId);
    sdkManager.attachSocket(sdkManager.liveDriverSession(centralOfBlakeId)!, centralScreen as never);
    await world.startWorkChat();
    sdkManager.attachSocket(sdkManager.liveDriverSession(world.workCardId)!, workScreen as never);
    const noticesOn = (screen: InstanceType<typeof FakeSocket>, type: string) => screen.sent.filter((frame) => frame === JSON.stringify({ type })).length;

    const sent = await world.sendRequest();
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    await vi.waitFor(() => expect(noticesOn(centralOfAlexScreen, "central_panel_changed")).toBe(2));
    expect(noticesOn(centralScreen, "central_panel_changed")).toBe(3);
    expect(noticesOn(workScreen, "definition_requests_changed")).toBe(4);
    expect(centralScreen.sent.join("")).not.toContain(DEFINITION_QUESTION);
    expect(centralOfAlexScreen.sent.join("")).not.toContain(DEFINITION_QUESTION);
  });
});
