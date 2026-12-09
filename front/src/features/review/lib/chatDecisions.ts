import type { Review } from "@/api/types";
import { pendingQuestions, stuckItems } from "@/features/board/lib/review";
import { listDecisionChoices } from "@/features/review/lib/decisionChoices";
import type { ChatDecision } from "@/features/review/types/chatDecision";

export const CHAT_DECISION_BATCH = 4;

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
