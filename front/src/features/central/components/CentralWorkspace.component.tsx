import * as React from "react";
import type { Card } from "@/api/types";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { BoardProject } from "@/features/board/api";
import { SdkChatView } from "@/features/board/components/SdkChatView";
import { AllProjectsAwaiting } from "@/features/central/components/AllProjectsAwaiting.component";
import { CentralPanel } from "@/features/central/components/CentralPanel.component";
import { DefinitionRequestSection } from "@/features/central/components/DefinitionRequestSection.component";
import { SentDefinitionRequestSection } from "@/features/central/components/SentDefinitionRequestSection.component";
import { useCentralPanel } from "@/features/central/hooks/useCentralPanel.hook";
import { useT } from "@/i18n";

export interface CentralPanelDrawer {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CentralWorkspace({ project, central, drawer }: { project: BoardProject; central: Card; drawer: CentralPanelDrawer | null }) {
  const t = useT();
  const { panelState, refreshPanel } = useCentralPanel(central);
  const [allProjectsShown, setAllProjectsShown] = React.useState(false);
  const panel = allProjectsShown ? (
    <AllProjectsAwaiting onBack={() => setAllProjectsShown(false)} />
  ) : (
    <CentralPanel
      panelState={panelState}
      projectId={project.id}
      requestsFromPeople={<DefinitionRequestSection central={central} />}
      sentRequests={<SentDefinitionRequestSection central={central} />}
      onShowAllProjects={() => setAllProjectsShown(true)}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">
        <SdkChatView
          cardId={central.id}
          ariaLabel={t("central.chatAria", { project: project.name })}
          onCentralPanelChanged={refreshPanel}
          onStatus={(connection) => {
            if (connection === "open") refreshPanel();
          }}
        />
      </div>
      {drawer === null ? (
        <aside aria-label={t("central.panel.title")} className="flex min-h-0 w-[22rem] shrink-0 flex-col border-l border-border/60 2xl:w-[25rem]">
          {panel}
        </aside>
      ) : (
        <Sheet open={drawer.open} onOpenChange={drawer.onOpenChange}>
          <SheetContent side="right" aria-describedby={undefined} className="max-w-none md:max-w-md">
            <SheetTitle className="shrink-0 border-b border-border/60 px-3 py-3 pr-10">{t("central.panel.title")}</SheetTitle>
            {panel}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
