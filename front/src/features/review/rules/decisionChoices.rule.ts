import type { Finding, FindingDecision, FindingRecommendation } from "@/api/types";
import type { DecisionChoice, DecisionStanding, SuggestionChoice } from "@/features/review/types/decisionChoice";

export const DECISION_ANSWER_MAX_CHARS = 2000;

const DROP: DecisionChoice = { key: "drop", kind: "decision", decision: "drop", recommended: false };
const ACCEPT_RISK: DecisionChoice = { key: "accept_risk", kind: "decision", decision: "accept_risk", recommended: false };
const DECISION_OF_RECOMMENDATION: Record<FindingRecommendation, FindingDecision> = { fix: "block", leave: "drop" };

export const decisionChoicesRule = {
  listDecisionChoices(finding: Finding, standing: DecisionStanding | null): DecisionChoice[] {
    if (standing === null) return [];
    const commentDecision: FindingDecision = finding.severity === "question" ? "block" : "keep";
    const comment: DecisionChoice = { key: "comment", kind: "comment", decision: commentDecision };
    if (standing === "held") return [ACCEPT_RISK, DROP, comment];
    if (standing === "stuck") {
      return [{ key: "keep", kind: "decision", decision: "keep", recommended: true }, ACCEPT_RISK, DROP, comment];
    }
    const fixOrLeave = decisionChoicesRule.listSuggestionChoices(finding).map((choice): DecisionChoice => (
      { key: choice.key, kind: "decision", decision: DECISION_OF_RECOMMENDATION[choice.key], recommended: choice.recommended }
    ));
    const answerOptions = finding.answerOptions ?? [];
    if (answerOptions.length === 0) return [...fixOrLeave, comment];
    const reviewerRecommendsLeaving = finding.recommendation?.choice === "leave";
    const answers = answerOptions.map((answer, index): DecisionChoice => (
      { key: `answer-${index}`, kind: "answer", decision: "block", answer, recommended: index === 0 && !reviewerRecommendsLeaving }
    ));
    const leave = fixOrLeave.filter((choice) => choice.key === "leave");
    return reviewerRecommendsLeaving ? [...leave, ...answers, comment] : [...answers, ...leave, comment];
  },

  followSuggestionRecommendations(
    suggestions: Finding[], picks: ReadonlyMap<string, FindingRecommendation>,
  ): { apply: string[]; skip: string[] } {
    const recommendationById = new Map(suggestions.map((suggestion) => [suggestion.id, suggestion.recommendation?.choice]));
    return decisionChoicesRule.splitByChoice([...recommendationById.keys()], (findingId) => picks.get(findingId) ?? recommendationById.get(findingId));
  },

  splitByChoice(findingIds: string[], choiceOf: (findingId: string) => string | undefined): { apply: string[]; skip: string[] } {
    return {
      apply: findingIds.filter((findingId) => choiceOf(findingId) === "fix"),
      skip: findingIds.filter((findingId) => choiceOf(findingId) === "leave"),
    };
  },

  listSuggestionChoices(finding: Finding): SuggestionChoice[] {
    const recommendedKey = finding.recommendation?.choice;
    const fix: SuggestionChoice = { key: "fix", recommended: recommendedKey === "fix" };
    const leave: SuggestionChoice = { key: "leave", recommended: recommendedKey === "leave" };
    return leave.recommended ? [leave, fix] : [fix, leave];
  },
};
