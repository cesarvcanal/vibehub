import { get } from "@/lib/api";
import type { CardBranchPr } from "@/api/types";

export const branchPrService = {
  readCardBranchPr: (cardId: string) => get<CardBranchPr>(`/cards/${encodeURIComponent(cardId)}/branch-pr`),
};
