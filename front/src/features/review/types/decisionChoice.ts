import type { FindingDecision } from "../../../api/types";

export type DecisionChoice =
  | { kind: "answer"; decision: FindingDecision; answer: string; recommended: boolean }
  | { kind: "decision"; decision: FindingDecision; recommended: boolean }
  | { kind: "comment"; decision: FindingDecision };
