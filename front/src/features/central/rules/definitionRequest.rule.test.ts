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

  it("separa, na conversa do card, o rascunho, o pedido que espera resposta e a resposta que ainda não entrou na conversa", () => {
    const groups = definitionRequestRule.groupRequestsOfCard([
      request("waiting"),
      request("draft", { state: "draft" }),
      request("answered", { state: "answered", answer: "Round down" }),
    ]);

    expect(groups.drafts.map((draft) => draft.id)).toEqual(["draft"]);
    expect(groups.awaitingAnswer.map((sent) => sent.id)).toEqual(["waiting"]);
    expect(groups.awaitingDelivery.map((answered) => answered.id)).toEqual(["answered"]);
  });

  it("na central, a resposta que já entrou na conversa fica entre as respondidas, a mais nova primeiro, e não espera entrega", () => {
    const groups = definitionRequestRule.groupRequestsOfCard([
      request("older", { state: "answered", answer: "Round down", answeredAt: 10, deliveredAt: 11 }),
      request("undelivered", { state: "answered", answer: "Round up", answeredAt: 30 }),
      request("newer", { state: "answered", answer: "Round up", answeredAt: 20, cardGoneAt: 21 }),
    ]);

    expect(groups.answered.map((answered) => answered.id)).toEqual(["newer", "older"]);
    expect(groups.awaitingDelivery.map((answered) => answered.id)).toEqual(["undelivered"]);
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
