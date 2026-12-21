import { useQuery } from "@tanstack/react-query";
import { DEFINITION_DRAFT_CARDS_KEY, DEFINITION_DRAFT_CARDS_REFRESH_MS } from "@/features/central/constants/definitionRequestQuery.constant";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

const NO_CARDS: ReadonlySet<string> = new Set();

export function useDefinitionDraftCards(): ReadonlySet<string> {
  const draftCards = useQuery({
    queryKey: DEFINITION_DRAFT_CARDS_KEY,
    queryFn: definitionRequestService.listCardIdsWithDraft,
    refetchInterval: DEFINITION_DRAFT_CARDS_REFRESH_MS,
    select: (cardIds) => new Set(cardIds),
  });
  return draftCards.data ?? NO_CARDS;
}
