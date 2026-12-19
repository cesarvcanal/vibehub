import { logger } from "../../utils/logger.js";
import { InvalidDetailIdError, readAgentTimeline } from "../sdk/detail.js";
import { HISTORY_COMPACT_SIZE, readHistoryTail, type HistoryEvent } from "../sdk/history.js";
import { hasDriverSession, sdkManager } from "../sdk/manager.js";
import type { ToolUseEvent } from "../sdk/protocol.js";
import { getReview } from "./store.js";
import { workStepStore } from "./workStep.store.js";
import { workStepTracker } from "./workStepTracker.service.js";
import type { WorkStep, WorkStepStatus, WorkStepTimelineRead, WorkStepView } from "./workStep.types.js";

type StampedToolUse = ToolUseEvent & { at: number };

export const workStepRead = {
  listView(steps: WorkStep[]): WorkStepView[] {
    return steps.map((step) => {
      const status = workStepRead.deriveStatus(step);
      return status === "running" ? { ...step, ...workStepRead.readLiveProgress(step), status } : { ...step, status };
    });
  },

  deriveStatus(step: WorkStep): WorkStepStatus {
    if (step.endedAt !== undefined) return step.outcome ?? "interrupted";
    const trackedLive = workStepTracker.liveStep(step.cardId)?.stepId === step.id;
    return trackedLive && hasDriverSession(step.cardId) ? "running" : "interrupted";
  },

  readLiveProgress(step: WorkStep): Pick<WorkStepView, "actions" | "currentTool"> {
    const helper = sdkManager.readRunningCommandAgent(step.cardId);
    const isLiveHelperOfStep = helper !== undefined && step.kind === "codeReview" && helper.agentId === step.timelineId;
    if (isLiveHelperOfStep) {
      return { ...(helper.toolCount !== undefined ? { actions: helper.toolCount } : {}), ...(helper.currentTool ? { currentTool: helper.currentTool } : {}) };
    }
    const live = workStepTracker.liveStep(step.cardId);
    if (live?.stepId !== step.id) return {};
    return { actions: live.actions, ...(live.currentTool ? { currentTool: live.currentTool } : {}) };
  },

  async readTimeline(panelCardId: string, stepId: string): Promise<WorkStepTimelineRead> {
    const step = await workStepStore.readStep(stepId);
    if (!step || !(await workStepRead.isShownOnPanel(step, panelCardId))) return { error: "not_found" };
    if (step.timelineId !== undefined) return await workStepRead.readOwnTranscript(step, step.timelineId);
    return await workStepRead.readMainThread(step);
  },

  async isShownOnPanel(step: WorkStep, panelCardId: string): Promise<boolean> {
    if (step.flow.kind === "analysis") return step.cardId === panelCardId;
    const review = await getReview(step.flow.reviewId);
    return review !== undefined && [review.cardId, review.reviewerCardId, review.hubCardId].includes(panelCardId);
  },

  async readOwnTranscript(step: WorkStep, timelineId: string): Promise<WorkStepTimelineRead> {
    const transcriptDir = sdkManager.readLiveTranscriptDir(step.cardId);
    if (transcriptDir === undefined) return { error: "timeline_unavailable" };
    try {
      return { timeline: await readAgentTimeline(transcriptDir, timelineId) };
    } catch (err) {
      if (err instanceof InvalidDetailIdError) throw err;
      logger.debug({ card: step.cardId, step: step.id, detail: (err as Error).message }, "work step timeline probe failed");
      return { error: "probe_failed" };
    }
  },

  async readMainThread(step: WorkStep): Promise<WorkStepTimelineRead> {
    const { events } = await readHistoryTail(step.cardId, HISTORY_COMPACT_SIZE);
    const oldestKept = events.find((event) => event.at !== undefined)?.at;
    const windowKept = oldestKept !== undefined && oldestKept <= step.startedAt;
    if (!windowKept) return { error: "timeline_unavailable" };
    const nextStepOpenedAtEnd = step.endedAt !== undefined && await workStepRead.isCutByNextStep(step, step.endedAt);
    const isInWindow = (at: number): boolean => {
      if (at < step.startedAt) return false;
      if (step.endedAt === undefined) return true;
      return nextStepOpenedAtEnd ? at < step.endedAt : at <= step.endedAt;
    };
    const stepToolUses = events.filter((event): event is StampedToolUse => workStepRead.isMainThreadToolUse(event) && isInWindow(event.at));
    return { items: stepToolUses.map((event) => ({ kind: "tool", at: event.at, id: event.id, name: event.name, input: event.input })) };
  },

  async isCutByNextStep(step: WorkStep, endedAt: number): Promise<boolean> {
    const flowSteps = step.flow.kind === "analysis" ? await workStepStore.listForAnalysis(step.cardId) : await workStepStore.listForReview(step.flow.reviewId);
    return flowSteps.some((other) => other.cardId === step.cardId && other.id !== step.id && other.startedAt === endedAt);
  },

  isMainThreadToolUse(event: HistoryEvent): event is StampedToolUse {
    return event.type === "tool_use" && event.at !== undefined && event.parentToolUseId === undefined;
  },
};
