import type { Finding, ReviewPhase } from "@/api/types";
import { findingIsOpen } from "@/features/board/lib/review";
import type { DecisionStanding } from "@/features/review/types/decisionChoice";

export function readDecisionStanding(finding: Finding, phase: ReviewPhase): DecisionStanding | null {
  if (!findingIsOpen(finding)) return null;
  if (finding.severity === "question" && !finding.humanDecision) return "pending";
  const stuckInImpasse = phase === "impasse"
    && (finding.severity === "blocking" || (finding.severity === "question" && finding.humanDecision === "block"));
  if (!stuckInImpasse) return null;
  return finding.severity === "blocking" && finding.humanDecision !== "keep" ? "stuck" : "held";
}

export function suggestionAwaitsChoice(finding: Finding): boolean {
  return finding.severity === "suggestion" && finding.status === "open" && !finding.requested;
}
