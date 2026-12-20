import { chatClockText } from "@/features/board/lib/fleetChat";
import { useT } from "@/i18n";

export function RoundSeparator({ round, at }: { round: number; at: number }) {
  const t = useT();
  return (
    <div data-testid="review-agents-round" className="flex items-center gap-2 py-1.5 text-xs font-semibold text-foreground/80">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span className="rounded-full border border-border/70 bg-card/60 px-2.5 py-0.5">
        {t("review.agents.round", { round })}
        <span className="ml-1.5 font-normal text-muted-foreground">{chatClockText(at)}</span>
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}
