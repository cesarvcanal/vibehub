import { useQuery } from "@tanstack/react-query";
import { branchPrService } from "@/features/github/services/branchPr.service";

export const BRANCH_PR_REREAD_MS = 60_000;

export const cardBranchPrKey = (cardId: string) => ["card", cardId, "branch-pr"] as const;

export function useCardBranchPr(cardId: string, { active }: { active: boolean }) {
  return useQuery({
    queryKey: cardBranchPrKey(cardId),
    queryFn: () => branchPrService.readCardBranchPr(cardId),
    enabled: active,
    refetchInterval: (query) => {
      const cardFollowsNoBranch = query.state.data?.kind === null;
      return active && !cardFollowsNoBranch ? BRANCH_PR_REREAD_MS : false;
    },
    refetchOnWindowFocus: false,
  });
}
