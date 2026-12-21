import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Card, CentralPendency, CentralPendencyReply } from "@/api/types";
import { boardApi, cardsKey } from "@/features/board/api";
import { centralPanelKey, centralSummaryKey } from "@/features/central/constants/centralQuery.constant";
import { centralPanelRule, type CentralTaskGroups } from "@/features/central/rules/centralPanel.rule";
import { centralService } from "@/features/central/services/central.service";

export interface PendencyAnswer extends CentralPendencyReply {
  pendencyId: string;
}

export interface CentralPanelReady {
  status: "ready";
  openPendencies: CentralPendency[];
  taskGroups: CentralTaskGroups;
  openableCardIds: ReadonlySet<string>;
  sendingAnswer: PendencyAnswer | null;
  failedAnswer: (PendencyAnswer & { error: unknown }) | null;
  answerPendency: (answer: PendencyAnswer) => void;
}

export type CentralPanelState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | CentralPanelReady;

export function useCentralPanel(central: Pick<Card, "id" | "projectId">): { panelState: CentralPanelState; refreshPanel: () => void } {
  const queryClient = useQueryClient();
  const panel = useQuery({ queryKey: centralPanelKey(central.id), queryFn: () => centralService.readPanel(central.id) });
  const projectCards = useQuery({ queryKey: cardsKey(central.projectId), queryFn: () => boardApi.listCards(central.projectId) });
  const reloadPanel = () => {
    void queryClient.invalidateQueries({ queryKey: centralSummaryKey(central.projectId) });
    return queryClient.invalidateQueries({ queryKey: centralPanelKey(central.id) });
  };
  const refreshPanel = () => void reloadPanel();
  const answer = useMutation({
    mutationFn: ({ pendencyId, ...reply }: PendencyAnswer) => centralService.answerPendency(central.id, pendencyId, reply),
    onSettled: reloadPanel,
  });

  if (panel.isError) return { panelState: { status: "failed", error: panel.error, retry: () => void panel.refetch() }, refreshPanel };
  if (panel.data === undefined) return { panelState: { status: "loading" }, refreshPanel };
  return {
    refreshPanel,
    panelState: {
      status: "ready",
      openPendencies: centralPanelRule.listOpenPendencies(panel.data.pendencies),
      taskGroups: centralPanelRule.groupTasks(panel.data.tasks),
      openableCardIds: new Set((projectCards.data ?? []).map((card) => card.id)),
      sendingAnswer: answer.isPending ? answer.variables : null,
      failedAnswer: answer.isError ? { ...answer.variables, error: answer.error } : null,
      answerPendency: answer.mutate,
    },
  };
}
