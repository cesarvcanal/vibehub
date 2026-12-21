import { post } from "@/lib/api";
import type { Card, CentralResponse } from "@/api/types";

export const centralService = {
  ensureCentral: (projectId: string): Promise<Card> =>
    post<CentralResponse>(`/projects/${encodeURIComponent(projectId)}/central`).then((response) => response.card),
};
