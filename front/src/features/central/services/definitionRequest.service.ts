import { del, get, post, put } from "@/lib/api";
import type {
  CardDefinitionRequests, DefinitionDraftCards, DefinitionRequest, DefinitionRequestResponse, ProjectDecider, ProjectDefinitionRequests,
} from "@/api/types";

export const definitionRequestService = {
  cardRequestsPath: (cardId: string): string => `/cards/${encodeURIComponent(cardId)}/definition-requests`,

  projectRequestsPath: (projectId: string): string => `/projects/${encodeURIComponent(projectId)}/definition-requests`,

  deciderPath: (projectId: string): string => `/projects/${encodeURIComponent(projectId)}/decider`,

  listRequestsOfCard: (cardId: string): Promise<DefinitionRequest[]> =>
    get<CardDefinitionRequests>(definitionRequestService.cardRequestsPath(cardId)).then((response) => response.requests),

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

  listCardIdsWithDraft: (): Promise<string[]> =>
    get<DefinitionDraftCards>("/me/definition-requests/drafts").then((response) => response.cardIds),

  listRequestsOfProject: (projectId: string): Promise<ProjectDefinitionRequests> =>
    get<ProjectDefinitionRequests>(definitionRequestService.projectRequestsPath(projectId)),

  answerRequest: (projectId: string, requestId: string, answer: string): Promise<DefinitionRequest> =>
    post<DefinitionRequestResponse>(
      `${definitionRequestService.projectRequestsPath(projectId)}/${encodeURIComponent(requestId)}/answer`, { answer },
    ).then((response) => response.request),

  readDecider: (projectId: string): Promise<ProjectDecider> => get<ProjectDecider>(definitionRequestService.deciderPath(projectId)),

  setDecider: (projectId: string, userId: string | null): Promise<ProjectDecider> =>
    put<ProjectDecider>(definitionRequestService.deciderPath(projectId), { userId }),
};
