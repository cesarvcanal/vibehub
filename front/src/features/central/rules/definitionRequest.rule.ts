import type { DefinitionRequest, ProjectDefinitionRequest } from "@/api/types";

export interface CardDefinitionRequestGroups<Request extends DefinitionRequest> {
  drafts: Request[];
  awaitingAnswer: Request[];
  awaitingDelivery: Request[];
  answered: Request[];
}

export type DefinitionAnswerDelivery = "delivered" | "cardGone" | "failed" | "waiting";

type RequestInTime = Pick<DefinitionRequest, "state" | "blocksWorkNow" | "createdAt" | "sentAt" | "answeredAt">;

export const definitionRequestRule = {
  listAwaitingAnswer<Request extends RequestInTime>(requests: readonly Request[]): Request[] {
    const awaitingAnswer = requests.filter((request) => request.state === "sent");
    return awaitingAnswer.sort(
      (left, right) => Number(right.blocksWorkNow) - Number(left.blocksWorkNow) || (left.sentAt ?? left.createdAt) - (right.sentAt ?? right.createdAt),
    );
  },

  listAnswered<Request extends RequestInTime>(requests: readonly Request[]): Request[] {
    const answered = requests.filter((request) => request.state === "answered");
    return answered.sort((left, right) => (right.answeredAt ?? right.createdAt) - (left.answeredAt ?? left.createdAt));
  },

  groupRequestsOfCard<Request extends DefinitionRequest>(requests: readonly Request[]): CardDefinitionRequestGroups<Request> {
    const answered = definitionRequestRule.listAnswered(requests);
    const isClosed = (request: Request): boolean => request.deliveredAt !== undefined || request.cardGoneAt !== undefined;
    return {
      drafts: requests.filter((request) => request.state === "draft"),
      awaitingAnswer: requests.filter((request) => request.state === "sent"),
      awaitingDelivery: answered.filter((request) => !isClosed(request)),
      answered: answered.filter(isClosed),
    };
  },

  readReplyText(request: Pick<DefinitionRequest, "answer" | "instruction">): string {
    return [request.answer, request.instruction].filter((part) => part !== undefined).join("\n");
  },

  readDelivery(request: Pick<ProjectDefinitionRequest, "deliveredAt" | "cardGoneAt" | "deliveryFailed">): DefinitionAnswerDelivery {
    if (request.deliveredAt !== undefined) return "delivered";
    if (request.cardGoneAt !== undefined) return "cardGone";
    return request.deliveryFailed ? "failed" : "waiting";
  },
};
