import { LEGACY_ANALYSIS_DIMENSIONS, type Finding, type FindingSeverity, type Review, type ReviewFleetRun } from "@/api/types";
import { BADGE_TEXT, Badge } from "@/components/ui/badge";
import { HEALTH_TONE } from "@/features/board/components/AnalysisPanel";
import { Markdown } from "@/features/board/components/ChatView";
import { ToneAvatar } from "@/features/board/components/FleetChat";
import { FINDING_SEVERITY_TONE, findingIsOpen } from "@/features/board/lib/review";
import { fleetsByRound } from "@/features/board/lib/reviewFleet";
import { chatClockText } from "@/features/board/lib/fleetChat";
import { AnalysisReportPending } from "@/features/review/components/AnalysisReportPlaceholder";
import { FindingsSummary } from "@/features/review/components/FindingsSummary";
import { readDimensionReadings } from "@/features/review/lib/reviewDimensions";
import { readRoundStories, type AuthorAnswer, type RoundStory } from "@/features/review/lib/reviewRoundStory";
import type { FindingProgressSummary } from "@/features/review/types/findingProgress";
import { useT, type Translate } from "@/i18n";
import { cn } from "@/lib/utils";

const OPENED_ORDER = ["blocking", "question", "improvement", "suggestion"] as const satisfies readonly FindingSeverity[];

export function ReviewReportTab({
  review, fleet, progressSummary, nameOf,
}: {
  review: Review;
  fleet: ReviewFleetRun[];
  progressSummary: FindingProgressSummary;
  nameOf: (userId: string | undefined) => string;
}) {
  const t = useT();
  if (review.lastSubmitRound === undefined) return <AnalysisReportPending />;
  const finishedRuns = [...fleetsByRound(review, fleet).entries()]
    .filter(([, runs]) => runs.every((run) => run.finished))
    .sort(([first], [second]) => second - first);
  const latestRuns = finishedRuns[0]?.[1] ?? [];
  const stillOpen = review.findings.filter(findingIsOpen);
  return (
    <div data-testid="review-report" className="space-y-4 py-1 pr-1 text-xs">
      <Verdict review={review} stillOpen={stillOpen} />
      {latestRuns.length > 0 ? (
        <section className="space-y-1.5">
          <h4 className="text-[13px] font-semibold">{t("review.report.dimensions")}</h4>
          <DimensionGrid runs={latestRuns} />
        </section>
      ) : null}
      <FindingsSummary summary={progressSummary} />
      {stillOpen.length > 0 ? (
        <section className="space-y-1.5">
          <h4 className="text-[13px] font-semibold">{t("review.report.missing")}</h4>
          <ul className="space-y-1">
            {stillOpen.map((finding) => (
              <li key={finding.id} className="flex items-baseline gap-2">
                <span className={cn("shrink-0 text-[11px] font-semibold", BADGE_TEXT[FINDING_SEVERITY_TONE[finding.severity]])}>
                  {t(`review.severity.${finding.severity}`)}
                </span>
                <span className="min-w-0 break-words text-foreground/90">{finding.title}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="space-y-2">
        <h4 className="text-[13px] font-semibold">{t("review.report.rounds")}</h4>
        {readRoundStories(review).map((story) => <RoundStoryCard key={story.round} story={story} review={review} nameOf={nameOf} />)}
      </section>
    </div>
  );
}

function verdictText(review: Review, blockingOpen: number, t: Translate): string {
  if (review.phase === "merged") return t("review.report.verdict.merged");
  if (review.phase === "cancelled") return t("review.report.verdict.cancelled");
  if (review.phase === "ready") return t("review.report.verdict.ready");
  return blockingOpen > 0 ? t("review.report.verdict.blocking", { n: blockingOpen }) : t("review.report.verdict.open");
}

function Verdict({ review, stillOpen }: { review: Review; stillOpen: Finding[] }) {
  const t = useT();
  const blockingOpen = stillOpen.filter((finding) => finding.severity === "blocking").length;
  const approved = review.phase === "ready" || review.phase === "merged";
  return (
    <div
      data-testid="review-report-verdict"
      className={cn("rounded-md border px-3 py-2.5", approved ? "border-emerald-500/30 bg-emerald-500/10" : "border-border/60 bg-card/40")}
    >
      <p className={cn("text-[13px] font-semibold", approved ? "text-emerald-300" : "text-foreground")}>{verdictText(review, blockingOpen, t)}</p>
      <p className="mt-0.5 text-muted-foreground">
        {t("review.report.meta", { round: review.round, total: review.findings.length, resolved: review.findings.length - stillOpen.length })}
      </p>
    </div>
  );
}

function DimensionGrid({ runs }: { runs: ReviewFleetRun[] }) {
  const t = useT();
  const readings = readDimensionReadings(runs);
  return (
    <ul className="grid grid-cols-2 gap-1.5">
      {LEGACY_ANALYSIS_DIMENSIONS.map((dimension) => {
        const { health, confirmed } = readings[dimension];
        const healthText = t(`analysis.health.${health}`);
        return (
          <li
            key={dimension}
            data-testid={`review-report-dimension-${dimension}`}
            className="flex items-center gap-2 rounded-md border border-border/60 bg-background/40 px-2 py-1.5"
          >
            <ToneAvatar tone={dimension} isVerification={false} className="h-6 w-6" />
            <span className="flex min-w-0 flex-col">
              <span className="text-xs font-medium">{t(`analysis.dimension.${dimension}`)}</span>
              <span className={cn("text-[11px]", BADGE_TEXT[HEALTH_TONE[health]])}>
                {confirmed > 0 ? t("review.report.dimension.confirmed", { health: healthText, n: confirmed }) : healthText}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function answerText(answer: AuthorAnswer, t: Translate): string {
  const parts = [
    t("review.report.answer.fixed", { n: answer.fixed }),
    answer.contested > 0 ? t("review.report.answer.contested", { n: answer.contested }) : null,
    answer.wontfix > 0 ? t("review.report.answer.wontfix", { n: answer.wontfix }) : null,
  ].filter((part): part is string => part !== null);
  const listed = parts.join(t("review.report.listSeparator"));
  return answer.commit ? t("review.report.answer.withCommit", { answer: listed, sha: answer.commit.slice(0, 7) }) : listed;
}

function RoundStoryCard({ story, review, nameOf }: { story: RoundStory; review: Review; nameOf: (userId: string | undefined) => string }) {
  const t = useT();
  const opened = OPENED_ORDER.filter((severity) => (story.openedBySeverity[severity] ?? 0) > 0);
  return (
    <section data-testid={`review-report-round-${story.round}`} className="space-y-2 rounded-md border border-border/50 bg-card/20 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="text-[13px] font-semibold">{t("review.report.round", { round: story.round })}</span>
        {story.startedAt !== undefined && story.endedAt !== undefined ? (
          <span className="ml-auto text-[10px] text-muted-foreground">{t("review.report.timeRange", { start: chatClockText(story.startedAt), end: chatClockText(story.endedAt) })}</span>
        ) : null}
      </div>
      {story.reviewerSummaries.map((summary, index) => (
        <div key={index} className="min-w-0 break-words leading-relaxed">
          <p className="font-semibold text-sky-300">{t("review.report.reviewer", { name: nameOf(review.reviewerUserId) })}</p>
          <Markdown text={summary} />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-muted-foreground">{t("review.report.found")}</span>
        {opened.length === 0 ? <span className="text-[11px] text-muted-foreground">{t("review.report.found.none")}</span> : null}
        {opened.map((severity) => (
          <Badge key={severity} tone={FINDING_SEVERITY_TONE[severity]} className="px-1.5 py-0 text-[10px] font-normal">
            {t(`review.report.opened.${severity}`, { n: story.openedBySeverity[severity]! })}
          </Badge>
        ))}
      </div>
      {story.decisions.map((decision, index) => (
        <p key={index} className="text-[11px] text-amber-200">
          {t("review.report.decided", { name: decision.by, n: decision.findingIds.length, ids: decision.findingIds.join(t("review.report.listSeparator")) })}
        </p>
      ))}
      {story.authorAnswers.map((answer, index) => (
        <p key={index} className="leading-relaxed">
          <span className="font-semibold text-emerald-300">{t("review.report.author", { name: nameOf(review.authorUserId) })} </span>
          {answerText(answer, t)}
        </p>
      ))}
    </section>
  );
}
