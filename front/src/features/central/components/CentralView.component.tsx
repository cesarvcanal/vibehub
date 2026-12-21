import { Loader2, Menu, Pin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import type { BoardProject } from "@/features/board/api";
import { SdkChatView } from "@/features/board/components/SdkChatView";
import { useCentral, type CentralState } from "@/features/central/hooks/useCentral.hook";
import { useT } from "@/i18n";

export function CentralView({ project, onOpenMenu }: { project: BoardProject; onOpenMenu: () => void }) {
  const t = useT();
  const centralState = useCentral(project.id);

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
      </header>
      <CentralBody centralState={centralState} projectName={project.name} />
    </section>
  );
}

function CentralBody({ centralState, projectName }: { centralState: CentralState; projectName: string }) {
  const t = useT();

  if (centralState.status === "loading") {
    return (
      <div role="status" aria-label={t("central.loading")} className="flex flex-1 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (centralState.status === "failed") {
    return (
      <div role="alert" className="space-y-2 px-4 py-6 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">{t("central.loadError")}</p>
        <p className="break-words">{apiErrorMessage(centralState.error)}</p>
        <Button size="sm" variant="outline" onClick={centralState.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  if (centralState.status === "chatUnavailable") {
    return (
      <p role="alert" className="break-words px-4 py-6 text-sm leading-relaxed text-muted-foreground">
        {t("central.chatUnavailable")}
      </p>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">
      <SdkChatView cardId={centralState.central.id} ariaLabel={t("central.chatAria", { project: projectName })} />
    </div>
  );
}
