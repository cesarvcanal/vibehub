import { describe, it, expect, vi } from "vitest";
import { createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION } from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CHOSEN = DEFINITION_OPTIONS[0]!;

describe("o pedido de definição feito pela central do projeto", () => {
  it("a central pede definição a quem decide, e o rascunho fica na própria central, não num card de trabalho", async () => {
    const world = await createDefinitionWorld();

    const draft = await world.draftRequest({ card: world.centralId });

    expect(draft).toMatchObject({ cardId: world.centralId, state: "draft", question: DEFINITION_QUESTION });
    expect(await world.requestsOfCard(world.alex.cookie, world.centralId)).toEqual([expect.objectContaining({ id: draft.id, state: "draft" })]);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
  });

  it("a resposta entra na conversa da central e continua na lista dela marcada como respondida, com o texto de quem decide", async () => {
    const world = await createDefinitionWorld();
    const centralDriver = await world.startCentralChat();
    const sent = await world.sendRequest({ card: world.centralId });

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(centralDriver.stdin.written.some((line) => line.includes(`blake: ${CHOSEN}`))).toBe(true);
    expect(await world.requestsOfCard(world.alex.cookie, world.centralId)).toEqual([
      expect.objectContaining({
        id: sent.id, state: "answered", answer: CHOSEN, deliveredAt: expect.any(Number), answeredBy: { id: world.blake.id, username: "blake" },
      }),
    ]);
  });

  it("quem decide vê quem perguntou e que a pergunta veio da central dessa pessoa, sem link para a conversa dela", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest({ card: world.centralId });

    const { requests } = await world.requestsOfProject(world.blake.cookie);

    expect(requests).toEqual([expect.objectContaining({ id: sent.id, fromCentral: true, requestedBy: { id: world.alex.id, username: "alex" } })]);
    expect(requests[0]).not.toHaveProperty("cardId");
    expect(requests[0]).not.toHaveProperty("cardTitle");
  });

  it("nos pedidos que a pessoa enviou, a resposta ao pedido da central aparece marcada como vinda dela", async () => {
    const world = await createDefinitionWorld();
    await world.startCentralChat();
    const sent = await world.sendRequest({ card: world.centralId });
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    const listed = await world.app.inject({
      method: "GET", url: `/api/projects/${world.projectId}/definition-requests/sent`, headers: { cookie: world.alex.cookie },
    });

    expect(listed.json().requests).toEqual([expect.objectContaining({ id: sent.id, state: "answered", answer: CHOSEN, fromCentral: true })]);
  });

  it("quem decide não pede a si mesmo nem pela própria central", async () => {
    const world = await createDefinitionWorld();
    await world.setDecider(world.alex.id);

    await expect(world.draftRequest({ card: world.centralId })).rejects.toThrow(/is who decides in this project/);
  });
});
