import { post } from "@/lib/api";
import type { DecideFindingRequest, Review } from "@/api/types";

const reviewPath = (reviewId: string): string => `/reviews/${encodeURIComponent(reviewId)}`;

export const reviewApi = {
  decide: (reviewId: string, body: DecideFindingRequest) => post<{ review: Review }>(`${reviewPath(reviewId)}/decide`, body),
  chooseSuggestions: (reviewId: string, choice: { apply: string[]; skip: string[] }) =>
    post<{ review: Review }>(`${reviewPath(reviewId)}/suggestions`, choice),
};
