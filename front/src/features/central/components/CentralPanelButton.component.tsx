import { ListChecks } from "lucide-react";
import { useOpenPendencyCount } from "@/features/central/hooks/useOpenPendencyCount.hook";
import { useT } from "@/i18n";

export function CentralPanelButton({ centralId, onOpen }: { centralId: string; onOpen: () => void }) {
  const t = useT();
  const openPendencyCount = useOpenPendencyCount(centralId);

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t("central.panel.open", { n: openPendencyCount })}
      className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-border/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-9"
    >
      <ListChecks aria-hidden className="h-4 w-4 text-muted-foreground" />
      <span className="hidden sm:inline">{t("central.panel.title")}</span>
      {openPendencyCount > 0 ? (
        <span className="rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold tabular-nums leading-5 text-amber-950">{openPendencyCount}</span>
      ) : null}
    </button>
  );
}
