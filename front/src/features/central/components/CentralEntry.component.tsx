import { MessagesSquare } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { useCentralSummary } from "@/features/central/hooks/useCentralSummary.hook";
import { centralLocationRule } from "@/features/central/rules/centralLocation.rule";
import { useT } from "@/i18n";

export function CentralEntry({ projectId, active, onOpen }: { projectId: string; active: boolean; onOpen: () => void }) {
  const t = useT();
  const { openPendencies } = useCentralSummary(projectId);
  const pendenciesLabel = openPendencies > 0 ? t("central.entry.pendencies", { n: openPendencies }) : null;
  return (
    <div className="shrink-0 border-b border-border/60 p-1.5">
      <a
        href={centralLocationRule.toHref(projectId)}
        aria-current={active ? "page" : undefined}
        aria-label={pendenciesLabel === null ? t("central.entry") : t("central.entry.withPendencies", { pendencies: pendenciesLabel })}
        onClick={(event) => {
          if (isNewTabClick(event)) return;
          event.preventDefault();
          onOpen();
        }}
        className={cn(
          "flex min-h-11 items-center gap-2.5 rounded px-2 py-1.5 transition-colors",
          "hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          active && "bg-accent",
        )}
      >
        <span
          data-testid="central-avatar"
          aria-hidden="true"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary"
        >
          <MessagesSquare className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium leading-snug text-foreground">{t("central.entry")}</span>
          <span className="block truncate pt-px text-[11px] leading-snug text-muted-foreground">{t("central.entryHint")}</span>
        </span>
        {pendenciesLabel === null ? null : (
          <span
            data-testid="central-pendencies"
            title={pendenciesLabel}
            className="shrink-0 rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold tabular-nums leading-5 text-amber-950"
          >
            {openPendencies}
          </span>
        )}
      </a>
    </div>
  );
}
