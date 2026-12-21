import { get, post } from "@/lib/api";
import type { Card, CentralPanel, CentralPendency, CentralPendencyAnswerResponse, CentralPendencyReply, CentralResponse, CentralSummary } from "@/api/types";

export const centralService = {
  ensureCentral: (projectId: string): Promise<Card> =>
    post<CentralResponse>(`/projects/${encodeURIComponent(projectId)}/central`).then((response) => response.card),

  readSummary: (projectId: string): Promise<CentralSummary> =>
    get<CentralSummary>(`/projects/${encodeURIComponent(projectId)}/central/summary`),

  readPanel: (centralId: string): Promise<CentralPanel> =>
    get<CentralPanel>(`/cards/${encodeURIComponent(centralId)}/central/panel`),

  answerPendency: (centralId: string, pendencyId: string, reply: CentralPendencyReply): Promise<CentralPendency> =>
    post<CentralPendencyAnswerResponse>(
      `/cards/${encodeURIComponent(centralId)}/central/pendencies/${encodeURIComponent(pendencyId)}/answer`, reply,
    ).then((response) => response.pendency),
};
