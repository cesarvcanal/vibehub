import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { boardApi, cardKey, cardsKey, type BoardCard } from "@/features/board/api";

const NO_CARD_ADDRESSED = "@none";

export type CardAddress = "undecided" | "central" | "centralOfSomeoneElse" | "workCard";

export function useCardAddress(projectId: string | null, cardId: string | null, personId: string | null): CardAddress {
  const queryClient = useQueryClient();
  const listedCards = projectId === null ? undefined : queryClient.getQueryData<BoardCard[]>(cardsKey(projectId));
  const listedOnBoard = cardId !== null && listedCards !== undefined && listedCards.some((card) => card.id === cardId);
  const unlistedCardId = projectId !== null && cardId !== null && !listedOnBoard ? cardId : null;
  const addressedCard = useQuery({
    queryKey: cardKey(unlistedCardId ?? NO_CARD_ADDRESSED),
    queryFn: unlistedCardId === null ? skipToken : () => boardApi.getCard(unlistedCardId),
  });

  if (unlistedCardId === null) return "workCard";
  if (addressedCard.isLoading) return "undecided";
  if (addressedCard.data?.central !== true) return "workCard";
  return addressedCard.data.ownerUserId === personId ? "central" : "centralOfSomeoneElse";
}
