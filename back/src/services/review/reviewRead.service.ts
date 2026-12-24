import { getCard } from "../board/registry.js";
import { isBusy } from "../maestro/maestro.js";
import { isReviewClosed, type Review } from "./model.js";
import { activeReviewFor, listReviewsFollowedBy, listReviewsForCards, newest } from "./store.js";
import { deliverService, readPrState } from "../maestro/deliver.js";

const UNREVIEWED_PR_SYNC_MS = 60_000;
const lastUnreviewedPrSync = new Map<string, number>();

export const reviewReadService = {
  pickReviewOfPr(reviews: Review[], prNumber: number): Review | undefined {
    const reviewsOfPr = reviews.filter((review) => review.prNumber === prNumber);
    return newest(reviewsOfPr.filter((review) => !isReviewClosed(review.phase))) ?? newest(reviewsOfPr);
  },

  async findCardReview(cardId: string, prNumber: number | undefined): Promise<Review | undefined> {
    if (prNumber !== undefined) return reviewReadService.pickReviewOfPr(await listReviewsFollowedBy([cardId]), prNumber);
    return (await activeReviewFor(cardId)) ?? newest(await listReviewsForCards([cardId]));
  },

  async readSidesWorking(review: Review): Promise<{ author: boolean; reviewer: boolean }> {
    const [authorCard, reviewerCard] = await Promise.all([getCard(review.cardId), getCard(review.reviewerCardId)]);
    return { author: !!authorCard && isBusy(authorCard), reviewer: !!reviewerCard && isBusy(reviewerCard) };
  },

  async syncUnreviewedPrsWithGithub(cardId: string): Promise<void> {
    const [card, reviews] = await Promise.all([getCard(cardId), listReviewsFollowedBy([cardId])]);
    if (!card || card.pushBranch !== undefined) return;
    const prsUnderOpenReview = new Set(reviews.filter((review) => !isReviewClosed(review.phase)).map((review) => review.prNumber));
    const unreviewedOpenPrs = (card.prs ?? []).filter((pr) => pr.mergedAt === undefined && !prsUnderOpenReview.has(pr.number));
    if (unreviewedOpenPrs.length === 0) return;
    const now = Date.now();
    if (now - (lastUnreviewedPrSync.get(cardId) ?? 0) < UNREVIEWED_PR_SYNC_MS) return;
    lastUnreviewedPrSync.set(cardId, now);
    for (const pr of unreviewedOpenPrs) {
      const github = await readPrState(cardId, pr.url);
      if (github?.state === "MERGED") await deliverService.afterPrMerged(cardId, pr.url, pr.base, pr.branch);
    }
  },
};
