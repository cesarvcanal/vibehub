import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import type { WorkStep, WorkStepEndingToolUse } from "./workStep.types.js";

interface WorkStepsDoc {
  steps: WorkStep[];
}

const store = new JsonStore<WorkStepsDoc>(
  dataPath("workSteps.json"),
  () => ({ steps: [] }),
  (raw) => {
    const doc = (raw ?? {}) as Partial<WorkStepsDoc>;
    return { steps: Array.isArray(doc.steps) ? doc.steps : [] };
  },
);

export const workStepStore = {
  async startStep(step: Omit<WorkStep, "id">): Promise<WorkStep> {
    return await store.mutate((doc) => {
      for (const saved of doc.steps) {
        if (saved.cardId === step.cardId && saved.endedAt === undefined) saved.endedAt = step.startedAt;
      }
      const created: WorkStep = { ...structuredClone(step), id: randomUUID() };
      doc.steps.push(created);
      return structuredClone(created);
    });
  },

  async endStep(stepId: string, end: { outcome: "done" | "failed"; actions?: number; endedAt: number; endedByToolUse?: WorkStepEndingToolUse }): Promise<void> {
    await store.mutate((doc) => {
      const found = workStepStore.findSavedStep(doc, stepId);
      const interruptedByNextStep = found.endedAt !== undefined;
      if (!interruptedByNextStep) Object.assign(found, end);
    });
  },

  async interruptStep(stepId: string, end: { endedAt: number; actions: number }): Promise<void> {
    await store.mutate((doc) => {
      const found = workStepStore.findSavedStep(doc, stepId);
      if (found.endedAt === undefined) Object.assign(found, end);
    });
  },

  async setActions(stepId: string, actions: number): Promise<void> {
    await store.mutate((doc) => {
      const found = workStepStore.findSavedStep(doc, stepId);
      found.actions = actions;
    });
  },

  async setSummary(isTarget: (step: Readonly<WorkStep>) => boolean, summary: string): Promise<WorkStep | undefined> {
    return await store.mutate((doc) => {
      const latest = doc.steps.findLast(isTarget);
      if (!latest) return undefined;
      latest.summary = summary;
      return structuredClone(latest);
    });
  },

  async listForReview(reviewId: string): Promise<WorkStep[]> {
    return await workStepStore.listByStart((saved) => saved.flow.kind === "review" && saved.flow.reviewId === reviewId);
  },

  async listForAnalysis(cardId: string): Promise<WorkStep[]> {
    return await workStepStore.listByStart((saved) => saved.flow.kind === "analysis" && saved.cardId === cardId);
  },

  async listByStart(matches: (step: Readonly<WorkStep>) => boolean): Promise<WorkStep[]> {
    const steps = (await store.load()).steps.filter(matches);
    return structuredClone(steps.sort((first, second) => first.startedAt - second.startedAt));
  },

  async deleteForCard(cardId: string, ownReviewIds: string[]): Promise<number> {
    const ownReviews = new Set(ownReviewIds);
    const belongsToCard = (saved: WorkStep) =>
      saved.flow.kind === "review" ? ownReviews.has(saved.flow.reviewId) || (saved.cardId === cardId && saved.flow.side === "author") : saved.cardId === cardId;
    return await store.mutate((doc) => {
      const kept = doc.steps.filter((saved) => !belongsToCard(saved));
      const deleted = doc.steps.length - kept.length;
      doc.steps = kept;
      return deleted;
    });
  },

  async readOpenStep(cardId: string): Promise<WorkStep | undefined> {
    const found = (await store.load()).steps.findLast((saved) => saved.cardId === cardId && saved.endedAt === undefined);
    return found && structuredClone(found);
  },

  async readStep(stepId: string): Promise<WorkStep | undefined> {
    const found = (await store.load()).steps.find((saved) => saved.id === stepId);
    return found && structuredClone(found);
  },

  findSavedStep(doc: WorkStepsDoc, stepId: string): WorkStep {
    const found = doc.steps.find((saved) => saved.id === stepId);
    if (!found) throw new Error(`etapa não encontrada: ${stepId}`);
    return found;
  },
};
