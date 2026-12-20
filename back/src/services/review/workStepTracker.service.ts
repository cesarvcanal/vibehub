import * as registry from "../board/registry.js";
import { PROGRESS_INPUT_FIELDS_MAX, PROGRESS_INPUT_TEXT_MAX } from "../sdk/detail.js";
import type { CommandAgentEvent, CommandAgentTool, DriverEvent, ToolUseEvent } from "../sdk/protocol.js";
import type { AgentTaskEvent } from "../sdk/toolResult.js";
import { reportRound, type AnalysisReport } from "./analysisModel.js";
import { analysisStore } from "./analysisStore.js";
import { reviewModel, type Review } from "./model.js";
import { reviewStore } from "./store.js";
import { workStepStore } from "./workStep.store.js";
import { RECHECK_SUBAGENT_DESCRIPTION } from "./workStep.constant.js";
import type { WorkStep, WorkStepEndingToolUse, WorkStepFlow, WorkStepKind } from "./workStep.types.js";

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
  respondToolUseId?: string;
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
const authorFixingRounds = new Map<string, CardFlow>();
const cardQueues = new Map<string, Promise<unknown>>();
const codeReviewHelpers = new Map<string, { agentId: string; stepId: string }>();
const recoveredCards = new Set<string>();

export const workStepTracker = {
  observeEvent(cardId: string, event: ObservedEvent, observedAt: number): Promise<void> {
    if (!OBSERVED_EVENT_TYPES.has(event.type)) return Promise.resolve();
    return workStepTracker.enqueue(cardId, () => workStepTracker.applyEvent(cardId, event, observedAt));
  },

  setAuthorFixingRound(cardId: string, review: Pick<Review, "id" | "round">): Promise<void> {
    return workStepTracker.enqueue(cardId, async () => {
      await workStepTracker.recoverAuthorRound(cardId);
      const tracked = liveSteps.get(cardId);
      const trackedInOtherRound = tracked !== undefined && !(tracked.flow.kind === "review" && tracked.flow.reviewId === review.id && tracked.round === review.round);
      if (trackedInOtherRound) liveSteps.delete(cardId);
      authorFixingRounds.set(cardId, { flow: { kind: "review", reviewId: review.id, side: "author" }, round: review.round });
    });
  },

  closeAuthorFixingRound(cardId: string, reviewId: string, outcome: "done" | "interrupted"): Promise<void> {
    return workStepTracker.enqueue(cardId, async () => {
      await workStepTracker.recoverAuthorRound(cardId);
      const round = authorFixingRounds.get(cardId);
      if (round?.flow.kind === "review" && round.flow.reviewId === reviewId) authorFixingRounds.delete(cardId);
      const tracked = liveSteps.get(cardId);
      const trackedInReview = tracked !== undefined && workStepTracker.isAuthorStep(tracked) && tracked.flow.kind === "review" && tracked.flow.reviewId === reviewId;
      if (!trackedInReview) return;
      const closedAt = Date.now();
      if (outcome === "interrupted") {
        liveSteps.delete(cardId);
        await workStepStore.interruptStep(tracked.stepId, { endedAt: closedAt, actions: tracked.actions });
        return;
      }
      const respond = tracked.respondToolUseId === undefined ? undefined : { id: tracked.respondToolUseId, inStep: true };
      await workStepTracker.endStep(cardId, tracked, "done", tracked.actions, closedAt, respond);
    });
  },

  async recoverAuthorRound(cardId: string): Promise<void> {
    if (recoveredCards.has(cardId)) return;
    recoveredCards.add(cardId);
    if (liveSteps.has(cardId) || authorFixingRounds.has(cardId)) return;
    const card = await registry.getCard(cardId);
    if (!card || card.reviewOf !== undefined || card.pushBranch !== undefined) return;
    const fixing = await reviewStore.findNewestReviewRef((review) => review.cardId === cardId && reviewModel.isInFixingRound(review));
    if (!fixing) return;
    const cardFlow: CardFlow = { flow: { kind: "review", reviewId: fixing.id, side: "author" }, round: fixing.round };
    authorFixingRounds.set(cardId, cardFlow);
    const open = await workStepStore.readOpenStep(cardId);
    const openInRound = open !== undefined && open.timelineId === undefined && open.round === cardFlow.round && workStepTracker.isSameFlow(open.flow, cardFlow.flow);
    if (openInRound) liveSteps.set(cardId, { stepId: open.id, actions: open.actions ?? 0, kind: open.kind, flow: open.flow, round: open.round });
  },

  setSummary(cardId: string, kind: WorkStepKind, summary: string): Promise<WorkStep> {
    return workStepTracker.enqueue(cardId, async () => {
      await workStepTracker.recoverAuthorRound(cardId);
      const tracked = liveSteps.get(cardId);
      const cardFlow = tracked?.kind === kind ? tracked : await workStepTracker.readCardFlow(cardId);
      const saved = cardFlow && await workStepStore.setSummary(
        (step) => step.cardId === cardId && step.kind === kind && step.round === cardFlow.round && workStepTracker.isSameFlow(step.flow, cardFlow.flow),
        summary,
      );
      if (!saved) throw new Error(`nenhuma etapa ${kind} na rodada atual deste card`);
      return saved;
    });
  },

  enqueue<T>(cardId: string, run: () => Promise<T>): Promise<T> {
    const previous: Promise<unknown> = cardQueues.get(cardId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    cardQueues.set(cardId, next);
    return next;
  },

  forgetCard(cardId: string): void {
    liveSteps.delete(cardId);
    authorFixingRounds.delete(cardId);
    cardQueues.delete(cardId);
    codeReviewHelpers.delete(cardId);
    recoveredCards.delete(cardId);
  },

  liveStep(cardId: string): LiveWorkStep | undefined {
    const tracked = liveSteps.get(cardId);
    if (!tracked) return undefined;
    return { stepId: tracked.stepId, actions: tracked.actions, ...(tracked.currentTool ? { currentTool: tracked.currentTool } : {}) };
  },

  async applyEvent(cardId: string, event: ObservedEvent, observedAt: number): Promise<void> {
    await workStepTracker.recoverAuthorRound(cardId);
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
    const turnEndedOnMainThread = event.type === "result" && workStepTracker.isMainThreadStep(tracked) && !workStepTracker.isAuthorStep(tracked);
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
    const toolInput = event.input as { skill?: unknown; description?: unknown } | null;
    const isSimplify = event.name === "Skill" && toolInput?.skill === SIMPLIFY_SKILL;
    const isAnalysisStepOpening = event.name === DELIVER_TOOL || (event.name === SUBAGENT_TOOL && toolInput?.description === RECHECK_SUBAGENT_DESCRIPTION);
    const cardFlow = tracked ?? authorFixingRounds.get(cardId) ?? (isSimplify || isAnalysisStepOpening ? await workStepTracker.readCardFlow(cardId) : undefined);
    if (!cardFlow) return;
    if (isSimplify) {
      await workStepTracker.replaceStep(cardId, tracked, "simplify", { openedByToolUseId: event.id }, event.id, cardFlow, observedAt);
      return;
    }
    if (cardFlow.flow.kind === "analysis" && isAnalysisStepOpening) {
      const links = event.name === DELIVER_TOOL ? { closingToolUseId: event.id, openedByToolUseId: event.id } : { timelineId: event.id };
      await workStepTracker.replaceStep(cardId, tracked, event.name === DELIVER_TOOL ? "delivery" : "recheck", links, event.id, cardFlow, observedAt);
      return;
    }
    const isAuthorFlow = cardFlow.flow.kind === "review" && cardFlow.flow.side === "author";
    const current = tracked ?? (isAuthorFlow ? await workStepTracker.startStep(cardId, "fixes", { openedByToolUseId: event.id }, cardFlow, observedAt) : undefined);
    if (!current || !workStepTracker.isMainThreadStep(current)) return;
    current.actions += 1;
    current.currentTool = workStepTracker.summarizeTool(event);
    if (event.name === REVIEW_RESPOND_TOOL && isAuthorFlow) current.respondToolUseId = event.id;
  },

  async replaceStep(
    cardId: string, tracked: TrackedStep | undefined, kind: WorkStepKind, links: StepLinks, openingToolUseId: string, cardFlow: CardFlow, observedAt: number,
  ): Promise<void> {
    if (tracked) await workStepTracker.endStep(cardId, tracked, "done", tracked.actions, observedAt, { id: openingToolUseId, inStep: false });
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

  isSameFlow(saved: WorkStepFlow, current: WorkStepFlow): boolean {
    if (saved.kind === "analysis" || current.kind === "analysis") return saved.kind === current.kind;
    return saved.reviewId === current.reviewId && saved.side === current.side;
  },

  isAuthorStep(tracked: TrackedStep): boolean {
    return tracked.flow.kind === "review" && tracked.flow.side === "author";
  },

  async readCardFlow(cardId: string): Promise<CardFlow | undefined> {
    const card = await registry.getCard(cardId);
    if (!card) return undefined;
    if (card.reviewOf !== undefined) {
      const reviewed = await reviewStore.findNewestReviewRef((review) => review.reviewerCardId === cardId);
      return reviewed && { flow: { kind: "review", reviewId: reviewed.id, side: "reviewer" }, round: reviewed.round };
    }
    if (card.pushBranch !== undefined) return { flow: { kind: "analysis" }, round: await analysisStore.readAnalysisWith(cardId, workStepTracker.analysisStepRound) };
    return authorFixingRounds.get(cardId);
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
