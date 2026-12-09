import type { Finding, ReviewPhase } from "@/api/types";
import { findingIsOpen } from "@/features/board/lib/review";

type FindingFacts = Pick<Finding, "severity" | "status" | "humanDecision" | "requested">;

export function findingAwaitsAuthor(finding: FindingFacts, phase: ReviewPhase): boolean {
  if (finding.severity === "refuted" || finding.status !== "open") return false;
  if (finding.requested !== undefined) return true;
  const orderedByPerson = finding.humanDecision === "block" || finding.humanDecision === "keep";
  return orderedByPerson && phase !== "impasse";
}

export function findingAwaitsPeople(finding: FindingFacts, phase: ReviewPhase): boolean {
  return findingIsOpen(finding) && !findingAwaitsAuthor(finding, phase);
}
