import type { Review } from "../services/review/model.js";

export function buildReview(over: Partial<Review>): Review {
  return {
    id: "rev-1",
    cardId: "card-autor",
    projectId: "proj-1",
    prNumber: 7,
    prUrl: "https://github.com/acme/repo/pull/7",
    prBranch: "card/login-ab12",
    base: "dev",
    reviewerUserId: "u-revisor",
    authorUserId: "u-autor",
    mergerUserId: "u-autor",
    reviewerCardId: "card-revisor",
    round: 1,
    phase: "reviewing",
    findings: [],
    log: [],
    nudges: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}
