import * as registry from "../board/registry.js";
import { PROGRESS_INPUT_FIELDS_MAX, PROGRESS_INPUT_TEXT_MAX } from "../sdk/detail.js";
import type { CommandAgentEvent, CommandAgentTool, DriverEvent, ToolUseEvent } from "../sdk/protocol.js";
import type { AgentTaskEvent } from "../sdk/toolResult.js";
import { reportRound, type AnalysisReport } from "./analysisModel.js";
import { getAnalysis } from "./analysisStore.js";
import { reviewModel, type Review } from "./model.js";
import { listReviewsForCards, newest, reviewByReviewerCard } from "./store.js";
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

export const workStepTrackerService = {
  observeEvent(cardId: string, event: ObservedEvent, observedAt: number): Promise<void> {
    if (!OBSERVED_EVENT_TYPES.has(event.type)) return Promise.resolve();
    return workStepTrackerService.enqueue(cardId, () => workStepTrackerService.applyEvent(cardId, event, observedAt));
  },

  setAuthorFixingRound(cardId: string, review: Pick<Review, "id" | "round">): Promise<void> {
    return workStepTrackerService.enqueue(cardId, async () => {
      await workStepTrackerService.recoverAuthorRound(cardId);
      const tracked = liveSteps.get(cardId);
      const trackedInOtherRound = tracked !== undefined && !(tracked.flow.kind === "review" && tracked.flow.reviewId === review.id && tracked.round === review.round);
      if (trackedInOtherRound) liveSteps.delete(cardId);
      authorFixingRounds.set(cardId, { flow: { kind: "review", reviewId: review.id, side: "author" }, round: review.round });
    });
  },

  closeAuthorFixingRound(cardId: string, reviewId: string, outcome: "done" | "interrupted"): Promise<void> {
    return workStepTrackerService.enqueue(cardId, async () => {
      await workStepTrackerService.recoverAuthorRound(cardId);
      const round = authorFixingRounds.get(cardId);
      if (round?.flow.kind === "review" && round.flow.reviewId === reviewId) authorFixingRounds.delete(cardId);
      const tracked = liveSteps.get(cardId);
      const trackedInReview = tracked !== undefined && workStepTrackerService.isAuthorFlow(tracked.flow) && tracked.flow.reviewId === reviewId;
      if (!trackedInReview) return;
      const closedAt = Date.now();
      if (outcome === "interrupted") {
        liveSteps.delete(cardId);
        await workStepStore.interruptStep(tracked.stepId, { endedAt: closedAt, actions: tracked.actions });
        return;
      }
      const respond = tracked.respondToolUseId === undefined ? undefined : { id: tracked.respondToolUseId, inStep: true };
      await workStepTrackerService.endStep(cardId, tracked, "done", tracked.actions, closedAt, respond);
    });
  },

  async recoverAuthorRound(cardId: string): Promise<void> {
    if (recoveredCards.has(cardId)) return;
    recoveredCards.add(cardId);
    if (liveSteps.has(cardId) || authorFixingRounds.has(cardId)) return;
    const card = await registry.getCard(cardId);
    if (!card || registry.cardRegistry.isAnalysisOrReviewerCard(card)) return;
    const fixing = newest((await listReviewsForCards([cardId])).filter((review) => reviewModel.isInFixingRound(review)));
    if (!fixing) return;
    const cardFlow: CardFlow = { flow: { kind: "review", reviewId: fixing.id, side: "author" }, round: fixing.round };
    authorFixingRounds.set(cardId, cardFlow);
    const open = await workStepStore.readOpenStep(cardId);
    const openInRound = open !== undefined && open.timelineId === undefined && open.round === cardFlow.round && workStepTrackerService.isSameFlow(open.flow, cardFlow.flow);
    if (openInRound) liveSteps.set(cardId, { stepId: open.id, actions: open.actions ?? 0, kind: open.kind, flow: open.flow, round: open.round });
  },

  setSummary(cardId: string, kind: WorkStepKind, summary: string): Promise<WorkStep> {
    return workStepTrackerService.enqueue(cardId, async () => {
      await workStepTrackerService.recoverAuthorRound(cardId);
      const tracked = liveSteps.get(cardId);
      const cardFlow = tracked?.kind === kind ? tracked : await workStepTrackerService.readCardFlow(cardId);
      const saved = cardFlow && await workStepStore.setSummary(
        (step) => step.cardId === cardId && step.kind === kind && step.round === cardFlow.round && workStepTrackerService.isSameFlow(step.flow, cardFlow.flow),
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
    await workStepTrackerService.recoverAuthorRound(cardId);
    const tracked = liveSteps.get(cardId);
    if (event.type === "command_agent") {
      await workStepTrackerService.observeCommandAgent(cardId, event, tracked, observedAt);
      return;
    }
    if (event.type === "tool_use") {
      await workStepTrackerService.observeToolUse(cardId, event, tracked, observedAt);
      return;
    }
    if (!tracked) return;
    const subagentEnded = event.type === "agent_task" && tracked.kind === "recheck" && event.toolUseId === tracked.timelineId && event.status !== "running";
    if (subagentEnded) {
      await workStepTrackerService.endStep(cardId, tracked, event.status === "completed" ? "done" : "failed", tracked.actions, observedAt);
      return;
    }
    const closingToolAnswered = event.type === "tool_result" && tracked.closingToolUseId !== undefined && event.id === tracked.closingToolUseId;
    const turnEndedOnMainThread = event.type === "result" && workStepTrackerService.isMainThreadStep(tracked) && !workStepTrackerService.isAuthorFlow(tracked.flow);
    if (closingToolAnswered || turnEndedOnMainThread) await workStepTrackerService.endStep(cardId, tracked, "done", tracked.actions, observedAt);
  },

  async observeCommandAgent(cardId: string, event: CommandAgentEvent, tracked: TrackedStep | undefined, observedAt: number): Promise<void> {
    if (event.status === "running") {
      if (!event.description.startsWith(CODE_REVIEW_COMMAND)) return;
      const cardFlow = await workStepTrackerService.readCardFlow(cardId);
      if (tracked) await workStepTrackerService.endStep(cardId, tracked, "done", tracked.actions, observedAt);
      const started = cardFlow && await workStepTrackerService.startStep(cardId, "codeReview", { timelineId: event.agentId }, cardFlow, observedAt);
      if (started) codeReviewHelpers.set(cardId, { agentId: event.agentId, stepId: started.stepId });
      return;
    }
    if (tracked?.kind === "codeReview" && tracked.timelineId === event.agentId) {
      const completed = event.status === "completed";
      await workStepTrackerService.endStep(cardId, tracked, completed ? "done" : "failed", event.toolCount, observedAt);
      if (completed && !workStepTrackerService.isAuthorFlow(tracked.flow)) await workStepTrackerService.startStep(cardId, "fixes", {}, tracked, observedAt);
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
    const cardFlow = tracked ?? authorFixingRounds.get(cardId) ?? (isSimplify || isAnalysisStepOpening ? await workStepTrackerService.readCardFlow(cardId) : undefined);
    if (!cardFlow) return;
    if (isSimplify) {
      await workStepTrackerService.replaceStep(cardId, tracked, "simplify", { openedByToolUseId: event.id }, event.id, cardFlow, observedAt);
      return;
    }
    if (cardFlow.flow.kind === "analysis" && isAnalysisStepOpening) {
      const links = event.name === DELIVER_TOOL ? { closingToolUseId: event.id, openedByToolUseId: event.id } : { timelineId: event.id };
      await workStepTrackerService.replaceStep(cardId, tracked, event.name === DELIVER_TOOL ? "delivery" : "recheck", links, event.id, cardFlow, observedAt);
      return;
    }
    const isAuthorFlow = workStepTrackerService.isAuthorFlow(cardFlow.flow);
    const current = tracked ?? (isAuthorFlow ? await workStepTrackerService.startStep(cardId, "fixes", { openedByToolUseId: event.id }, cardFlow, observedAt) : undefined);
    if (!current || !workStepTrackerService.isMainThreadStep(current)) return;
    current.actions += 1;
    current.currentTool = workStepTrackerService.summarizeTool(event);
    if (event.name === REVIEW_RESPOND_TOOL && isAuthorFlow) current.respondToolUseId = event.id;
  },

  async replaceStep(
    cardId: string, tracked: TrackedStep | undefined, kind: WorkStepKind, links: StepLinks, openingToolUseId: string, cardFlow: CardFlow, observedAt: number,
  ): Promise<void> {
    if (tracked) await workStepTrackerService.endStep(cardId, tracked, "done", tracked.actions, observedAt, { id: openingToolUseId, inStep: false });
    await workStepTrackerService.startStep(cardId, kind, links, cardFlow, observedAt);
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

  isAuthorFlow(flow: WorkStepFlow): flow is Extract<WorkStepFlow, { kind: "review" }> {
    return flow.kind === "review" && flow.side === "author";
  },

  async readCardFlow(cardId: string): Promise<CardFlow | undefined> {
    const card = await registry.getCard(cardId);
    if (!card) return undefined;
    if (card.reviewOf !== undefined) {
      const reviewed = await reviewByReviewerCard(cardId);
      return reviewed && { flow: { kind: "review", reviewId: reviewed.id, side: "reviewer" }, round: reviewed.round };
    }
    if (card.pushBranch !== undefined) return { flow: { kind: "analysis" }, round: workStepTrackerService.analysisStepRound(await getAnalysis(cardId)) };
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
