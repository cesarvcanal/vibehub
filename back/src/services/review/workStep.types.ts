export const WORK_STEP_KINDS = ["codeReview", "fixes", "simplify", "recheck", "delivery"] as const;
export type WorkStepKind = (typeof WORK_STEP_KINDS)[number];

export type WorkStepFlow = { kind: "review"; reviewId: string; side: "reviewer" | "author" } | { kind: "analysis" };

export interface WorkStep {
  id: string;
  cardId: string;
  flow: WorkStepFlow;
  round: number;
  kind: WorkStepKind;
  startedAt: number;
  endedAt?: number;
  outcome?: "done" | "failed";
  actions?: number;
  timelineId?: string;
  summary?: string;
}
