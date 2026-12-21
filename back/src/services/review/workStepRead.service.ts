import { logger } from "../../utils/logger.js";
import { effectiveAccountSlug, getCardWithProject } from "../board/registry.js";
import { transcriptDirFor } from "../maestro/cardSession.js";
import { InvalidDetailIdError, readAgentTimeline } from "../sdk/detail.js";
import { HISTORY_COMPACT_SIZE, readHistoryTail, type HistoryEvent } from "../sdk/history.js";
import { hasDriverSession, sdkManager } from "../sdk/manager.js";
import type { ToolUseEvent } from "../sdk/protocol.js";
import { getReview } from "./store.js";
import { workStepStore } from "./workStep.store.js";
import { workStepTrackerService } from "./workStepTracker.service.js";
import type { WorkStep, WorkStepStatus, WorkStepTimelineRead, WorkStepView } from "./workStep.types.js";

type StampedToolUse = ToolUseEvent & { at: number };

export const workStepReadService = {
  listView(steps: WorkStep[]): WorkStepView[] {
    return steps.map((step) => {
      const status = workStepReadService.deriveStatus(step);
      return status === "running" ? { ...step, ...workStepReadService.readLiveProgress(step), status } : { ...step, status };
    });
  },

  listRunningHelperCards(views: WorkStepView[]): string[] {
    return views.filter((view) => view.kind === "codeReview" && view.status === "running").map((view) => view.cardId);
  },

  deriveStatus(step: WorkStep): WorkStepStatus {
    if (step.endedAt !== undefined) return step.outcome ?? "interrupted";
    const trackedLive = workStepTrackerService.liveStep(step.cardId)?.stepId === step.id;
    return trackedLive && hasDriverSession(step.cardId) ? "running" : "interrupted";
  },

  readLiveProgress(step: WorkStep): Pick<WorkStepView, "actions" | "currentTool"> {
    const helper = sdkManager.readRunningCommandAgent(step.cardId);
    const isLiveHelperOfStep = helper !== undefined && step.kind === "codeReview" && helper.agentId === step.timelineId;
    if (isLiveHelperOfStep) {
      return { ...(helper.toolCount !== undefined ? { actions: helper.toolCount } : {}), ...(helper.currentTool ? { currentTool: helper.currentTool } : {}) };
    }
    const live = workStepTrackerService.liveStep(step.cardId);
    if (live?.stepId !== step.id) return {};
    return { actions: live.actions, ...(live.currentTool ? { currentTool: live.currentTool } : {}) };
  },

  async readTimeline(panelCardId: string, stepId: string): Promise<WorkStepTimelineRead> {
    const step = await workStepStore.readStep(stepId);
    if (!step || !(await workStepReadService.isShownOnPanel(step, panelCardId))) return { error: "not_found" };
    if (step.timelineId !== undefined) return await workStepReadService.readOwnTranscript(step, step.timelineId);
    return await workStepReadService.readMainThread(step);
  },

  async isShownOnPanel(step: WorkStep, panelCardId: string): Promise<boolean> {
    if (step.flow.kind === "analysis") return step.cardId === panelCardId;
    const review = await getReview(step.flow.reviewId);
    return review !== undefined && [review.cardId, review.reviewerCardId, review.hubCardId].includes(panelCardId);
  },

  async readOwnTranscript(step: WorkStep, timelineId: string): Promise<WorkStepTimelineRead> {
    const { card, project } = await getCardWithProject(step.cardId);
    try {
      return { timeline: await readAgentTimeline(transcriptDirFor(project, card, effectiveAccountSlug(card, project)), timelineId) };
    } catch (err) {
      if (err instanceof InvalidDetailIdError) throw err;
      logger.debug({ card: step.cardId, step: step.id, detail: (err as Error).message }, "work step timeline probe failed");
      return { error: "probe_failed" };
    }
  },

  async readMainThread(step: WorkStep): Promise<WorkStepTimelineRead> {
    const { events } = await readHistoryTail(step.cardId, HISTORY_COMPACT_SIZE);
    const start = workStepReadService.findWindowStart(events, step);
    const end = start === undefined ? undefined : workStepReadService.findWindowEnd(events, step, start);
    if (start === undefined || end === undefined) return { error: "timeline_unavailable" };
    const stepToolUses = events.slice(start, end).filter((event) => workStepReadService.isMainThreadToolUse(event));
    return { items: stepToolUses.map((event) => ({ kind: "tool", at: event.at, id: event.id, name: event.name, input: event.input })) };
  },

  findWindowStart(events: HistoryEvent[], step: WorkStep): number | undefined {
    if (step.openedByToolUseId !== undefined) return workStepReadService.findToolUse(events, step.openedByToolUseId, 0);
    const oldestKept = events.find((event) => event.at !== undefined)?.at;
    const windowKept = oldestKept !== undefined && oldestKept <= step.startedAt;
    if (!windowKept) return undefined;
    const firstInWindow = events.findIndex((event) => event.at !== undefined && event.at >= step.startedAt);
    return firstInWindow === -1 ? events.length : firstInWindow;
  },

  findWindowEnd(events: HistoryEvent[], step: WorkStep, start: number): number | undefined {
    if (step.endedByToolUse !== undefined) {
      const ending = workStepReadService.findToolUse(events, step.endedByToolUse.id, start);
      return ending !== undefined && step.endedByToolUse.inStep ? ending + 1 : ending;
    }
    const endedAt = step.endedAt;
    if (endedAt === undefined) return events.length;
    const firstAfter = events.findIndex((event, index) => index >= start && event.at !== undefined && event.at > endedAt);
    return firstAfter === -1 ? events.length : firstAfter;
  },

  findToolUse(events: HistoryEvent[], toolUseId: string, from: number): number | undefined {
    const found = events.findIndex((event, index) => index >= from && event.type === "tool_use" && event.id === toolUseId);
    return found === -1 ? undefined : found;
  },

  isMainThreadToolUse(event: HistoryEvent): event is StampedToolUse {
    return event.type === "tool_use" && event.at !== undefined && event.parentToolUseId === undefined;
  },
};
