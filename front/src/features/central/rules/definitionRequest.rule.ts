import type { DefinitionRequest, ProjectDefinitionRequest } from "@/api/types";

export interface CardDefinitionRequestGroups<Request extends DefinitionRequest> {
  drafts: Request[];
  awaitingAnswer: Request[];
  awaitingDelivery: Request[];
  delivered: Request[];
}

export interface RecentAnswers<Request> {
  recent: Request[];
  older: Request[];
}

const RECENT_ANSWERS_SHOWN = 3;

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

  splitRecentAnswers<Request>(answeredNewestFirst: readonly Request[]): RecentAnswers<Request> {
    return { recent: answeredNewestFirst.slice(0, RECENT_ANSWERS_SHOWN), older: answeredNewestFirst.slice(RECENT_ANSWERS_SHOWN) };
  },

  groupRequestsOfCard<Request extends DefinitionRequest>(requests: readonly Request[]): CardDefinitionRequestGroups<Request> {
    const answered = definitionRequestRule.listAnswered(requests);
    return {
      drafts: requests.filter((request) => request.state === "draft"),
      awaitingAnswer: requests.filter((request) => request.state === "sent"),
      awaitingDelivery: answered.filter((request) => request.deliveredAt === undefined),
      delivered: answered.filter((request) => request.deliveredAt !== undefined),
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
