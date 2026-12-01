import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { AnalysisPreviousRound } from "@/api/types";
import { FindingCard, VERDICT_TONE } from "@/features/board/components/AnalysisPanel";
import { Markdown } from "@/features/board/components/ChatView";
import { newestRoundFirst, reportRound, roundCommits, roundTally } from "@/features/review/lib/analysisRounds";
import { useT } from "@/i18n";

export function AnalysisPreviousRounds({ rounds }: { rounds: AnalysisPreviousRound[] }) {
  const t = useT();
  if (rounds.length === 0) return null;
  return (
    <section aria-labelledby="analysis-previous-rounds" className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
      <h3 id="analysis-previous-rounds" className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        {t("analysis.round.previous")}
      </h3>
      {newestRoundFirst(rounds).map((round) => {
        const tally = roundTally(round);
        return (
          <details key={reportRound(round)} className="group rounded-md border border-border/60 bg-background/40 text-xs">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 px-2.5 py-1.5">
              <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
              <span className="font-medium">{t("analysis.round.label", { n: reportRound(round) })}</span>
              <Badge tone={VERDICT_TONE[round.verdict]}>{t(`analysis.verdict.${round.verdict}`)}</Badge>
              <span className="min-w-0 text-[11px] text-muted-foreground">
                {t("analysis.round.meta", {
                  commits: roundCommits(round),
                  fixed: t("analysis.count.fixed", { n: tally.fixed }),
                  open: t("analysis.round.open", { n: tally.open }),
                })}
              </span>
            </summary>
            <div className="flex min-w-0 flex-col gap-1.5 border-t border-border/60 p-2.5 [overflow-wrap:anywhere]">
              <div className="leading-relaxed text-foreground/90">
                <Markdown text={round.summary} />
              </div>
              {round.findings.map((finding) => <FindingCard key={finding.id} finding={finding} />)}
            </div>
          </details>
        );
      })}
    </section>
  );
}
