import type { Finding, FindingDecision } from "@/api/types";
import type { DecisionChoice } from "@/features/review/types/decisionChoice";

export type ChatDecision =
  | { kind: "decision"; finding: Finding; choices: DecisionChoice[] }
  | { kind: "suggestion"; finding: Finding };

export interface DecideBody {
  findingId: string;
  decision: FindingDecision;
  answer?: string;
}

export interface ChatAnswers {
  decisions: DecideBody[];
  apply: string[];
  skip: string[];
}
