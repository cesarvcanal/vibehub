import type { DecideFindingRequest, Finding } from "@/api/types";
import type { DecisionChoice, SuggestionChoice } from "@/features/review/types/decisionChoice";

export type ChatDecision =
  | { kind: "decision"; finding: Finding; choices: DecisionChoice[] }
  | { kind: "suggestion"; finding: Finding; choices: SuggestionChoice[] };

export interface ChatAnswers {
  decisions: DecideFindingRequest[];
  apply: string[];
  skip: string[];
}
