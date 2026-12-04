import { useT } from "@/i18n";

export function AnalysisRoundDivider({ round }: { round: number }) {
  const t = useT();
  const label = t("analysis.round.label", { n: round });
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-2 py-1.5 text-xs font-semibold text-foreground/80">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span aria-hidden className="rounded-full border border-border/70 bg-card/60 px-2.5 py-0.5">{label}</span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}
