import { get } from "@/lib/api";
import type { WorkStepTimelineResponse } from "@/api/types";

export const workStepsService = {
  readTimeline(cardId: string, stepId: string): Promise<WorkStepTimelineResponse> {
    return get<WorkStepTimelineResponse>(`/cards/${encodeURIComponent(cardId)}/work-steps/${encodeURIComponent(stepId)}/timeline`);
  },
};
