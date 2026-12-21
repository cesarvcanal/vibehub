import { Pin } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { useCentralSummary } from "@/features/central/hooks/useCentralSummary.hook";
import { centralLocationRule } from "@/features/central/rules/centralLocation.rule";
import { useT } from "@/i18n";

export function CentralEntry({ projectId, active, onOpen }: { projectId: string; active: boolean; onOpen: () => void }) {
  const t = useT();
  const { openPendencies } = useCentralSummary(projectId);
  return (
    <div className="shrink-0 border-b border-border/60 p-1.5">
      <a
        href={centralLocationRule.toHref(projectId)}
        aria-current={active ? "page" : undefined}
        onClick={(event) => {
          if (isNewTabClick(event)) return;
          event.preventDefault();
          onOpen();
        }}
        className={cn(
          "flex min-h-11 items-center gap-2 rounded px-2 py-1.5 text-sm font-medium transition-colors lg:min-h-0",
          "hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          active ? "bg-accent text-foreground" : "text-foreground/90",
        )}
      >
        <Pin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t("central.entry")}</span>
          {openPendencies > 0 ? (
            <span className="truncate text-[11px] font-normal leading-snug text-amber-500">{t("central.entry.pendencies", { n: openPendencies })}</span>
          ) : null}
        </span>
      </a>
    </div>
  );
}
