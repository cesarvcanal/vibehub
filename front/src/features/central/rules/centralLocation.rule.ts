import { readLocation, writeLocation } from "@/features/board/lib/board";

const CENTRAL_PARAM = "central";
const CENTRAL_REQUESTED = "1";

export const centralLocationRule = {
  toSearchParams(projectId: string): URLSearchParams {
    const params = writeLocation({ projectId, cardId: null });
    params.set(CENTRAL_PARAM, CENTRAL_REQUESTED);
    return params;
  },

  toHref(projectId: string): string {
    return `?${centralLocationRule.toSearchParams(projectId).toString()}`;
  },

  isCentralRequested(params: URLSearchParams): boolean {
    const { projectId, cardId } = readLocation(params);
    return projectId !== null && cardId === null && params.get(CENTRAL_PARAM) === CENTRAL_REQUESTED;
  },
};
