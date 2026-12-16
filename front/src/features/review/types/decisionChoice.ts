import type { FindingDecision, FindingRecommendation } from "@/api/types";

export type DecisionStanding = "pending" | "stuck" | "held";

export type DecisionChoiceKey = FindingRecommendation | "keep" | "accept_risk" | "drop";

export type DecisionChoice =
  | { key: string; kind: "answer"; decision: FindingDecision; answer: string; recommended: boolean }
  | { key: DecisionChoiceKey; kind: "decision"; decision: FindingDecision; recommended: boolean }
  | { key: string; kind: "comment"; decision: FindingDecision };

export interface SuggestionChoice {
  key: FindingRecommendation;
  recommended: boolean;
}
