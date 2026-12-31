import type { Card, MergeOrder } from "@/api/types";

export const queuedMergeOrderRule = {
  findQueuedMergeOrder(card: Pick<Card, "mergeOrder" | "analysisMerging">): MergeOrder | undefined {
    return card.analysisMerging || card.mergeOrder?.ending ? undefined : card.mergeOrder;
  },
};
