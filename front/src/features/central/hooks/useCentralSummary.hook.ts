import { useQuery } from "@tanstack/react-query";
import { CENTRAL_SUMMARY_REFRESH_MS, centralSummaryKey } from "@/features/central/constants/centralQuery.constant";
import { centralService } from "@/features/central/services/central.service";

export function useCentralSummary(projectId: string): { openPendencies: number } {
  const summary = useQuery({
    queryKey: centralSummaryKey(projectId),
    queryFn: () => centralService.readSummary(projectId),
    refetchInterval: CENTRAL_SUMMARY_REFRESH_MS,
  });
  return { openPendencies: summary.data?.openPendencies ?? 0 };
}
