import type { Finding, FindingSeverity, Review, ReviewEvent, ReviewEventItem } from "@/api/types";

export interface RoundDecision {
  by: string;
  findingIds: string[];
}

export interface AuthorAnswer {
  fixed: number;
  contested: number;
  wontfix: number;
  commit?: string;
}

export interface RoundStory {
  round: number;
  startedAt?: number;
  endedAt?: number;
  reviewerSummaries: string[];
  openedBySeverity: Partial<Record<FindingSeverity, number>>;
  decisions: RoundDecision[];
  authorAnswers: AuthorAnswer[];
}

function countBySeverity(findings: Finding[]): Partial<Record<FindingSeverity, number>> {
  return findings.reduce<Partial<Record<FindingSeverity, number>>>(
    (counts, finding) => ({ ...counts, [finding.severity]: (counts[finding.severity] ?? 0) + 1 }),
    {},
  );
}

function readDecision(event: ReviewEvent): RoundDecision[] {
  const decidedItems = event.items ?? [];
  if (event.who !== "human" || event.by === undefined || decidedItems.length === 0) return [];
  return [{ by: event.by, findingIds: decidedItems.map((item) => item.id) }];
}

function joinDecisions(decisions: RoundDecision[]): RoundDecision[] {
  return decisions.reduce<RoundDecision[]>((joined, decision) => {
    const previous = joined.at(-1);
    if (previous?.by !== decision.by) return [...joined, decision];
    return [...joined.slice(0, -1), { by: previous.by, findingIds: [...previous.findingIds, ...decision.findingIds] }];
  }, []);
}

function summarizeAuthorLine(event: ReviewEvent): AuthorAnswer {
  const items = event.items ?? [];
  const countOf = (status: ReviewEventItem["status"]) => items.filter((item) => item.status === status).length;
  const commit = items.find((item) => item.commit)?.commit;
  return { fixed: countOf("fixed"), contested: countOf("contested"), wontfix: countOf("wontfix"), ...(commit ? { commit } : {}) };
}

function readRoundStory(round: number, review: Pick<Review, "log" | "findings">): RoundStory {
  const events = review.log.filter((event) => event.round === round);
  return {
    round,
    ...(events.length > 0 ? { startedAt: events[0]!.at, endedAt: events.at(-1)!.at } : {}),
    reviewerSummaries: events.filter((event) => event.who === "reviewer").map((event) => event.text),
    openedBySeverity: countBySeverity(review.findings.filter((finding) => finding.introducedInRound === round)),
    decisions: joinDecisions(events.flatMap(readDecision)),
    authorAnswers: events.filter((event) => event.who === "author" && (event.items?.length ?? 0) > 0).map(summarizeAuthorLine),
  };
}

export function readRoundStories(review: Pick<Review, "round" | "log" | "findings">): RoundStory[] {
  return Array.from({ length: review.round }, (_, index) => readRoundStory(review.round - index, review));
}
