import type { AgentTimeline, TimelineItem } from "../sdk/detail.js";
import type { CommandAgentTool } from "../sdk/protocol.js";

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
  openedByToolUseId?: string;
  endedByToolUse?: WorkStepEndingToolUse;
}

export interface WorkStepEndingToolUse {
  id: string;
  inStep: boolean;
}

export type WorkStepStatus = "running" | "done" | "failed" | "interrupted";

export type WorkStepView = WorkStep & { status: WorkStepStatus; currentTool?: CommandAgentTool };

export type WorkStepTimelineRead =
  | { timeline: AgentTimeline }
  | { items: TimelineItem[] }
  | { error: "not_found" | "timeline_unavailable" | "probe_failed" };
