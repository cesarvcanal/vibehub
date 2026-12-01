import type { Finding, Review, ReviewEvent } from "@/api/types";
import { findingIsOpen, pendingQuestions, stuckItems } from "@/features/board/lib/review";
import type { FindingOrigin, FindingProgress, FindingProgressSummary } from "@/features/review/types/findingProgress";

function readLastMentionBy(log: ReviewEvent[], who: ReviewEvent["who"]): Map<string, number> {
  return new Map(
    log.flatMap((event, index) => (event.who === who ? (event.items ?? []).map((item) => [item.id, index] as const) : [])),
  );
}

function readWaitingOnHuman(review: Review): { stuck: Finding[]; questions: Finding[] } {
  const stuck = review.phase === "impasse" ? stuckItems(review.findings).filter((f) => f.humanDecision !== "keep") : [];
  return { stuck, questions: pendingQuestions(review.findings) };
}

export function readFindingProgress(review: Review): Map<string, FindingProgress> {
  const lastAuthorMention = readLastMentionBy(review.log, "author");
  const lastReviewerMention = readLastMentionBy(review.log, "reviewer");
  const { stuck, questions } = readWaitingOnHuman(review);
  const withHuman = new Set([...stuck, ...questions].map((f) => f.id));
  const authorSpokeLast = (f: Finding) => (lastAuthorMention.get(f.id) ?? -1) > (lastReviewerMention.get(f.id) ?? -1);

  const progressOf = (f: Finding): FindingProgress => {
    if (f.severity === "refuted") return "refuted";
    if (withHuman.has(f.id)) return "with_human";
    if (findingIsOpen(f)) {
      if (f.status === "contested") return "contested";
      return authorSpokeLast(f) ? "answered" : "unanswered";
    }
    if (f.status === "fixed") return authorSpokeLast(f) ? "claimed_fixed" : "fixed";
    return "closed";
  };
  return new Map(review.findings.map((f) => [f.id, progressOf(f)]));
}

function readLastReviewerItems(log: ReviewEvent[]): NonNullable<ReviewEvent["items"]> {
  const lastReviewerEvent = log.findLast((event) => event.who === "reviewer" && event.items !== undefined);
  return lastReviewerEvent?.items ?? [];
}

export function summarizeFindingProgress(review: Review): FindingProgressSummary {
  const progress = [...readFindingProgress(review).values()];
  const count = (state: FindingProgress) => progress.filter((p) => p === state).length;
  const { stuck, questions } = readWaitingOnHuman(review);
  return {
    standing: review.findings.filter(findingIsOpen).length,
    withHuman: count("with_human"),
    stuck: stuck.length,
    questions: questions.length,
    unanswered: count("unanswered"),
    contested: count("contested"),
    answered: count("answered"),
    claimedFixed: count("claimed_fixed"),
    fixed: count("fixed"),
    closed: count("closed"),
    refuted: count("refuted"),
    newInLastCheck: readLastReviewerItems(review.log).filter((item) => item.isNew).length,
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
  return new Map(review.findings.map((f) => [f.id, {
    round: f.introducedInRound,
    ...(extraCheckById.has(f.id) ? { extraCheck: extraCheckById.get(f.id) } : {}),
    ...(f.introducedAtSha !== undefined ? { sha: f.introducedAtSha } : {}),
  }]));
}
