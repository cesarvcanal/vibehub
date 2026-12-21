import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Card, CentralPendencyReply, ProjectDefinitionRequest } from "@/api/types";
import { centralSummaryKey } from "@/features/central/constants/centralQuery.constant";
import { projectDefinitionRequestsKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

export interface DefinitionAnswer extends CentralPendencyReply {
  requestId: string;
}

export interface ProjectDefinitionRequestsReady {
  status: "ready";
  canAnswer: boolean;
  awaitingAnswer: ProjectDefinitionRequest[];
  answered: ProjectDefinitionRequest[];
  sendingAnswer: DefinitionAnswer | null;
  failedAnswer: (DefinitionAnswer & { error: unknown }) | null;
  answerRequest: (answer: DefinitionAnswer) => void;
}

export type ProjectDefinitionRequestsState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | ProjectDefinitionRequestsReady;

export function useProjectDefinitionRequests(central: Pick<Card, "id" | "projectId">): ProjectDefinitionRequestsState {
  const queryClient = useQueryClient();
  const requests = useQuery({
    queryKey: projectDefinitionRequestsKey(central.id),
    queryFn: () => definitionRequestService.listRequestsOfProject(central.projectId),
  });
  const answer = useMutation({
    mutationFn: ({ requestId, ...reply }: DefinitionAnswer) => definitionRequestService.answerRequest(central.projectId, requestId, reply),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: projectDefinitionRequestsKey(central.id) });
      void queryClient.invalidateQueries({ queryKey: centralSummaryKey(central.projectId) });
    },
  });

  if (requests.isError) return { status: "failed", error: requests.error, retry: () => void requests.refetch() };
  if (requests.data === undefined) return { status: "loading" };
  return {
    status: "ready",
    canAnswer: requests.data.canAnswer,
    awaitingAnswer: definitionRequestRule.listAwaitingAnswer(requests.data.requests),
    answered: definitionRequestRule.listAnswered(requests.data.requests),
    sendingAnswer: answer.isPending ? answer.variables : null,
    failedAnswer: answer.isError ? { ...answer.variables, error: answer.error } : null,
    answerRequest: answer.mutate,
  };
}
