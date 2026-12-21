export const CENTRAL_PANELS_KEY = ["central-panel"] as const;
export const centralPanelKey = (centralId: string) => [...CENTRAL_PANELS_KEY, centralId] as const;
export const CENTRAL_SUMMARIES_KEY = ["central-summary"] as const;
export const centralSummaryKey = (projectId: string) => [...CENTRAL_SUMMARIES_KEY, projectId] as const;
export const AWAITING_ANSWERS_KEY = ["awaiting-answers"] as const;
export const CENTRAL_SUMMARY_REFRESH_MS = 5_000;
export const THREE_COLUMNS_QUERY = "(min-width: 1280px)";
