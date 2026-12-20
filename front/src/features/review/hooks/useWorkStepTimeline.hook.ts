import { useQuery } from "@tanstack/react-query";
import type { WorkStepView } from "@/api/types";
import { AGENT_POLL_MS } from "@/features/board/components/SdkDetail";
import { workStepsService } from "@/features/review/services/workSteps.service";

const TIMELINE_UNAVAILABLE = "timeline_unavailable";

function isTimelineUnavailable(error: unknown): boolean {
  const body = (error as { response?: { data?: { error?: unknown } } } | null)?.response?.data;
  return body?.error === TIMELINE_UNAVAILABLE;
}

export function useWorkStepTimeline(cardId: string, step: WorkStepView) {
  const query = useQuery({
    queryKey: ["work-step-timeline", cardId, step.id],
    queryFn: () => workStepsService.readTimeline(cardId, step.id),
    refetchInterval: step.status === "running" ? AGENT_POLL_MS : false,
    retry: false,
  });
  return { query, unavailable: query.isError && isTimelineUnavailable(query.error) };
}
