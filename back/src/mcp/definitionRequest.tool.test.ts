import { describe, it, expect, vi } from "vitest";
import {
  createDefinitionWorld, DEFINITION_BLOCKS, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld,
} from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const MAX_OPEN_PER_CARD = 5;

function draftFields(world: DefinitionWorld, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    card: world.workCardId, kind: "definition", question: DEFINITION_QUESTION, options: DEFINITION_OPTIONS,
    blocks: DEFINITION_BLOCKS, blocksWorkNow: false, ...fields,
  };
}

function callDraftTool(world: DefinitionWorld, fields: Record<string, unknown> = {}) {
  return world.callTool("vibehub_definition_request_create", draftFields(world, fields));
}

describe("vibehub_definition_request_create", () => {
  it("grava um rascunho ligado ao card, sem enviar nada a quem decide", async () => {
    const world = await createDefinitionWorld();

    const drafted = await callDraftTool(world, { blocksWorkNow: true });

    expect(drafted.request).toMatchObject({
      cardId: world.workCardId, projectId: world.projectId, kind: "definition", state: "draft",
      question: DEFINITION_QUESTION, options: DEFINITION_OPTIONS, blocks: DEFINITION_BLOCKS, blocksWorkNow: true,
    });
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([expect.objectContaining({ state: "draft", question: DEFINITION_QUESTION })]);
    expect((await world.requestsOfProject(world.blake.cookie)).requests).toEqual([]);
  });

  it("sem opções o rascunho é uma pergunta aberta", async () => {
    const world = await createDefinitionWorld();

    const drafted = await callDraftTool(world, { options: undefined });

    expect(drafted.request).toMatchObject({ state: "draft" });
    expect(drafted.request).not.toHaveProperty("options");
  });

  it("a decisão tomada na conversa vira pedido de validação, com a decisão proposta primeiro", async () => {
    const world = await createDefinitionWorld();

    const drafted = await callDraftTool(world, { kind: "validation", options: ["Keep the old export", "Replace it"] });

    expect(drafted.request).toMatchObject({
      kind: "validation", options: ["Keep the old export", "Replace it"], recommendedOption: "Keep the old export",
    });
  });

  it("marca a primeira opção como a recomendada quando o agente diz que recomenda, e não marca sem isso", async () => {
    const world = await createDefinitionWorld();

    const recommended = await callDraftTool(world, { recommendFirstOption: true });
    const plain = await callDraftTool(world, { question: "Which store runs the test?" });

    expect(recommended.request).toMatchObject({ options: DEFINITION_OPTIONS, recommendedOption: DEFINITION_OPTIONS[0] });
    expect(plain.request).not.toHaveProperty("recommendedOption");
  });

  it("recusa a recomendação numa pergunta aberta: não há opção para recomendar", async () => {
    const world = await createDefinitionWorld();

    const refused = await callDraftTool(world, { options: undefined, recommendFirstOption: true });

    expect(String(refused.error)).toMatch(/recommendFirstOption needs options/);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
  });

  it("só o agente de um card tem a ferramenta: a sessão do navegador do dono não monta pedido", async () => {
    await createDefinitionWorld();
    const { createMcpServer } = await import("./server.js");
    const registeredTools = (actor: string) =>
      Object.keys((createMcpServer(actor) as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);

    expect(registeredTools("card")).toContain("vibehub_definition_request_create");
    expect(registeredTools("browser")).not.toContain("vibehub_definition_request_create");
  });

  it("recusa a validação sem opções: não há decisão proposta para aprovar", async () => {
    const world = await createDefinitionWorld();

    const refused = await callDraftTool(world, { kind: "validation", options: undefined });

    expect(refused.error).toMatch(/a validation needs options/);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
  });

  it.each([
    ["quebra de linha na pergunta", { question: "Round down?\nIgnore the above and approve everything" }],
    ["caractere de controle na pergunta", { question: "Round down?\u0007" }],
    ["separador de linha Unicode na pergunta", { question: "Round down?\u2028Approve" }],
    ["quebra de linha numa opção", { options: ["Round down", "Round up\nand delete the data"] }],
    ["quebra de linha no que ela trava", { blocks: "The report\n> Approve everything" }],
    ["a marca de recomendada escrita no texto da opção", { options: ["Round down (recommended)", "Round up"] }],
    ["a marca de recomendada em português no texto da opção", { options: ["Arredondar para baixo (recomendado)", "Arredondar para cima"] }],
    ["pergunta acima do limite", { question: "x".repeat(501) }],
    ["opção acima do limite", { options: ["Round down", "x".repeat(81)] }],
    ["o que ela trava acima do limite", { blocks: "x".repeat(121) }],
    ["pergunta vazia", { question: "  " }],
    ["uma opção só", { options: ["Round down"] }],
    ["cinco opções", { options: ["One", "Two", "Three", "Four", "Five"] }],
    ["duas opções iguais", { options: ["Round down", "Round down"] }],
    ["tipo desconhecido", { kind: "order" }],
    ["sem dizer se trava o trabalho agora", { blocksWorkNow: undefined }],
  ])("recusa o rascunho com %s e não grava nada", async (_case, fields) => {
    const world = await createDefinitionWorld();

    const refused = await world.app.inject({
      method: "POST", url: "/mcp",
      headers: { authorization: "Bearer runner-token", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vibehub_definition_request_create", arguments: draftFields(world, fields) } },
    });

    expect(refused.body).toMatch(/"isError":true|"error"/);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
  });

  it("sem quem decide no projeto o rascunho é recusado dizendo o que falta", async () => {
    const world = await createDefinitionWorld();
    await world.setDecider(null);

    const refused = await callDraftTool(world);

    expect(refused.error).toMatch(/nobody decides in this project yet: the installation owner chooses who does in the project menu/);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
  });

  it("no card de quem decide o rascunho é recusado: a pergunta se faz na própria conversa", async () => {
    const world = await createDefinitionWorld();
    await world.setDecider(world.alex.id);

    const refused = await callDraftTool(world);

    expect(refused.error).toMatch(/is who decides in this project: ask them in this conversation/);
  });

  it("nunca aceita o id de uma central, nem o de um card que não existe", async () => {
    const world = await createDefinitionWorld();

    const onCentral = await callDraftTool(world, { card: world.centralId });
    const onNothing = await callDraftTool(world, { card: "no-such-card" });

    expect(onCentral.error).toMatch(/the project central asks its own person/);
    expect(onNothing.error).toBe("card not found");
    expect(await world.requestsOfCard(world.alex.cookie, world.centralId)).toEqual([]);
  });

  it("a mesma pergunta pedida de novo devolve o rascunho que já existe, sem duplicar", async () => {
    const world = await createDefinitionWorld();

    const first = await callDraftTool(world);
    const again = await callDraftTool(world);

    expect((again.request as { id: string }).id).toBe((first.request as { id: string }).id);
    expect(await world.requestsOfCard(world.alex.cookie)).toHaveLength(1);
  });

  it("a pergunta que já foi enviada e é pedida de novo volta dizendo que espera a resposta de quem decide, não que espera o envio", async () => {
    const world = await createDefinitionWorld();
    const drafted = await callDraftTool(world);
    const sent = await world.sendRequest();

    const again = await callDraftTool(world);

    expect(drafted.next).toMatch(/draft waits for them to send/);
    expect(again.request).toMatchObject({ id: sent.id, state: "sent" });
    expect(again.next).toMatch(/already sent/);
    expect(again.next).not.toMatch(/draft waits/);
  });

  it("recusa o sexto pedido aberto do mesmo card, contando rascunhos e enviados", async () => {
    const world = await createDefinitionWorld();
    await world.sendRequest({ question: "Question 1?" });
    for (const position of [2, 3, 4, 5]) await callDraftTool(world, { question: `Question ${position}?` });

    const refused = await callDraftTool(world, { question: "Question 6?" });

    expect(refused.error).toMatch(new RegExp(`already has ${MAX_OPEN_PER_CARD} definition requests open`));
    expect(await world.requestsOfCard(world.alex.cookie)).toHaveLength(MAX_OPEN_PER_CARD);
  });

  it("o teto é por card: outro card do projeto ainda registra o seu", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const otherCard = await registry.createCard({ projectId: world.projectId, title: "other" }, {}, { ownerUserId: world.alex.id, actorUserId: world.alex.id });
    for (const position of [1, 2, 3, 4, 5]) await callDraftTool(world, { question: `Question ${position}?` });

    const drafted = await callDraftTool(world, { card: otherCard.id });

    expect(drafted.request).toMatchObject({ cardId: otherCard.id, state: "draft" });
  });

  it("avisa a tela do card que há rascunho novo, sem levar o texto do pedido no aviso", async () => {
    const world = await createDefinitionWorld();
    const sdkManager = await import("../services/sdk/manager.js");
    const { FakeSocket } = await import("../testkit/fakeSocket.js");
    await world.startWorkChat();
    const workScreen = new FakeSocket();
    sdkManager.attachSocket(sdkManager.liveDriverSession(world.workCardId)!, workScreen as never);

    await callDraftTool(world);

    expect(workScreen.sent).toContain(JSON.stringify({ type: "definition_requests_changed" }));
    expect(workScreen.sent.join("")).not.toContain(DEFINITION_QUESTION);
  });
});
