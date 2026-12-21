import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DefinitionRequest } from "@/api/types";
import type { DefinitionAnswer } from "@/features/central/hooks/useProjectDefinitionRequests.hook";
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
      canAnswer: boolean;
      busy: boolean;
      sendingAnswer: DefinitionAnswer | null;
      failedAnswer: (DefinitionAnswer & { error: unknown }) | null;
      answerRequest: (answer: DefinitionAnswer) => void;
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
  const rereadRequests = () => {
    void queryClient.invalidateQueries({ queryKey: cardDefinitionRequestsKey(cardId) });
    void queryClient.invalidateQueries({ queryKey: CARD_LISTS_KEY });
  };
  const action = useMutation({
    mutationFn: ({ requestId, kind }: CardRequestAction) => ACTION_CALL[kind](cardId, requestId),
    onSettled: rereadRequests,
  });
  const answer = useMutation({
    mutationFn: ({ requestId, ...reply }: DefinitionAnswer) => definitionRequestService.answerRequestOnCard(cardId, requestId, reply),
    onSettled: rereadRequests,
  });

  if (requests.isError) return { status: "failed", error: requests.error, retry: () => void requests.refetch() };
  if (requests.data === undefined) return { status: "loading" };
  return {
    status: "ready",
    canAnswer: requests.data.canAnswer,
    busy: action.isPending || answer.isPending,
    sendingAnswer: answer.isPending ? answer.variables : null,
    failedAnswer: answer.isError ? { ...answer.variables, error: answer.error } : null,
    answerRequest: answer.mutate,
    groups: definitionRequestRule.groupRequestsOfCard(requests.data.requests),
    runningAction: action.isPending ? action.variables : null,
    failedAction: action.isError ? { ...action.variables, error: action.error } : null,
    runAction: action.mutate,
  };
}
