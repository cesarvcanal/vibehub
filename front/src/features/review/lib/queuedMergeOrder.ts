import type { Card, MergeOrder } from "@/api/types";

export function findQueuedMergeOrder(card: Pick<Card, "mergeOrder" | "analysisMerging">): MergeOrder | undefined {
  return card.analysisMerging ? undefined : card.mergeOrder;
}
