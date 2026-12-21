import { useQuery } from "@tanstack/react-query";
import { centralPanelKey } from "@/features/central/constants/centralQuery.constant";
import { centralPanelRule } from "@/features/central/rules/centralPanel.rule";
import { centralService } from "@/features/central/services/central.service";

export function useOpenPendencyCount(centralId: string): number {
  const openPendencyCount = useQuery({
    queryKey: centralPanelKey(centralId),
    queryFn: () => centralService.readPanel(centralId),
    select: (panel) => centralPanelRule.listOpenPendencies(panel.pendencies).length,
  });
  return openPendencyCount.data ?? 0;
}
