import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportTimelineEntry, type AnalysisReport } from "./analysisModel.js";

async function load(seed?: unknown) {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-analyses-"));
  if (seed !== undefined) await writeFile(join(dataDir, "analyses.json"), JSON.stringify(seed));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return await import("./analysisStore.js");
}

const acceptAnySaved = () => undefined;

const report = (over: Partial<AnalysisReport> = {}): AnalysisReport => ({
  cardId: "c1", prUrl: "https://github.com/acme/w/pull/7", prNumber: 7, analysedSha: "a".repeat(40), stage: "analysed",
  summary: "s", dimensions: [], findings: [], refutedCount: 0, updatedAt: 1, ...over,
});

const saveReport = async (store: Awaited<ReturnType<typeof load>>, saved: AnalysisReport) =>
  await store.saveAnalysis(saved, acceptAnySaved, reportTimelineEntry(saved));

describe("store das análises", () => {
  it("guarda um relatório por card e o seguinte substitui o anterior", async () => {
    const store = await load();
    await saveReport(store, report());
    await saveReport(store, report({ stage: "done" }));
    expect((await store.getAnalysis("c1"))?.stage).toBe("done");
  });
  it("o relatório de um card não apaga o de outro", async () => {
    const store = await load();
    await saveReport(store, report());
    await saveReport(store, report({ cardId: "c2" }));
    expect(await store.getAnalysis("c1")).toBeDefined();
    expect(await store.getAnalysis("c2")).toBeDefined();
  });
  it("devolve cópia: mexer no lido não muda o gravado", async () => {
    const store = await load();
    await saveReport(store, report());
    const readReport = await store.getAnalysis("c1");
    readReport!.summary = "mexido";
    expect((await store.getAnalysis("c1"))?.summary).toBe("s");
  });
  it("card sem análise lê undefined", async () => {
    const store = await load();
    expect(await store.getAnalysis("nenhum")).toBeUndefined();
  });
  it("o veredito do gate do merge só grava no commit que a análise está agora", async () => {
    const store = await load();
    await saveReport(store, report());
    const gate = { cardId: "c1", analysedSha: "a".repeat(40), state: "passed" as const, at: 1 };
    expect(await store.saveAnalysisMergeGate({ ...gate, analysedSha: "b".repeat(40) })).toBe(false);
    expect(await store.getAnalysisMergeGate("c1")).toBeUndefined();
    expect(await store.saveAnalysisMergeGate(gate)).toBe(true);
    expect(await store.getAnalysisMergeGate("c1")).toEqual(gate);
  });
  it("analyses.json gravado antes das rodadas carrega sem histórico nem papéis", async () => {
    const store = await load({ analyses: [report()], mergeRefusals: [], mergeGates: [], timeline: [] });
    expect(await store.listPreviousRounds("c1")).toEqual([]);
    expect(await store.getAnalysisRoles("c1")).toBeUndefined();
    expect((await store.getAnalysis("c1"))?.cardId).toBe("c1");
  });
  it("gravar com archiveCurrent leva a rodada atual para o histórico", async () => {
    const store = await load();
    await saveReport(store, report({ stage: "done" }));
    const second = report({ round: 2, analysedSha: "b".repeat(40) });
    await store.saveAnalysis(second, acceptAnySaved, reportTimelineEntry(second), { archiveCurrent: true });
    expect((await store.getAnalysis("c1"))?.round).toBe(2);
    expect((await store.listPreviousRounds("c1")).map((previous) => previous.stage)).toEqual(["done"]);
  });
  it("regravar a rodada atual não perde a rodada pedida", async () => {
    const store = await load();
    await saveReport(store, report({ stage: "done" }));
    await store.saveAnalysisRoundRequest("c1", () => ({ round: 2, requestedBy: "ana", at: 1 }));
    await saveReport(store, report({ stage: "done", summary: "dúvida decidida" }));
    expect((await store.getAnalysis("c1"))?.nextRound?.round).toBe(2);
  });
  it("pedir rodada duas vezes ao mesmo tempo grava um pedido só e devolve o mesmo", async () => {
    const store = await load();
    await saveReport(store, report({ stage: "done" }));
    const [first, second] = await Promise.all([
      store.saveAnalysisRoundRequest("c1", () => ({ round: 2, requestedBy: "ana", at: 1 })),
      store.saveAnalysisRoundRequest("c1", () => ({ round: 2, requestedBy: "bia", at: 2 })),
    ]);
    expect([first.created, second.created]).toEqual([true, false]);
    expect(second.request).toEqual(first.request);
  });
  it("pedido recusado pelo build não grava nada", async () => {
    const store = await load();
    await saveReport(store, report({ stage: "done" }));
    await expect(store.saveAnalysisRoundRequest("c1", () => { throw new Error("rodada_em_andamento"); })).rejects.toThrow("rodada_em_andamento");
    expect((await store.getAnalysis("c1"))?.nextRound).toBeUndefined();
  });
  it("apagar a rodada pedida só apaga a do número dado", async () => {
    const store = await load();
    await saveReport(store, report({ stage: "done" }));
    await store.saveAnalysisRoundRequest("c1", () => ({ round: 2, requestedBy: "ana", at: 1 }));
    await store.clearAnalysisRoundRequest("c1", 3);
    expect((await store.getAnalysis("c1"))?.nextRound?.round).toBe(2);
    await store.clearAnalysisRoundRequest("c1", 2);
    expect((await store.getAnalysis("c1"))?.nextRound).toBeUndefined();
  });
  it("guarda o revisor e o coautor de cada análise", async () => {
    const store = await load();
    await store.saveAnalysisRoles({ cardId: "c1", reviewerUserId: "u1", coauthorUserId: "u2" });
    await store.saveAnalysisRoles({ cardId: "c2", reviewerUserId: "u3" });
    expect(await store.getAnalysisRoles("c1")).toEqual({ cardId: "c1", reviewerUserId: "u1", coauthorUserId: "u2" });
    expect(await store.getAnalysisRoles("c2")).toEqual({ cardId: "c2", reviewerUserId: "u3" });
  });
  it("analyses.json gravado antes do gate do merge lê sem veredito e mantém o resto", async () => {
    const store = await load({ analyses: [report()], mergeRefusals: [] });
    expect(await store.getAnalysisMergeGate("c1")).toBeUndefined();
    expect((await store.getAnalysis("c1"))?.cardId).toBe("c1");
  });
});
