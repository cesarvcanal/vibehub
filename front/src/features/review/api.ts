import { post } from "@/lib/api";
import type { Review } from "@/api/types";
import type { DecideBody } from "@/features/review/types/chatDecision";

const reviewPath = (reviewId: string): string => `/reviews/${encodeURIComponent(reviewId)}`;

export const reviewApi = {
  decide: (reviewId: string, body: DecideBody) => post<{ review: Review }>(`${reviewPath(reviewId)}/decide`, body),
  chooseSuggestions: (reviewId: string, apply: string[], skip: string[]) =>
    post<{ review: Review }>(`${reviewPath(reviewId)}/suggestions`, { apply, skip }),
};
