import { describe, it, expect, vi } from "vitest";
import { createDefinitionWorld, DEFINITION_QUESTION, type DefinitionWorld } from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

function listRequests(world: DefinitionWorld, cookie: string | undefined, cardId: string = world.workCardId) {
  return world.app.inject({ method: "GET", url: `/api/cards/${cardId}/definition-requests`, headers: cookie ? { cookie } : {} });
}

function sendDraft(world: DefinitionWorld, cookie: string | undefined, requestId: string, cardId: string = world.workCardId) {
  return world.app.inject({
    method: "POST", url: `/api/cards/${cardId}/definition-requests/${requestId}/send`, headers: cookie ? { cookie } : {},
  });
}

function discardDraft(world: DefinitionWorld, cookie: string | undefined, requestId: string, cardId: string = world.workCardId) {
  return world.app.inject({
    method: "DELETE", url: `/api/cards/${cardId}/definition-requests/${requestId}`, headers: cookie ? { cookie } : {},
  });
}

async function cardIdsWithDraftFor(world: DefinitionWorld, cookie: string): Promise<string[]> {
  const listings = await Promise.all(
    ["/api/cards", `/api/projects/${world.projectId}/cards`].map((url) => world.app.inject({ method: "GET", url, headers: { cookie } })),
  );
  const markedIdsPerListing = listings.map((listing) =>
    (listing.json().cards as Array<{ id: string; hasDefinitionDraft?: true }>).filter((card) => card.hasDefinitionDraft === true).map((card) => card.id),
  );
  expect(markedIdsPerListing[0]).toEqual(markedIdsPerListing[1]);
  return markedIdsPerListing[0]!;
}

describe("o rascunho do pedido na conversa do card", () => {
  it("quem trabalha no card envia o rascunho, e só então ele chega a quem decide, guardando quem pediu", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();
    const sentAfter = Date.now();

    const sent = await sendDraft(world, world.alex.cookie, draft.id);

    expect(sent.statusCode).toBe(200);
    expect(sent.json().request).toMatchObject({ id: draft.id, state: "sent", sentByUserId: world.alex.id });
    expect(sent.json().request.sentAt).toBeGreaterThanOrEqual(sentAfter);
    expect((await world.requestsOfProject(world.blake.cookie)).requests).toEqual([expect.objectContaining({ id: draft.id, state: "sent" })]);
    expect((await world.requestsOfProject(world.ownerCookie)).requests).toEqual([
      expect.objectContaining({ id: draft.id, state: "sent", requestedBy: { id: world.alex.id, username: "alex" }, cardTitle: "work" }),
    ]);
  });

  it("enviar o mesmo rascunho duas vezes deixa um pedido só, de quem enviou primeiro", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    const [first, second] = await Promise.all([sendDraft(world, world.alex.cookie, draft.id), sendDraft(world, world.alex.cookie, draft.id)]);
    const byOwner = await sendDraft(world, world.ownerCookie, draft.id);

    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(byOwner.statusCode).toBe(409);
    expect((await world.requestsOfProject(world.ownerCookie)).requests).toEqual([expect.objectContaining({ id: draft.id, sentByUserId: world.alex.id })]);
  });

  it("descartar apaga o rascunho, e ele nunca chega a quem decide", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    const discarded = await discardDraft(world, world.alex.cookie, draft.id);

    expect(discarded.statusCode).toBe(200);
    expect(await world.requestsOfCard(world.alex.cookie)).toEqual([]);
    expect((await world.requestsOfProject(world.blake.cookie)).requests).toEqual([]);
    expect((await sendDraft(world, world.alex.cookie, draft.id)).statusCode).toBe(404);
  });

  it("o pedido já enviado não se descarta nem se envia de novo por outra pessoa: 409", async () => {
    const world = await createDefinitionWorld();
    const sent = await world.sendRequest();

    expect((await discardDraft(world, world.alex.cookie, sent.id)).statusCode).toBe(409);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: sent.id, state: "sent" });
  });

  it("sem quem decide o envio é recusado dizendo o que falta, e o rascunho fica", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();
    await world.setDecider(null);

    const refused = await sendDraft(world, world.alex.cookie, draft.id);

    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/nobody decides in this project yet/);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ state: "draft" });
  });

  it("quem decide não envia pedido a si mesmo", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();
    await world.setDecider(world.alex.id);

    const refused = await sendDraft(world, world.alex.cookie, draft.id);

    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/you are who decides in this project/);
  });

  it("quem só lê o card recebe a lista vazia e não envia nem descarta: 403, e o rascunho fica como estava", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    expect((await listRequests(world, world.casey.cookie)).json()).toEqual({ canAnswer: false, requests: [] });
    expect((await sendDraft(world, world.casey.cookie, draft.id)).statusCode).toBe(403);
    expect((await discardDraft(world, world.casey.cookie, draft.id)).statusCode).toBe(403);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: draft.id, state: "draft" });
  });

  it.each([
    ["outro membro do projeto, sem acesso ao card", "blake" as const],
    ["quem não tem acesso a nada", "drew" as const],
  ])("%s recebe 404 em tudo, como se o card não existisse", async (_case, person) => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    expect((await listRequests(world, world[person].cookie)).statusCode).toBe(404);
    expect((await sendDraft(world, world[person].cookie, draft.id)).statusCode).toBe(404);
    expect((await discardDraft(world, world[person].cookie, draft.id)).statusCode).toBe(404);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ id: draft.id, state: "draft" });
  });

  it("sem sessão responde 401", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();

    expect((await listRequests(world, undefined)).statusCode).toBe(401);
    expect((await sendDraft(world, undefined, draft.id)).statusCode).toBe(401);
    expect((await discardDraft(world, undefined, draft.id)).statusCode).toBe(401);
  });

  it("o rascunho de um card não se envia nem se descarta pelo endereço de outro card", async () => {
    const world = await createDefinitionWorld();
    const registry = await import("../services/board/registry.js");
    const otherCard = await registry.createCard({ projectId: world.projectId, title: "other" }, {}, { ownerUserId: world.alex.id, actorUserId: world.alex.id });
    const draft = await world.draftRequest();

    expect((await sendDraft(world, world.alex.cookie, draft.id, otherCard.id)).statusCode).toBe(404);
    expect((await discardDraft(world, world.alex.cookie, draft.id, otherCard.id)).statusCode).toBe(404);
    expect((await world.requestsOfCard(world.alex.cookie))[0]).toMatchObject({ state: "draft" });
  });

  it("a marca de rascunho pendente vem na lista de conversas, só para quem trabalha no card, e some ao enviar", async () => {
    const world = await createDefinitionWorld();
    const draft = await world.draftRequest();
    await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId: world.blake.id, level: "view" },
    });

    expect(await cardIdsWithDraftFor(world, world.alex.cookie)).toEqual([world.workCardId]);
    expect(await cardIdsWithDraftFor(world, world.ownerCookie)).toEqual([world.workCardId]);
    expect(await cardIdsWithDraftFor(world, world.casey.cookie)).toEqual([]);
    expect(await cardIdsWithDraftFor(world, world.blake.cookie)).toEqual([]);
    await sendDraft(world, world.alex.cookie, draft.id);
    expect(await cardIdsWithDraftFor(world, world.alex.cookie)).toEqual([]);
  });

  it("apagar o card leva os rascunhos dele e deixa o pedido já enviado para quem decide", async () => {
    const world = await createDefinitionWorld();
    const { definitionRequestService } = await import("../services/central/definitionRequest.service.js");
    const sent = await world.sendRequest();
    await world.draftRequest({ question: "A second question?" });

    const deleted = await definitionRequestService.deleteRequestsOfPurgedCard({ id: world.workCardId, projectId: world.projectId });

    expect(deleted).toBe(1);
    expect((await world.requestsOfProject(world.blake.cookie)).requests.map((request) => request.id)).toEqual([sent.id]);
    expect(await cardIdsWithDraftFor(world, world.alex.cookie)).toEqual([]);
  });

  it("apagar o projeto leva todos os pedidos dele", async () => {
    const world = await createDefinitionWorld();
    const { definitionRequestService } = await import("../services/central/definitionRequest.service.js");
    const registry = await import("../services/board/registry.js");
    await world.sendRequest();
    await world.draftRequest({ question: "A second question?" });
    await registry.removeProject(world.projectId);

    const deleted = await definitionRequestService.deleteRequestsOfPurgedCard({ id: world.workCardId, projectId: world.projectId });

    expect(deleted).toBe(2);
  });

  it("a pergunta do rascunho não aparece em nenhuma lista de quem não trabalha no card", async () => {
    const world = await createDefinitionWorld();
    await world.draftRequest();

    const seenByDecider = await world.app.inject({ method: "GET", url: `/api/projects/${world.projectId}/definition-requests`, headers: { cookie: world.blake.cookie } });
    const seenByViewer = await listRequests(world, world.casey.cookie);

    expect(seenByDecider.body).not.toContain(DEFINITION_QUESTION);
    expect(seenByViewer.body).not.toContain(DEFINITION_QUESTION);
  });
});
