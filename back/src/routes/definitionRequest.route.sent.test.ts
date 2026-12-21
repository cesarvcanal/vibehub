import { describe, it, expect, vi } from "vitest";
import {
  createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld, type StoredRequest,
} from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CHOSEN = DEFINITION_OPTIONS[0]!;
const INSTRUCTION = "Keep two decimal places.";

function readSentRequests(world: DefinitionWorld, cookie: string | undefined, projectId: string = world.projectId) {
  return world.app.inject({
    method: "GET", url: `/api/projects/${projectId}/definition-requests/sent`, headers: cookie ? { cookie } : {},
  });
}

async function sentRequestsOf(world: DefinitionWorld, cookie: string): Promise<StoredRequest[]> {
  return (await readSentRequests(world, cookie)).json().requests as StoredRequest[];
}

describe("os pedidos que a pessoa enviou, na central dela", () => {
  it("quem enviou lê o pedido como enviado e, depois da resposta, a opção, a instrução, quem respondeu e quando", async () => {
    const world = await createDefinitionWorld();
    await world.startWorkChat();
    const sent = await world.sendRequest();
    const awaiting = await sentRequestsOf(world, world.alex.cookie);
    const answeredAfter = Date.now();

    await world.answerRequest(world.blake.cookie, sent.id, { answer: CHOSEN, instruction: INSTRUCTION });
    const answered = await sentRequestsOf(world, world.alex.cookie);

    expect(awaiting).toEqual([
      expect.objectContaining({ id: sent.id, state: "sent", question: DEFINITION_QUESTION, cardId: world.workCardId, cardTitle: "work", cardReachable: true }),
    ]);
    expect(awaiting[0]).not.toHaveProperty("answer");
    expect(answered).toEqual([
      expect.objectContaining({
        id: sent.id, state: "answered", question: DEFINITION_QUESTION, answer: CHOSEN, instruction: INSTRUCTION,
        answeredBy: { id: world.blake.id, username: "blake" }, deliveredAt: expect.any(Number),
      }),
    ]);
    expect(answered[0]!.answeredAt).toBeGreaterThanOrEqual(answeredAfter);
  });

  it("só quem enviou lê o pedido nessa lista: quem decide, o dono da instalação e outro colega do projeto recebem a lista vazia", async () => {
    const world = await createDefinitionWorld();
    await world.sendRequest();

    expect(await sentRequestsOf(world, world.alex.cookie)).toHaveLength(1);
    expect(await sentRequestsOf(world, world.blake.cookie)).toEqual([]);
    expect(await sentRequestsOf(world, world.ownerCookie)).toEqual([]);
    expect(await sentRequestsOf(world, world.casey.cookie)).toEqual([]);
  });

  it("quem não alcança o projeto recebe 404, sem sessão 401, e um projeto que não existe 404", async () => {
    const world = await createDefinitionWorld();
    await world.sendRequest();

    expect((await readSentRequests(world, world.drew.cookie)).statusCode).toBe(404);
    expect((await readSentRequests(world, undefined)).statusCode).toBe(401);
    expect((await readSentRequests(world, world.alex.cookie, "missing-project")).statusCode).toBe(404);
  });

  it("o rascunho ainda não enviado não entra na lista, e o pedido de outro projeto também não", async () => {
    const world = await createDefinitionWorld();
    const otherProjectId = await world.createProject("blog");
    await world.shareProject(otherProjectId, world.alex.id, "work");
    await world.draftRequest();

    const draftOnly = await sentRequestsOf(world, world.alex.cookie);
    await world.sendRequest({ question: "Which currency?" });
    const inOtherProject = (await readSentRequests(world, world.alex.cookie, otherProjectId)).json().requests as StoredRequest[];

    expect(draftOnly).toEqual([]);
    expect(inOtherProject).toEqual([]);
    expect((await sentRequestsOf(world, world.alex.cookie)).map((request) => request.question)).toEqual(["Which currency?"]);
  });

  it("com o card que pediu apagado, quem enviou ainda lê a resposta, sem o endereço do card", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const sent = await world.sendRequest();
    await registry.removeCard(world.workCardId);

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);
    const [answered] = await sentRequestsOf(world, world.alex.cookie);

    expect(answered).toMatchObject({ id: sent.id, state: "answered", answer: CHOSEN, cardReachable: false, cardGoneAt: expect.any(Number) });
    expect(answered).not.toHaveProperty("cardId");
    expect(answered).not.toHaveProperty("cardTitle");
  });

  it("quem enviou não lê o motivo cru da entrega que falhou, só que ela falhou", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const sent = await world.sendRequest();
    await registry.applyOpenTerminal(world.workCardId);
    await registry.pauseCard(world.workCardId, { effective: true });

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);
    const [answered] = await sentRequestsOf(world, world.alex.cookie);

    expect(answered).toMatchObject({ id: sent.id, deliveryFailed: true });
    expect(answered).not.toHaveProperty("deliveryError");
  });
});

describe("a resposta já entregue, no card que pediu", () => {
  it("continua na lista do card depois de entrar na conversa, com a opção, quem respondeu e quando", async () => {
    const world = await createDefinitionWorld();
    await world.startWorkChat();
    const sent = await world.sendRequest();

    await world.answerRequest(world.blake.cookie, sent.id, { answer: CHOSEN, instruction: INSTRUCTION });

    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([
      expect.objectContaining({
        id: sent.id, state: "answered", answer: CHOSEN, instruction: INSTRUCTION, answeredBy: { id: world.blake.id, username: "blake" },
        answeredAt: expect.any(Number), deliveredAt: expect.any(Number),
      }),
    ]);
  });
});

describe("o aviso a quem enviou", () => {
  it("o painel da central de quem enviou é avisado quando a resposta chega, sem levar pergunta nem resposta no aviso", async () => {
    const world = await createDefinitionWorld();
    const sdkManager = await import("../services/sdk/manager.js");
    const { FakeSocket } = await import("../testkit/fakeSocket.js");
    const centralOfSenderScreen = new FakeSocket();
    await world.startCentralChat();
    sdkManager.attachSocket(sdkManager.liveDriverSession(world.centralId)!, centralOfSenderScreen as never);
    await world.startWorkChat();
    const sent = await world.sendRequest();
    const noticesBeforeAnswer = centralOfSenderScreen.sent.length;

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    await vi.waitFor(() =>
      expect(centralOfSenderScreen.sent.slice(noticesBeforeAnswer)).toContain(JSON.stringify({ type: "central_panel_changed" })),
    );
    expect(centralOfSenderScreen.sent.join("")).not.toContain(DEFINITION_QUESTION);
    expect(centralOfSenderScreen.sent.join("")).not.toContain(CHOSEN);
  });
});
