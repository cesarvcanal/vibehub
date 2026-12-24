import type { Card } from "./registry.js";
import { isBusy } from "../maestro/maestro.js";
import { isAnalysisMerging } from "../review/analysisMerge.js";
import {
  mergeGateSelfHealing, pendingQuestions, readDistinctHubCardId, readReviewSide, type MergeGate, type Review, type ReviewSide,
} from "../review/model.js";
import { listReviewsFollowedBy } from "../review/store.js";

type FailedMergeGateState = "fixing" | "failed" | "conflict" | "conflictFailed" | "noVerifyScript";

export type CardReviewSummary = Pick<Review, "id" | "prNumber" | "phase" | "round"> & {
  side?: ReviewSide;
  pendingQuestions?: number;
  authorWorking?: boolean;
  mergeGateState?: "running" | FailedMergeGateState;
};

export type CardWithReviewSummary = Card & { review?: CardReviewSummary; reviews?: CardReviewSummary[]; analysisMerging?: true };

export const boardCardService = {
  failedMergeGateState(gate: MergeGate): FailedMergeGateState {
    if (gate.noVerifyScript) return "noVerifyScript";
    if (gate.conflict) return gate.exhausted ? "conflictFailed" : "conflict";
    return mergeGateSelfHealing(gate) ? "fixing" : "failed";
  },

  withAnalysisMerging(card: Card): CardWithReviewSummary {
    return isAnalysisMerging(card.id) ? { ...card, analysisMerging: true } : card;
  },

  summarizeReviewForCard(review: Review, card: Card): CardReviewSummary {
    const summary: CardReviewSummary = { id: review.id, prNumber: review.prNumber, phase: review.phase, round: review.round };
    const side = readReviewSide(review, card.id);
    if (side) summary.side = side;
    const questionsAwaitingDecision = pendingQuestions(review.findings).length;
    if (questionsAwaitingDecision > 0) summary.pendingQuestions = questionsAwaitingDecision;
    if (review.phase === "ready" && review.cardId === card.id && isBusy(card)) summary.authorWorking = true;
    const gateOfReviewedCommit = review.mergeGate?.sha === review.reviewedSha ? review.mergeGate : undefined;
    if (review.phase === "ready" && gateOfReviewedCommit?.state === "running") summary.mergeGateState = "running";
    if (review.phase === "ready" && gateOfReviewedCommit?.state === "failed") {
      summary.mergeGateState = boardCardService.failedMergeGateState(gateOfReviewedCommit);
    }
    return summary;
  },

  async withReviewSummary(cards: Card[]): Promise<CardWithReviewSummary[]> {
    const latestReviewByPrByCard = new Map<string, Map<number, Review>>();
    const keepLatestReview = (cardId: string, review: Review): void => {
      const latestReviewByPr = latestReviewByPrByCard.get(cardId) ?? new Map<number, Review>();
      const kept = latestReviewByPr.get(review.prNumber);
      if (!kept || review.createdAt >= kept.createdAt) latestReviewByPr.set(review.prNumber, review);
      latestReviewByPrByCard.set(cardId, latestReviewByPr);
    };
    for (const review of await listReviewsFollowedBy(cards.map((card) => card.id))) {
      if (review.phase === "cancelled") continue;
      keepLatestReview(review.cardId, review);
      const hubCardId = readDistinctHubCardId(review);
      if (hubCardId) keepLatestReview(hubCardId, review);
    }
    return cards.map((card) => {
      const cardWithAnalysis = boardCardService.withAnalysisMerging(card);
      const newestReviewFirst = [...(latestReviewByPrByCard.get(card.id)?.values() ?? [])]
        .sort((earlier, later) => later.createdAt - earlier.createdAt);
      if (newestReviewFirst.length === 0) return cardWithAnalysis;
      const summaries = newestReviewFirst.map((review) => boardCardService.summarizeReviewForCard(review, cardWithAnalysis));
      return { ...cardWithAnalysis, review: summaries[0], ...(summaries.length > 1 ? { reviews: summaries } : {}) };
    });
  },
};
