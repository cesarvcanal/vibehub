import { describe, expect, it } from "vitest";
import type { DefinitionRequest } from "@/api/types";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";

function request(id: string, fields: Partial<DefinitionRequest> = {}): DefinitionRequest {
  return {
    id, projectId: "p1", cardId: "work-1", kind: "definition", question: `Question ${id}?`, blocks: "The report",
    blocksWorkNow: false, state: "sent", createdAt: 1, sentAt: 1, ...fields,
  };
}

describe("definitionRequestRule", () => {
  it("põe primeiro o pedido que trava o trabalho agora, e depois o enviado há mais tempo", () => {
    const awaiting = definitionRequestRule.listAwaitingAnswer([
      request("newer", { sentAt: 30 }),
      request("blocking-newer", { sentAt: 40, blocksWorkNow: true }),
      request("older", { sentAt: 10 }),
      request("blocking-older", { sentAt: 20, blocksWorkNow: true }),
      request("answered", { state: "answered", answeredAt: 50 }),
    ]);

    expect(awaiting.map((awaitingRequest) => awaitingRequest.id)).toEqual(["blocking-older", "blocking-newer", "older", "newer"]);
  });

  it("lista os respondidos do mais recente ao mais antigo", () => {
    const answered = definitionRequestRule.listAnswered([
      request("first", { state: "answered", answeredAt: 10 }),
      request("open"),
      request("last", { state: "answered", answeredAt: 30 }),
    ]);

    expect(answered.map((answeredRequest) => answeredRequest.id)).toEqual(["last", "first"]);
  });

  it("separa, na conversa do card, o rascunho, o pedido que espera resposta, a resposta que ainda não entrou na conversa e as já entregues", () => {
    const groups = definitionRequestRule.groupRequestsOfCard([
      request("waiting"),
      request("draft", { state: "draft" }),
      request("answered", { state: "answered", answer: "Round down" }),
      request("delivered-first", { state: "answered", answer: "Round up", answeredAt: 10, deliveredAt: 11 }),
      request("delivered-last", { state: "answered", answer: "Round up", answeredAt: 20, deliveredAt: 21 }),
    ]);

    expect(groups.drafts.map((draft) => draft.id)).toEqual(["draft"]);
    expect(groups.awaitingAnswer.map((sent) => sent.id)).toEqual(["waiting"]);
    expect(groups.awaitingDelivery.map((answered) => answered.id)).toEqual(["answered"]);
    expect(groups.delivered.map((delivered) => delivered.id)).toEqual(["delivered-last", "delivered-first"]);
  });

  it("deixa à vista só as respostas mais recentes e separa as mais antigas", () => {
    const answered = ["a", "b", "c", "d"].map((id) => request(id, { state: "answered" }));

    expect(definitionRequestRule.splitRecentAnswers(answered)).toEqual({ recent: answered.slice(0, 3), older: answered.slice(3) });
    expect(definitionRequestRule.splitRecentAnswers(answered.slice(0, 2))).toEqual({ recent: answered.slice(0, 2), older: [] });
  });

  it.each([
    ["entregue à conversa", { deliveredAt: 5 }, "delivered"],
    ["a conversa foi apagada", { cardGoneAt: 5 }, "cardGone"],
    ["ainda esperando entrar na conversa", {}, "waiting"],
    ["a entrega falhou e espera alguém da conversa", { deliveryFailed: true as const }, "failed"],
  ])("diz onde está a resposta: %s", (_case, fields, delivery) => {
    expect(definitionRequestRule.readDelivery(fields)).toBe(delivery);
  });
});
