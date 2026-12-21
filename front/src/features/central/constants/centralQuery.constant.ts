export const centralPanelKey = (centralId: string) => ["central-panel", centralId] as const;
export const centralSummaryKey = (projectId: string) => ["central-summary", projectId] as const;
export const CENTRAL_SUMMARY_REFRESH_MS = 5_000;
export const THREE_COLUMNS_QUERY = "(min-width: 1280px)";
