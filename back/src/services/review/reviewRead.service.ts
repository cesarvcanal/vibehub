import { getCard } from "../board/registry.js";
import { isBusy } from "../maestro/maestro.js";
import { isReviewClosed, type Review } from "./model.js";
import { activeReviewFor, listReviewsFollowedBy, listReviewsForCards, newest } from "./store.js";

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
};
