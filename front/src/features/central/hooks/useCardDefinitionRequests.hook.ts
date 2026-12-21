import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DefinitionRequest } from "@/api/types";
import { CARD_LISTS_KEY } from "@/features/board/api";
import { cardDefinitionRequestsKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { definitionRequestRule, type CardDefinitionRequestGroups } from "@/features/central/rules/definitionRequest.rule";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

export type CardRequestActionKind = "send" | "discard" | "deliver";

export interface CardRequestAction {
  requestId: string;
  kind: CardRequestActionKind;
}

export type CardDefinitionRequestsState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | {
      status: "ready";
      groups: CardDefinitionRequestGroups<DefinitionRequest>;
      runningAction: CardRequestAction | null;
      failedAction: (CardRequestAction & { error: unknown }) | null;
      runAction: (action: CardRequestAction) => void;
    };

const ACTION_CALL: Record<CardRequestActionKind, (cardId: string, requestId: string) => Promise<unknown>> = {
  send: definitionRequestService.sendDraft,
  discard: definitionRequestService.discardDraft,
  deliver: definitionRequestService.deliverAnswer,
};

export function useCardDefinitionRequests(cardId: string): CardDefinitionRequestsState {
  const queryClient = useQueryClient();
  const requests = useQuery({
    queryKey: cardDefinitionRequestsKey(cardId),
    queryFn: () => definitionRequestService.listRequestsOfCard(cardId),
  });
  const action = useMutation({
    mutationFn: ({ requestId, kind }: CardRequestAction) => ACTION_CALL[kind](cardId, requestId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: cardDefinitionRequestsKey(cardId) });
      void queryClient.invalidateQueries({ queryKey: CARD_LISTS_KEY });
    },
  });

  if (requests.isError) return { status: "failed", error: requests.error, retry: () => void requests.refetch() };
  if (requests.data === undefined) return { status: "loading" };
  return {
    status: "ready",
    groups: definitionRequestRule.groupRequestsOfCard(requests.data),
    runningAction: action.isPending ? action.variables : null,
    failedAction: action.isError ? { ...action.variables, error: action.error } : null,
    runAction: action.mutate,
  };
}
