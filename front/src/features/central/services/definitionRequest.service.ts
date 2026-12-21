import { del, get, post, put } from "@/lib/api";
import type {
  CardDefinitionRequests, CentralPendencyReply, DefinitionRequest, DefinitionRequestResponse, ProjectDecider, ProjectDefinitionRequest,
  ProjectDefinitionRequests, SentDefinitionRequests,
} from "@/api/types";

export const definitionRequestService = {
  cardRequestsPath: (cardId: string): string => `/cards/${encodeURIComponent(cardId)}/definition-requests`,

  projectRequestsPath: (projectId: string): string => `/projects/${encodeURIComponent(projectId)}/definition-requests`,

  deciderPath: (projectId: string): string => `/projects/${encodeURIComponent(projectId)}/decider`,

  listRequestsOfCard: (cardId: string): Promise<CardDefinitionRequests> =>
    get<CardDefinitionRequests>(definitionRequestService.cardRequestsPath(cardId)),

  answerRequestOnCard: (cardId: string, requestId: string, reply: CentralPendencyReply): Promise<DefinitionRequest> =>
    post<DefinitionRequestResponse>(
      `${definitionRequestService.cardRequestsPath(cardId)}/${encodeURIComponent(requestId)}/answer`, reply,
    ).then((response) => response.request),

  sendDraft: (cardId: string, requestId: string): Promise<DefinitionRequest> =>
    post<DefinitionRequestResponse>(`${definitionRequestService.cardRequestsPath(cardId)}/${encodeURIComponent(requestId)}/send`).then(
      (response) => response.request,
    ),

  discardDraft: (cardId: string, requestId: string): Promise<{ ok: true }> =>
    del<{ ok: true }>(`${definitionRequestService.cardRequestsPath(cardId)}/${encodeURIComponent(requestId)}`),

  deliverAnswer: (cardId: string, requestId: string): Promise<DefinitionRequest> =>
    post<DefinitionRequestResponse>(`${definitionRequestService.cardRequestsPath(cardId)}/${encodeURIComponent(requestId)}/deliver`).then(
      (response) => response.request,
    ),

  listRequestsOfProject: (projectId: string): Promise<ProjectDefinitionRequests> =>
    get<ProjectDefinitionRequests>(definitionRequestService.projectRequestsPath(projectId)),

  listSentRequests: (projectId: string): Promise<ProjectDefinitionRequest[]> =>
    get<SentDefinitionRequests>(`${definitionRequestService.projectRequestsPath(projectId)}/sent`).then((response) => response.requests),

  answerRequest: (projectId: string, requestId: string, reply: CentralPendencyReply): Promise<DefinitionRequest> =>
    post<DefinitionRequestResponse>(
      `${definitionRequestService.projectRequestsPath(projectId)}/${encodeURIComponent(requestId)}/answer`, reply,
    ).then((response) => response.request),

  readDecider: (projectId: string): Promise<ProjectDecider> => get<ProjectDecider>(definitionRequestService.deciderPath(projectId)),

  setDecider: (projectId: string, userId: string | null): Promise<ProjectDecider> =>
    put<ProjectDecider>(definitionRequestService.deciderPath(projectId), { userId }),
};
