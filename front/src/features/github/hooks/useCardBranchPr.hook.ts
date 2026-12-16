import { useQuery } from "@tanstack/react-query";
import { branchPrService } from "@/features/github/services/branchPr.service";

export const BRANCH_PR_REREAD_MS = 60_000;

export const cardBranchPrKey = (cardId: string) => ["card", cardId, "branch-pr"] as const;

export function useCardBranchPr(cardId: string) {
  return useQuery({
    queryKey: cardBranchPrKey(cardId),
    queryFn: () => branchPrService.readCardBranchPr(cardId),
    refetchInterval: (query) => {
      const cardFollowsNoBranch = query.state.data?.kind === null;
      return cardFollowsNoBranch ? false : BRANCH_PR_REREAD_MS;
    },
    refetchOnWindowFocus: false,
  });
}
