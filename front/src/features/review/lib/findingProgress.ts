import type { Finding, Review, ReviewEvent } from "@/api/types";
import { findingIsOpen, pendingQuestions, stuckItems } from "@/features/board/lib/review";
import { findingAwaitsPeople } from "@/features/review/lib/findingAwaitsAuthor";
import type { FindingOrigin, FindingProgress, FindingProgressSummary } from "@/features/review/types/findingProgress";

function readLastMentionBy(log: ReviewEvent[], who: ReviewEvent["who"]): Map<string, number> {
  return new Map(
    log.flatMap((event, index) => (event.who === who ? (event.items ?? []).map((item) => [item.id, index] as const) : [])),
  );
}

function readWaitingOnHumanIds(review: Review): Set<string> {
  const stuck = review.phase === "impasse" ? stuckItems(review.findings).filter((finding) => finding.humanDecision !== "keep") : [];
  return new Set([...stuck, ...pendingQuestions(review.findings)].map((finding) => finding.id));
}

export function readFindingProgress(review: Review): Map<string, FindingProgress> {
  const lastAuthorMention = readLastMentionBy(review.log, "author");
  const lastReviewerMention = readLastMentionBy(review.log, "reviewer");
  const withHuman = readWaitingOnHumanIds(review);
  const authorSpokeLast = (finding: Finding) => (lastAuthorMention.get(finding.id) ?? -1) > (lastReviewerMention.get(finding.id) ?? -1);

  const progressOf = (finding: Finding): FindingProgress => {
    if (finding.severity === "refuted") return "refuted";
    if (withHuman.has(finding.id)) return "with_human";
    if (findingIsOpen(finding)) {
      if (finding.status === "contested") return "contested";
      return authorSpokeLast(finding) ? "answered" : "unanswered";
    }
    if (finding.status === "fixed") return authorSpokeLast(finding) ? "claimed_fixed" : "fixed";
    return "closed";
  };
  return new Map(review.findings.map((finding) => [finding.id, progressOf(finding)]));
}

export function summarizeFindingProgress(review: Review, progressById: Map<string, FindingProgress>): FindingProgressSummary {
  const states = [...progressById.values()];
  const count = (state: FindingProgress) => states.filter((progress) => progress === state).length;
  const withHumanFindings = review.findings.filter((finding) => progressById.get(finding.id) === "with_human");
  const questions = withHumanFindings.filter((finding) => finding.severity === "question" && !finding.humanDecision).length;
  const lastReviewerEvent = review.log.findLast((event) => event.who === "reviewer");
  const newInLastCheck = (lastReviewerEvent?.items ?? [])
    .filter((item) => item.isNew && progressById.has(item.id) && progressById.get(item.id) !== "refuted").length;
  return {
    standing: review.findings.filter((finding) => findingAwaitsPeople(finding, review.phase)).length,
    withHuman: withHumanFindings.length,
    stuck: withHumanFindings.length - questions,
    questions,
    unanswered: count("unanswered"),
    contested: count("contested"),
    answered: count("answered"),
    claimedFixed: count("claimed_fixed"),
    fixed: count("fixed"),
    closed: count("closed"),
    refuted: count("refuted"),
    newInLastCheck,
  };
}

export function readFindingOrigins(review: Review): Map<string, FindingOrigin> {
  const extraCheckById = new Map<string, number>();
  const checksPerRound = new Map<number, number>();
  for (const event of review.log.filter((logEvent) => logEvent.who === "reviewer")) {
    const checksBefore = checksPerRound.get(event.round) ?? 0;
    checksPerRound.set(event.round, checksBefore + 1);
    for (const item of event.items ?? []) {
      if (item.isNew && checksBefore > 0) extraCheckById.set(item.id, checksBefore);
    }
  }
  return new Map(review.findings.map((finding) => [finding.id, {
    round: finding.introducedInRound,
    ...(extraCheckById.has(finding.id) ? { extraCheck: extraCheckById.get(finding.id) } : {}),
    ...(finding.introducedAtSha !== undefined ? { sha: finding.introducedAtSha } : {}),
  }]));
}
