import type { Finding } from "@/api/types";

export function findingAwaitsAuthor(finding: Pick<Finding, "status" | "humanDecision" | "requested">): boolean {
  if (finding.status !== "open") return false;
  const orderedByPerson = finding.humanDecision === "block" || finding.humanDecision === "keep";
  return orderedByPerson || finding.requested !== undefined;
}
