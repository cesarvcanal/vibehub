import type { Review } from "@/api/types";
import { pendingQuestions, stuckItems } from "@/features/board/lib/review";
import { listDecisionChoices } from "@/features/review/lib/decisionChoices";
import type { ChatAnswers, ChatDecision, DecideBody } from "@/features/review/types/chatDecision";

export const CHAT_DECISION_BATCH = 4;
export const SUGGESTION_APPLY = "apply";
export const SUGGESTION_SKIP = "skip";

export function listChatDecisions(review: Review): { batch: ChatDecision[]; total: number } {
  const acceptsDecisions = review.phase === "reviewing" || review.phase === "fixing" || review.phase === "impasse";
  if (!acceptsDecisions) return { batch: [], total: 0 };
  const questions = pendingQuestions(review.findings)
    .map((finding): ChatDecision => ({ kind: "decision", finding, choices: listDecisionChoices(finding, "pending") }));
  const stuckBlocking = review.phase === "impasse"
    ? stuckItems(review.findings).filter((finding) => finding.severity === "blocking" && !finding.humanDecision)
    : [];
  const stuck = stuckBlocking
    .map((finding): ChatDecision => ({ kind: "decision", finding, choices: listDecisionChoices(finding, "stuck") }));
  const suggestions = review.findings
    .filter((finding) => finding.severity === "suggestion" && finding.status === "open" && !finding.requested)
    .map((finding): ChatDecision => ({ kind: "suggestion", finding }));
  const all = [...questions, ...stuck, ...suggestions];
  return { batch: all.slice(0, CHAT_DECISION_BATCH), total: all.length };
}

export function readChatAnswers(
  items: ChatDecision[], picks: Record<string, string>, comments: Record<string, string>,
): ChatAnswers {
  const decisions = items.flatMap((item): DecideBody[] => {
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
}
