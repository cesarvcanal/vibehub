import { ANALYSIS_DIMENSIONS } from "@/api/types";
import { ToneAvatar } from "@/features/board/components/FleetChat";
import { TypingDots } from "@/features/board/components/PeerTypingIndicator";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

const SUMMARY_LINE_WIDTHS = ["w-11/12", "w-4/5", "w-3/5"] as const;

export function AnalysisReportPending() {
  const t = useT();
  const title = t("analysis.panel.pending.title");
  return (
    <section role="status" aria-label={title} className="flex min-w-0 flex-col gap-4 pt-2">
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2 text-sm font-semibold">
          <TypingDots />
          {title}
        </p>
        <p className="max-w-[52ch] text-xs leading-relaxed text-muted-foreground">{t("analysis.panel.pending.body")}</p>
      </div>
      <DimensionTiles showNames />
    </section>
  );
}

export function AnalysisReportLoading() {
  const t = useT();
  return (
    <section role="status" aria-label={t("analysis.panel.loading")} className="flex min-w-0 flex-col gap-3">
      <div aria-hidden="true" className="flex flex-col gap-1.5">
        {SUMMARY_LINE_WIDTHS.map((width) => (
          <span key={width} className={cn("h-2.5 animate-pulse rounded-full bg-muted-foreground/25 motion-reduce:animate-none", width)} />
        ))}
      </div>
      <DimensionTiles showNames={false} />
    </section>
  );
}

function DimensionTiles({ showNames }: { showNames: boolean }) {
  const t = useT();
  return (
    <ul aria-hidden={!showNames} className="grid grid-cols-2 gap-1.5">
      {ANALYSIS_DIMENSIONS.map((dimension, index) => (
        <li key={dimension} className="flex items-center gap-2 rounded-md border border-border/60 bg-background/40 px-2 py-1.5">
          <ToneAvatar
            tone={dimension}
            isVerification={false}
            className={cn("h-6 w-6", !showNames && "opacity-40")}
            gatherIndex={showNames ? index : undefined}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            {showNames ? (
              <span className="text-xs font-medium">{t(`analysis.dimension.${dimension}`)}</span>
            ) : (
              <span className="h-2.5 w-20 max-w-full animate-pulse rounded-full bg-muted-foreground/25 motion-reduce:animate-none" />
            )}
            <span className="h-2 w-12 animate-pulse rounded-full bg-muted-foreground/20 motion-reduce:animate-none" />
          </span>
        </li>
      ))}
    </ul>
  );
}
