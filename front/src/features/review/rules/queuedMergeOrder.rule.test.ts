import { describe, expect, it } from "vitest";
import type { MergeOrder } from "@/api/types";
import { queuedMergeOrderRule } from "@/features/review/rules/queuedMergeOrder.rule";

const order: MergeOrder = {
  sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1,
};

describe("queuedMergeOrderRule.findQueuedMergeOrder — o merge pedido que espera a verificação do PR", () => {
  it("card com ordem de merge guardada e sem merge rodando tem o merge na fila", () => {
    expect(queuedMergeOrderRule.findQueuedMergeOrder({ mergeOrder: order })).toBe(order);
  });

  it.each([
    ["sem ordem de merge guardada", {}],
    ["com o merge da ordem já rodando: a fila dá lugar ao 'mergeando'", { mergeOrder: order, analysisMerging: true as const }],
    ["com a ordem já encerrada, à espera só do aviso", { mergeOrder: { ...order, ending: { outcome: "merged", cause: "Mergeado" } } }],
  ])("card %s não tem merge na fila", (_case, card) => {
    expect(queuedMergeOrderRule.findQueuedMergeOrder(card)).toBeUndefined();
  });
});
