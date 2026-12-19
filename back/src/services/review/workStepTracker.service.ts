import * as registry from "../board/registry.js";
import { PROGRESS_INPUT_FIELDS_MAX, PROGRESS_INPUT_TEXT_MAX } from "../sdk/detail.js";
import type { CommandAgentTool, DriverEvent, ToolUseEvent } from "../sdk/protocol.js";
import type { AgentTaskEvent } from "../sdk/toolResult.js";
import { reportRound, type AnalysisReport } from "./analysisModel.js";
import { getAnalysis } from "./analysisStore.js";
import { listReviewsForCards, newest, reviewByReviewerCard } from "./store.js";
import { workStepStore } from "./workStep.store.js";
import type { WorkStepFlow, WorkStepKind } from "./workStep.types.js";

export interface LiveWorkStep {
  stepId: string;
  actions: number;
  currentTool?: CommandAgentTool;
}

interface TrackedStep extends LiveWorkStep {
  kind: WorkStepKind;
  flow: WorkStepFlow;
  round: number;
  timelineId?: string;
  closingToolUseId?: string;
}

interface CardFlow {
  flow: WorkStepFlow;
  round: number;
}

type ObservedEvent = DriverEvent | AgentTaskEvent;

const CODE_REVIEW_COMMAND = "/code-review";
const CODE_REVIEW_HELPER_PARENT_PREFIX = "forked-command-";
const SIMPLIFY_SKILL = "simplify";
const SUBAGENT_TOOL = "Agent";
const DELIVER_TOOL = "mcp__vibehub__vibehub_deliver";
const REVIEW_RESPOND_TOOL = "mcp__vibehub__vibehub_review_respond";
const OBSERVED_EVENT_TYPES = new Set(["command_agent", "tool_use", "agent_task", "tool_result", "result"]);

const liveSteps = new Map<string, TrackedStep>();
const cardQueues = new Map<string, Promise<void>>();
const viewedAt = new Map<string, number>();

export const workStepTracker = {
  observeEvent(cardId: string, event: ObservedEvent): Promise<void> {
    if (!OBSERVED_EVENT_TYPES.has(event.type)) return Promise.resolve();
    const previous = cardQueues.get(cardId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => workStepTracker.applyEvent(cardId, event));
    cardQueues.set(cardId, next);
    return next;
  },

  liveStep(cardId: string): LiveWorkStep | undefined {
    const tracked = liveSteps.get(cardId);
    if (!tracked) return undefined;
    return { stepId: tracked.stepId, actions: tracked.actions, ...(tracked.currentTool ? { currentTool: tracked.currentTool } : {}) };
  },

  markViewed(cardIds: string[]): void {
    const now = Date.now();
    for (const cardId of cardIds) viewedAt.set(cardId, now);
  },

  lastViewedAt(cardId: string): number | undefined {
    return viewedAt.get(cardId);
  },

  async applyEvent(cardId: string, event: ObservedEvent): Promise<void> {
    const tracked = liveSteps.get(cardId);
    if (event.type === "command_agent") {
      if (event.status === "running") {
        if (event.description.startsWith(CODE_REVIEW_COMMAND)) await workStepTracker.startStep(cardId, "codeReview", { timelineId: event.agentId });
        return;
      }
      if (tracked?.kind !== "codeReview" || tracked.timelineId !== event.agentId) return;
      const completed = event.status === "completed";
      await workStepTracker.endStep(cardId, tracked, completed ? "done" : "failed", event.toolCount);
      if (completed && tracked.flow.kind === "analysis") await workStepTracker.startStep(cardId, "fixes", {}, tracked);
      return;
    }
    if (event.type === "tool_use") {
      await workStepTracker.observeToolUse(cardId, event);
      return;
    }
    if (!tracked) return;
    const subagentEnded = event.type === "agent_task" && tracked.kind === "recheck" && event.toolUseId === tracked.timelineId && event.status !== "running";
    if (subagentEnded) {
      await workStepTracker.endStep(cardId, tracked, event.status === "completed" ? "done" : "failed", tracked.actions);
      return;
    }
    const closingToolAnswered = event.type === "tool_result" && tracked.closingToolUseId !== undefined && event.id === tracked.closingToolUseId;
    const turnEndedOnMainThread = event.type === "result" && workStepTracker.isMainThreadStep(tracked);
    if (closingToolAnswered || turnEndedOnMainThread) await workStepTracker.endStep(cardId, tracked, "done", tracked.actions);
  },

  async observeToolUse(cardId: string, event: ToolUseEvent): Promise<void> {
    const tracked = liveSteps.get(cardId);
    if (event.parentToolUseId !== undefined) {
      const isLateCodeReviewHelperAction = event.parentToolUseId.startsWith(CODE_REVIEW_HELPER_PARENT_PREFIX);
      if (tracked && !isLateCodeReviewHelperAction) tracked.actions += 1;
      return;
    }
    const calledSkill = (event.input as { skill?: unknown } | null)?.skill;
    if (event.name === "Skill" && calledSkill === SIMPLIFY_SKILL) {
      await workStepTracker.replaceStep(cardId, tracked, "simplify");
      return;
    }
    if (event.name === SUBAGENT_TOOL || event.name === DELIVER_TOOL) {
      const analysisRound = await workStepTracker.readAnalysisRound(cardId, tracked);
      if (analysisRound !== undefined && event.name === DELIVER_TOOL) {
        await workStepTracker.replaceStep(cardId, tracked, "delivery", { closingToolUseId: event.id });
        return;
      }
      if (analysisRound !== undefined && await workStepTracker.simplifiedInRound(cardId, analysisRound)) {
        await workStepTracker.replaceStep(cardId, tracked, "recheck", { timelineId: event.id });
        return;
      }
    }
    const current = tracked ?? await workStepTracker.startAuthorFixes(cardId);
    if (!current || !workStepTracker.isMainThreadStep(current)) return;
    current.actions += 1;
    current.currentTool = workStepTracker.summarizeTool(event);
    if (event.name === REVIEW_RESPOND_TOOL && current.flow.kind === "review" && current.flow.side === "author") {
      await workStepTracker.endStep(cardId, current, "done", current.actions);
    }
  },

  async startAuthorFixes(cardId: string): Promise<TrackedStep | undefined> {
    const cardFlow = await workStepTracker.readCardFlow(cardId);
    if (cardFlow?.flow.kind !== "review" || cardFlow.flow.side !== "author") return undefined;
    return await workStepTracker.startStep(cardId, "fixes", {}, cardFlow);
  },

  async replaceStep(cardId: string, tracked: TrackedStep | undefined, kind: WorkStepKind, links: Pick<TrackedStep, "timelineId" | "closingToolUseId"> = {}): Promise<void> {
    if (tracked) await workStepTracker.endStep(cardId, tracked, "done", tracked.actions);
    await workStepTracker.startStep(cardId, kind, links);
  },

  async startStep(
    cardId: string,
    kind: WorkStepKind,
    links: Pick<TrackedStep, "timelineId" | "closingToolUseId"> = {},
    knownFlow?: CardFlow,
  ): Promise<TrackedStep | undefined> {
    const cardFlow = knownFlow ?? await workStepTracker.readCardFlow(cardId);
    if (!cardFlow) return undefined;
    const saved = await workStepStore.startStep({
      cardId, flow: cardFlow.flow, round: cardFlow.round, kind, startedAt: Date.now(), ...(links.timelineId ? { timelineId: links.timelineId } : {}),
    });
    const tracked: TrackedStep = { stepId: saved.id, actions: 0, kind, flow: cardFlow.flow, round: cardFlow.round, ...links };
    liveSteps.set(cardId, tracked);
    return tracked;
  },

  async endStep(cardId: string, tracked: TrackedStep, outcome: "done" | "failed", actions: number | undefined): Promise<void> {
    if (liveSteps.get(cardId) === tracked) liveSteps.delete(cardId);
    await workStepStore.endStep(tracked.stepId, { outcome, endedAt: Date.now(), ...(actions !== undefined ? { actions } : {}) });
  },

  isMainThreadStep(tracked: TrackedStep): boolean {
    return tracked.timelineId === undefined;
  },

  async readAnalysisRound(cardId: string, tracked: TrackedStep | undefined): Promise<number | undefined> {
    const cardFlow = tracked ?? await workStepTracker.readCardFlow(cardId);
    return cardFlow?.flow.kind === "analysis" ? cardFlow.round : undefined;
  },

  async simplifiedInRound(cardId: string, round: number): Promise<boolean> {
    return (await workStepStore.listForAnalysis(cardId)).some((step) => step.kind === "simplify" && step.round === round);
  },

  async readCardFlow(cardId: string): Promise<CardFlow | undefined> {
    const card = await registry.getCard(cardId);
    if (!card) return undefined;
    if (card.reviewOf !== undefined) {
      const review = await reviewByReviewerCard(cardId);
      return review && { flow: { kind: "review", reviewId: review.id, side: "reviewer" }, round: review.round };
    }
    if (card.pushBranch !== undefined) return { flow: { kind: "analysis" }, round: workStepTracker.analysisStepRound(await getAnalysis(cardId)) };
    const fixingReview = newest((await listReviewsForCards([cardId])).filter((review) => review.phase === "fixing"));
    return fixingReview && { flow: { kind: "review", reviewId: fixingReview.id, side: "author" }, round: fixingReview.round };
  },

  analysisStepRound(saved: AnalysisReport | undefined): number {
    if (!saved) return 1;
    if (saved.nextRound) return saved.nextRound.round;
    return reportRound(saved);
  },

  summarizeTool(event: ToolUseEvent): CommandAgentTool {
    const input = typeof event.input === "object" && event.input !== null && !Array.isArray(event.input) ? event.input : {};
    const textFields = Object.entries(input)
      .filter((field): field is [string, string] => typeof field[1] === "string")
      .slice(0, PROGRESS_INPUT_FIELDS_MAX)
      .map(([field, text]) => [field, text.slice(0, PROGRESS_INPUT_TEXT_MAX)]);
    return { name: event.name.slice(0, PROGRESS_INPUT_TEXT_MAX), input: Object.fromEntries(textFields) };
  },
};
