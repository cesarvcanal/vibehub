import type { Finding, FindingDecision } from "@/api/types";
import type { DecisionChoice } from "@/features/review/types/decisionChoice";

const RECOMMENDED_GENERIC_DECISIONS: ReadonlySet<FindingDecision> = new Set(["block", "keep"]);

export function listDecisionChoices(finding: Finding, decisions: FindingDecision[]): DecisionChoice[] {
  if (decisions.length === 0) return [];
  const commentDecision: FindingDecision = finding.severity === "question" ? "block" : "keep";
  const comment: DecisionChoice = { kind: "comment", decision: commentDecision };
  const answerOptions = decisions.includes("block") ? finding.answerOptions ?? [] : [];
  if (answerOptions.length > 0) {
    const answers = answerOptions.map((answer, index): DecisionChoice => (
      { kind: "answer", decision: "block", answer, recommended: index === 0 }
    ));
    const drop: DecisionChoice[] = decisions.includes("drop") ? [{ kind: "decision", decision: "drop", recommended: false }] : [];
    return [...answers, ...drop, comment];
  }
  const generic = decisions.map((decision, index): DecisionChoice => (
    { kind: "decision", decision, recommended: index === 0 && RECOMMENDED_GENERIC_DECISIONS.has(decision) }
  ));
  return [...generic, comment];
}
