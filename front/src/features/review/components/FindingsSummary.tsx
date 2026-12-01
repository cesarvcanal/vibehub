import { Badge, type BadgeTone } from "@/components/ui/badge";
import type { Review } from "@/api/types";
import { useT } from "@/i18n";
import { summarizeFindingProgress } from "@/features/review/lib/findingProgress";

export function FindingsSummary({ review }: { review: Review }) {
  const t = useT();
  const summary = summarizeFindingProgress(review);
  const withHumanParts = [
    summary.stuck > 0 ? t("review.summary.stuck", { n: summary.stuck }) : null,
    summary.questions > 0 ? t("review.summary.questions", { n: summary.questions }) : null,
  ].filter((part) => part !== null);
  const withHumanText = withHumanParts.length > 1
    ? `${t("review.summary.withHuman", { n: summary.withHuman })} (${withHumanParts.join(t("review.summary.and"))})`
    : t("review.summary.withHuman", { n: summary.withHuman });
  const standingParts: { key: string; count: number; tone: BadgeTone; text: string }[] = [
    { key: "withHuman", count: summary.withHuman, tone: "info", text: withHumanText },
    { key: "unanswered", count: summary.unanswered, tone: "warn", text: t("review.summary.unanswered", { n: summary.unanswered }) },
    { key: "contested", count: summary.contested, tone: "info", text: t("review.summary.contested", { n: summary.contested }) },
    { key: "answered", count: summary.answered, tone: "muted", text: t("review.summary.answered", { n: summary.answered }) },
  ];
  const outsideParts = [
    summary.claimedFixed > 0 ? t("review.summary.claimedFixed", { n: summary.claimedFixed }) : null,
    summary.fixed > 0 ? t("review.summary.fixed", { n: summary.fixed }) : null,
    summary.closed > 0 ? t("review.summary.closed", { n: summary.closed }) : null,
    summary.refuted > 0 ? t("review.summary.refuted", { n: summary.refuted }) : null,
  ].filter((part) => part !== null);

  return (
    <section data-testid="findings-summary" className="space-y-1.5 rounded-md border border-border/60 bg-card/40 px-2.5 py-2 text-xs">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-[13px] font-semibold tabular-nums">{t("review.summary.standing", { n: summary.standing })}</span>
        <span className="text-[11px] text-muted-foreground">{t("review.summary.standing.hint")}</span>
      </p>
      {summary.standing > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {standingParts.filter((part) => part.count > 0).map((part) => (
            <li key={part.key}>
              <Badge tone={part.tone} className="whitespace-normal px-1.5 text-[11px] tabular-nums">{part.text}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {summary.newInLastCheck > 0 ? (
        <p className="text-[11px] text-amber-300">{t("review.summary.new", { n: summary.newInLastCheck })}</p>
      ) : null}
      {outsideParts.length > 0 ? (
        <p className="text-[11px] text-muted-foreground">{t("review.summary.outside", { parts: outsideParts.join("; ") })}</p>
      ) : null}
    </section>
  );
}
