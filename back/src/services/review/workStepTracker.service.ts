import * as registry from "../board/registry.js";
import { PROGRESS_INPUT_FIELDS_MAX, PROGRESS_INPUT_TEXT_MAX } from "../sdk/detail.js";
import type { CommandAgentEvent, CommandAgentTool, DriverEvent, ToolUseEvent } from "../sdk/protocol.js";
import type { AgentTaskEvent } from "../sdk/toolResult.js";
import { reportRound, type AnalysisReport } from "./analysisModel.js";
import { analysisStore } from "./analysisStore.js";
import { reviewModel } from "./model.js";
import { reviewStore } from "./store.js";
import { workStepStore } from "./workStep.store.js";
import type { WorkStepEndingToolUse, WorkStepFlow, WorkStepKind } from "./workStep.types.js";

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
  openedByToolUseId?: string;
}

interface CardFlow {
  flow: WorkStepFlow;
  round: number;
}

type ObservedEvent = DriverEvent | AgentTaskEvent;
type StepLinks = Pick<TrackedStep, "timelineId" | "closingToolUseId" | "openedByToolUseId">;

const CODE_REVIEW_COMMAND = "/code-review";
const SIMPLIFY_SKILL = "simplify";
const SUBAGENT_TOOL = "Agent";
const DELIVER_TOOL = "mcp__vibehub__vibehub_deliver";
const REVIEW_RESPOND_TOOL = "mcp__vibehub__vibehub_review_respond";
const OBSERVED_EVENT_TYPES = new Set(["command_agent", "tool_use", "agent_task", "tool_result", "result"]);

const liveSteps = new Map<string, TrackedStep>();
const cardQueues = new Map<string, Promise<void>>();
const viewedAt = new Map<string, number>();
const codeReviewHelpers = new Map<string, { agentId: string; stepId: string }>();

export const workStepTracker = {
  observeEvent(cardId: string, event: ObservedEvent, observedAt: number): Promise<void> {
    if (!OBSERVED_EVENT_TYPES.has(event.type)) return Promise.resolve();
    const previous = cardQueues.get(cardId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => workStepTracker.applyEvent(cardId, event, observedAt));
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

  async applyEvent(cardId: string, event: ObservedEvent, observedAt: number): Promise<void> {
    const tracked = liveSteps.get(cardId);
    if (event.type === "command_agent") {
      await workStepTracker.observeCommandAgent(cardId, event, tracked, observedAt);
      return;
    }
    if (event.type === "tool_use") {
      await workStepTracker.observeToolUse(cardId, event, tracked, observedAt);
      return;
    }
    if (!tracked) return;
    const subagentEnded = event.type === "agent_task" && tracked.kind === "recheck" && event.toolUseId === tracked.timelineId && event.status !== "running";
    if (subagentEnded) {
      await workStepTracker.endStep(cardId, tracked, event.status === "completed" ? "done" : "failed", tracked.actions, observedAt);
      return;
    }
    const closingToolAnswered = event.type === "tool_result" && tracked.closingToolUseId !== undefined && event.id === tracked.closingToolUseId;
    const turnEndedOnMainThread = event.type === "result" && workStepTracker.isMainThreadStep(tracked);
    if (closingToolAnswered || turnEndedOnMainThread) await workStepTracker.endStep(cardId, tracked, "done", tracked.actions, observedAt);
  },

  async observeCommandAgent(cardId: string, event: CommandAgentEvent, tracked: TrackedStep | undefined, observedAt: number): Promise<void> {
    if (event.status === "running") {
      if (!event.description.startsWith(CODE_REVIEW_COMMAND)) return;
      const cardFlow = await workStepTracker.readCardFlow(cardId);
      const started = cardFlow && await workStepTracker.startStep(cardId, "codeReview", { timelineId: event.agentId }, cardFlow, observedAt);
      if (started) codeReviewHelpers.set(cardId, { agentId: event.agentId, stepId: started.stepId });
      return;
    }
    if (tracked?.kind === "codeReview" && tracked.timelineId === event.agentId) {
      const completed = event.status === "completed";
      await workStepTracker.endStep(cardId, tracked, completed ? "done" : "failed", event.toolCount, observedAt);
      if (completed && tracked.flow.kind === "analysis") await workStepTracker.startStep(cardId, "fixes", {}, tracked, observedAt);
      return;
    }
    const helper = codeReviewHelpers.get(cardId);
    if (helper?.agentId === event.agentId && event.toolCount !== undefined) await workStepStore.setActions(helper.stepId, event.toolCount);
  },

  async observeToolUse(cardId: string, event: ToolUseEvent, tracked: TrackedStep | undefined, observedAt: number): Promise<void> {
    if (event.parentToolUseId !== undefined) {
      const isCodeReviewHelperAction = codeReviewHelpers.get(cardId)?.agentId === event.parentToolUseId;
      if (tracked && !isCodeReviewHelperAction) tracked.actions += 1;
      return;
    }
    const cardFlow = tracked ?? await workStepTracker.readCardFlow(cardId);
    if (!cardFlow) return;
    const calledSkill = (event.input as { skill?: unknown } | null)?.skill;
    if (event.name === "Skill" && calledSkill === SIMPLIFY_SKILL) {
      await workStepTracker.replaceStep(cardId, tracked, "simplify", { openedByToolUseId: event.id }, cardFlow, observedAt);
      return;
    }
    const isAnalysis = cardFlow.flow.kind === "analysis";
    if (isAnalysis && event.name === DELIVER_TOOL) {
      await workStepTracker.replaceStep(cardId, tracked, "delivery", { closingToolUseId: event.id, openedByToolUseId: event.id }, cardFlow, observedAt);
      return;
    }
    if (isAnalysis && event.name === SUBAGENT_TOOL && await workStepTracker.simplifiedInRound(cardId, cardFlow.round)) {
      await workStepTracker.replaceStep(cardId, tracked, "recheck", { timelineId: event.id, openedByToolUseId: event.id }, cardFlow, observedAt);
      return;
    }
    const isAuthorCard = cardFlow.flow.kind === "review" && cardFlow.flow.side === "author";
    const current = tracked ?? (isAuthorCard ? await workStepTracker.startStep(cardId, "fixes", { openedByToolUseId: event.id }, cardFlow, observedAt) : undefined);
    if (!current || !workStepTracker.isMainThreadStep(current)) return;
    current.actions += 1;
    current.currentTool = workStepTracker.summarizeTool(event);
    if (event.name === REVIEW_RESPOND_TOOL && isAuthorCard) await workStepTracker.endStep(cardId, current, "done", current.actions, observedAt, { id: event.id, inStep: true });
  },

  async replaceStep(cardId: string, tracked: TrackedStep | undefined, kind: WorkStepKind, links: StepLinks & { openedByToolUseId: string }, cardFlow: CardFlow, observedAt: number): Promise<void> {
    if (tracked) await workStepTracker.endStep(cardId, tracked, "done", tracked.actions, observedAt, { id: links.openedByToolUseId, inStep: false });
    await workStepTracker.startStep(cardId, kind, links, cardFlow, observedAt);
  },

  async startStep(cardId: string, kind: WorkStepKind, links: StepLinks, cardFlow: CardFlow, observedAt: number): Promise<TrackedStep> {
    const saved = await workStepStore.startStep({
      cardId, flow: cardFlow.flow, round: cardFlow.round, kind, startedAt: observedAt, ...(links.timelineId ? { timelineId: links.timelineId } : {}),
      ...(links.openedByToolUseId ? { openedByToolUseId: links.openedByToolUseId } : {}),
    });
    const tracked: TrackedStep = { stepId: saved.id, actions: 0, kind, flow: cardFlow.flow, round: cardFlow.round, ...links };
    liveSteps.set(cardId, tracked);
    return tracked;
  },

  async endStep(cardId: string, tracked: TrackedStep, outcome: "done" | "failed", actions: number | undefined, observedAt: number, endedByToolUse?: WorkStepEndingToolUse): Promise<void> {
    if (liveSteps.get(cardId) === tracked) liveSteps.delete(cardId);
    await workStepStore.endStep(tracked.stepId, { outcome, endedAt: observedAt, ...(actions !== undefined ? { actions } : {}), ...(endedByToolUse ? { endedByToolUse } : {}) });
  },

  isMainThreadStep(tracked: TrackedStep): boolean {
    return tracked.timelineId === undefined;
  },

  async simplifiedInRound(cardId: string, round: number): Promise<boolean> {
    return (await workStepStore.listForAnalysis(cardId)).some((step) => step.kind === "simplify" && step.round === round);
  },

  async readCardFlow(cardId: string): Promise<CardFlow | undefined> {
    const card = await registry.getCard(cardId);
    if (!card) return undefined;
    if (card.reviewOf !== undefined) {
      const reviewed = await reviewStore.findNewestReviewRef((review) => review.reviewerCardId === cardId);
      return reviewed && { flow: { kind: "review", reviewId: reviewed.id, side: "reviewer" }, round: reviewed.round };
    }
    if (card.pushBranch !== undefined) return { flow: { kind: "analysis" }, round: await analysisStore.readAnalysisWith(cardId, workStepTracker.analysisStepRound) };
    const awaitingFix = await reviewStore.findNewestReviewRef((review) => review.cardId === cardId && reviewModel.isInFixingRound(review));
    return awaitingFix && { flow: { kind: "review", reviewId: awaitingFix.id, side: "author" }, round: awaitingFix.round };
  },

  analysisStepRound(saved: Readonly<AnalysisReport> | undefined): number {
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
