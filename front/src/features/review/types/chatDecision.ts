import type { DecideFindingRequest, Finding } from "@/api/types";
import type { DecisionChoice } from "@/features/review/types/decisionChoice";

export type ChatDecision =
  | { kind: "decision"; finding: Finding; choices: DecisionChoice[] }
  | { kind: "suggestion"; finding: Finding };

export interface ChatAnswers {
  decisions: DecideFindingRequest[];
  apply: string[];
  skip: string[];
}
