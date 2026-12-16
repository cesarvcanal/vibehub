import type { Review } from "@/api/types";
import { reviewIsOpen } from "@/features/board/lib/review";
import { decisionChoicesRule } from "@/features/review/rules/decisionChoices.rule";
import { readDecisionStanding, suggestionAwaitsChoice } from "@/features/review/lib/decisionStanding";
import type { ChatAnswers, ChatDecision } from "@/features/review/types/chatDecision";
import type { DecideFindingRequest } from "@/api/types";

export const CHAT_DECISION_BATCH = 4;
export const SUGGESTION_APPLY = "apply";
export const SUGGESTION_SKIP = "skip";

export const chatDecisionsRule = {
  listChatDecisions(review: Review): { batch: ChatDecision[]; total: number } {
    if (!reviewIsOpen(review.phase)) return { batch: [], total: 0 };
    const acceptsDecisions = review.phase === "reviewing" || review.phase === "fixing" || review.phase === "impasse";
    const standingById = new Map(review.findings.map((finding) => [finding.id, readDecisionStanding(finding, review.phase)]));
    const decisionsOf = (standing: "pending" | "stuck"): ChatDecision[] => (acceptsDecisions ? review.findings : [])
      .filter((finding) => standingById.get(finding.id) === standing && !finding.humanDecision)
      .map((finding) => ({ kind: "decision", finding, choices: decisionChoicesRule.listDecisionChoices(finding, standing) }));
    const suggestions = review.findings
      .filter(suggestionAwaitsChoice)
      .map((finding): ChatDecision => ({ kind: "suggestion", finding }));
    const all = [...decisionsOf("pending"), ...decisionsOf("stuck"), ...suggestions];
    return { batch: all.slice(0, CHAT_DECISION_BATCH), total: all.length };
  },

  readChatAnswers(items: ChatDecision[], picks: Record<string, string>, comments: Record<string, string>): ChatAnswers {
    const decisions = items.flatMap((item): DecideFindingRequest[] => {
      if (item.kind !== "decision") return [];
      const choice = item.choices.find((candidate) => candidate.key === picks[item.finding.id]);
      if (!choice) return [];
      const findingId = item.finding.id;
      if (choice.kind === "answer") return [{ findingId, decision: choice.decision, answer: choice.answer }];
      if (choice.kind === "decision") return [{ findingId, decision: choice.decision }];
      const comment = (comments[findingId] ?? "").trim();
      return comment === "" ? [] : [{ findingId, decision: choice.decision, answer: comment }];
    });
    const suggestionIds = items.filter((item) => item.kind === "suggestion").map((item) => item.finding.id);
    return {
      decisions,
      apply: suggestionIds.filter((id) => picks[id] === SUGGESTION_APPLY),
      skip: suggestionIds.filter((id) => picks[id] === SUGGESTION_SKIP),
    };
  },
};
