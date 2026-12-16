import type { Finding, FindingDecision } from "@/api/types";
import type { DecisionChoice, DecisionStanding } from "@/features/review/types/decisionChoice";

export const DECISION_ANSWER_MAX_CHARS = 2000;

const DROP: DecisionChoice = { key: "drop", kind: "decision", decision: "drop", recommended: false };
const ACCEPT_RISK: DecisionChoice = { key: "accept_risk", kind: "decision", decision: "accept_risk", recommended: false };

export const decisionChoicesRule = {
  listDecisionChoices(finding: Finding, standing: DecisionStanding | null): DecisionChoice[] {
    if (standing === null) return [];
    const commentDecision: FindingDecision = finding.severity === "question" ? "block" : "keep";
    const comment: DecisionChoice = { key: "comment", kind: "comment", decision: commentDecision };
    if (standing === "held") return [ACCEPT_RISK, DROP, comment];
    if (standing === "stuck") {
      return [{ key: "keep", kind: "decision", decision: "keep", recommended: true }, ACCEPT_RISK, DROP, comment];
    }
    const answerOptions = finding.answerOptions ?? [];
    if (answerOptions.length === 0) {
      return [{ key: "block", kind: "decision", decision: "block", recommended: true }, ACCEPT_RISK, DROP, comment];
    }
    const answers = answerOptions.map((answer, index): DecisionChoice => (
      { key: `answer-${index}`, kind: "answer", decision: "block", answer, recommended: index === 0 }
    ));
    return [...answers, DROP, comment];
  },
};
