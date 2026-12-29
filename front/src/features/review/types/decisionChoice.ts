import type { FindingDecision, FindingRecommendation } from "@/api/types";

export type DecisionStanding = "pending" | "stuck" | "held";

export type DecisionChoice =
  | { key: string; kind: "answer"; decision: FindingDecision; answer: string; recommended: boolean }
  | { key: FindingRecommendation; kind: "decision"; decision: FindingDecision; recommended: boolean }
  | { key: string; kind: "comment"; decision: FindingDecision };

export interface SuggestionChoice {
  key: FindingRecommendation;
  recommended: boolean;
}
