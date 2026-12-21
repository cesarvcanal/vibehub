import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AwaitingAnswersProject, CentralPendencyReply } from "@/api/types";
import {
  AWAITING_ANSWERS_KEY, CENTRAL_PANELS_KEY, CENTRAL_SUMMARIES_KEY, CENTRAL_SUMMARY_REFRESH_MS,
} from "@/features/central/constants/centralQuery.constant";
import { centralPanelRule } from "@/features/central/rules/centralPanel.rule";
import { centralService } from "@/features/central/services/central.service";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

export type AwaitingItemAnswer = CentralPendencyReply & { itemId: string } & (
  | { origin: "coordinator"; centralId: string }
  | { origin: "person"; projectId: string }
);

export interface AwaitingAnswersReady {
  status: "ready";
  projects: AwaitingAnswersProject[];
  awaitingCount: number;
  sendingAnswer: AwaitingItemAnswer | null;
  failedAnswer: (AwaitingItemAnswer & { error: unknown }) | null;
  sendAnswer: (answer: AwaitingItemAnswer) => void;
}

export type AwaitingAnswersState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | AwaitingAnswersReady;

function postAnswer({ itemId, answer, instruction, ...target }: AwaitingItemAnswer): Promise<unknown> {
  const reply: CentralPendencyReply = { answer, instruction };
  return target.origin === "coordinator"
    ? centralService.answerPendency(target.centralId, itemId, reply)
    : definitionRequestService.answerRequest(target.projectId, itemId, reply);
}

export function useAwaitingAnswers(): AwaitingAnswersState {
  const queryClient = useQueryClient();
  const awaiting = useQuery({
    queryKey: AWAITING_ANSWERS_KEY, queryFn: centralService.listAwaitingAnswers, refetchInterval: CENTRAL_SUMMARY_REFRESH_MS,
  });
  const answer = useMutation({
    mutationFn: postAnswer,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: AWAITING_ANSWERS_KEY });
      void queryClient.invalidateQueries({ queryKey: CENTRAL_PANELS_KEY });
      void queryClient.invalidateQueries({ queryKey: CENTRAL_SUMMARIES_KEY });
    },
  });

  if (awaiting.isError) return { status: "failed", error: awaiting.error, retry: () => void awaiting.refetch() };
  if (awaiting.data === undefined) return { status: "loading" };
  return {
    status: "ready",
    projects: awaiting.data,
    awaitingCount: centralPanelRule.countAwaitingAnswers(awaiting.data),
    sendingAnswer: answer.isPending ? answer.variables : null,
    failedAnswer: answer.isError ? { ...answer.variables, error: answer.error } : null,
    sendAnswer: answer.mutate,
  };
}
