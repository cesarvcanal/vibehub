import type { ReactNode } from "react";
import { Menu, Pin } from "lucide-react";
import type { BoardProject } from "@/features/board/api";
import { useT } from "@/i18n";

export function CentralFrame({
  project, onOpenMenu, headerAction, children,
}: {
  project: BoardProject;
  onOpenMenu: () => void;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();

  return (
    <section aria-labelledby="central-title" className="panel flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label={t("board.openMenu")}
          title={t("board.projectsButton")}
          className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>
        <Pin className="hidden h-4 w-4 shrink-0 text-primary lg:block" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h1 id="central-title" className="break-words text-sm font-semibold">
            {t("central.title", { project: project.name })}
          </h1>
          <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("central.subtitle")}</p>
        </div>
        {headerAction}
      </header>
      {children}
    </section>
  );
}
