import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkStep } from "./workStep.types.js";

async function loadStore() {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-workSteps-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return (await import("./workStep.store.js")).workStepStore;
}

const reviewerStep = (over: Partial<Omit<WorkStep, "id">> = {}): Omit<WorkStep, "id"> => ({
  cardId: "reviewer-1",
  flow: { kind: "review", reviewId: "r1", side: "reviewer" },
  round: 1,
  kind: "codeReview",
  startedAt: 100,
  ...over,
});

describe("workStepStore", () => {
  it("etapa nova fecha a aberta do mesmo card como interrompida", async () => {
    const store = await loadStore();
    const first = await store.startStep(reviewerStep());
    await store.startStep(reviewerStep({ kind: "fixes", startedAt: 200 }));
    const [closed] = await store.listForReview("r1");
    expect(closed.id).toBe(first.id);
    expect(closed.endedAt).toBe(200);
    expect(closed.outcome).toBeUndefined();
  });

  it("frase vai para a etapa mais recente das escolhidas", async () => {
    const store = await loadStore();
    await store.startStep(reviewerStep({ kind: "simplify", startedAt: 100 }));
    const latest = await store.startStep(reviewerStep({ kind: "simplify", startedAt: 300 }));
    await store.startStep(reviewerStep({ kind: "codeReview", startedAt: 400 }));
    const saved = await store.setSummary((step) => step.kind === "simplify", "Simplifiquei dois blocos");
    expect(saved?.id).toBe(latest.id);
    const steps = await store.listForReview("r1");
    expect(steps.map((step) => step.summary)).toEqual([undefined, "Simplifiquei dois blocos", undefined]);
  });

  it("frase sem etapa escolhida não grava nada", async () => {
    const store = await loadStore();
    await store.startStep(reviewerStep({ kind: "codeReview" }));
    expect(await store.setSummary((step) => step.kind === "simplify", "x")).toBeUndefined();
    expect((await store.listForReview("r1")).map((step) => step.summary)).toEqual([undefined]);
  });

  it("lista da revisão só traz as etapas dela", async () => {
    const store = await loadStore();
    await store.startStep(reviewerStep({ startedAt: 100 }));
    await store.startStep(reviewerStep({ cardId: "reviewer-2", flow: { kind: "review", reviewId: "r2", side: "reviewer" }, startedAt: 150 }));
    await store.startStep(reviewerStep({ cardId: "author-1", flow: { kind: "review", reviewId: "r1", side: "author" }, kind: "fixes", startedAt: 120 }));
    const steps = await store.listForReview("r1");
    expect(steps.map((step) => step.cardId)).toEqual(["reviewer-1", "author-1"]);
  });

  it("lista da análise só traz as etapas do card de análise", async () => {
    const store = await loadStore();
    await store.startStep(reviewerStep({ cardId: "analysis-1", flow: { kind: "analysis" } }));
    await store.startStep(reviewerStep());
    expect((await store.listForAnalysis("analysis-1")).map((step) => step.cardId)).toEqual(["analysis-1"]);
  });

  it("fim da etapa grava resultado, ações e instante, e a etapa deixa de estar aberta", async () => {
    const store = await loadStore();
    const step = await store.startStep(reviewerStep());
    expect((await store.openStep("reviewer-1"))?.id).toBe(step.id);
    await store.endStep(step.id, { outcome: "done", actions: 7, endedAt: 500 });
    const [ended] = await store.listForReview("r1");
    expect(ended).toMatchObject({ outcome: "done", actions: 7, endedAt: 500 });
    expect(await store.openStep("reviewer-1")).toBeUndefined();
  });

  it("fim que chega depois da etapa seguinte não reabre a interrompida", async () => {
    const store = await loadStore();
    const first = await store.startStep(reviewerStep());
    await store.startStep(reviewerStep({ kind: "fixes", startedAt: 200 }));
    await store.endStep(first.id, { outcome: "done", actions: 4, endedAt: 300 });
    const [interrupted] = await store.listForReview("r1");
    expect(interrupted).toMatchObject({ id: first.id, endedAt: 200 });
    expect(interrupted.outcome).toBeUndefined();
    expect(interrupted.actions).toBeUndefined();
  });

  it("fim de etapa que não existe é recusado", async () => {
    const store = await loadStore();
    await expect(store.endStep("nenhuma", { outcome: "done", actions: 0, endedAt: 1 })).rejects.toThrow("etapa não encontrada: nenhuma");
  });

  it("fim sem contagem de ações conhecida grava o resultado sem ações", async () => {
    const store = await loadStore();
    const step = await store.startStep(reviewerStep());
    await store.endStep(step.id, { outcome: "failed", endedAt: 500 });
    const [ended] = await store.listForReview("r1");
    expect(ended).toMatchObject({ outcome: "failed", endedAt: 500 });
    expect(ended).not.toHaveProperty("actions");
  });

  it("ações contadas depois do fim entram na etapa sem mudar o resultado nem o instante", async () => {
    const store = await loadStore();
    const step = await store.startStep(reviewerStep());
    await store.endStep(step.id, { outcome: "done", endedAt: 500 });
    await store.setActions(step.id, 9);
    const [ended] = await store.listForReview("r1");
    expect(ended).toMatchObject({ outcome: "done", endedAt: 500, actions: 9 });
  });

  it("ações de etapa que não existe são recusadas", async () => {
    const store = await loadStore();
    await expect(store.setActions("nenhuma", 1)).rejects.toThrow("etapa não encontrada: nenhuma");
  });
});
