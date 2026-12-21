import { useQuery } from "@tanstack/react-query";
import type { Card, ProjectDefinitionRequest } from "@/api/types";
import { sentDefinitionRequestsKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

export type SentDefinitionRequestsState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | { status: "ready"; awaitingAnswer: ProjectDefinitionRequest[]; recentAnswers: ProjectDefinitionRequest[]; olderAnswers: ProjectDefinitionRequest[] };

export function useSentDefinitionRequests(central: Pick<Card, "id" | "projectId">): SentDefinitionRequestsState {
  const sentRequests = useQuery({
    queryKey: sentDefinitionRequestsKey(central.id),
    queryFn: () => definitionRequestService.listSentRequests(central.projectId),
  });

  if (sentRequests.isError) return { status: "failed", error: sentRequests.error, retry: () => void sentRequests.refetch() };
  if (sentRequests.data === undefined) return { status: "loading" };
  const answers = definitionRequestRule.splitRecentAnswers(definitionRequestRule.listAnswered(sentRequests.data));
  return {
    status: "ready",
    awaitingAnswer: definitionRequestRule.listAwaitingAnswer(sentRequests.data),
    recentAnswers: answers.recent,
    olderAnswers: answers.older,
  };
}
