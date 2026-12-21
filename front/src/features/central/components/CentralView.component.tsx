import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/useMediaQuery.hook";
import { apiErrorMessage } from "@/lib/apiError";
import type { BoardProject } from "@/features/board/api";
import { CentralFrame } from "@/features/central/components/CentralFrame.component";
import { CentralPanelButton } from "@/features/central/components/CentralPanelButton.component";
import { CentralWorkspace } from "@/features/central/components/CentralWorkspace.component";
import { THREE_COLUMNS_QUERY } from "@/features/central/constants/centralQuery.constant";
import { useCentral, type CentralState } from "@/features/central/hooks/useCentral.hook";
import { useT } from "@/i18n";

export function CentralView({ project, onOpenMenu }: { project: BoardProject; onOpenMenu: () => void }) {
  const centralState = useCentral(project.id);
  const fitsThreeColumns = useMediaQuery(THREE_COLUMNS_QUERY);
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const panelInDrawer = !fitsThreeColumns;

  return (
    <CentralFrame
      project={project}
      onOpenMenu={onOpenMenu}
      headerAction={
        centralState.status === "ready" && panelInDrawer ? (
          <CentralPanelButton centralId={centralState.central.id} onOpen={() => setDrawerOpen(true)} />
        ) : null
      }
    >
      {centralState.status === "ready" ? (
        <CentralWorkspace
          project={project}
          central={centralState.central}
          drawer={panelInDrawer ? { open: drawerOpen, onOpenChange: setDrawerOpen } : null}
        />
      ) : (
        <CentralUnavailable centralState={centralState} />
      )}
    </CentralFrame>
  );
}

function CentralUnavailable({ centralState }: { centralState: Exclude<CentralState, { status: "ready" }> }) {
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
  return (
    <p role="alert" className="break-words px-4 py-6 text-sm leading-relaxed text-muted-foreground">
      {t("central.chatUnavailable")}
    </p>
  );
}
