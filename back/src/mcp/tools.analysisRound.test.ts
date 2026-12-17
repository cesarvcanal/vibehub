import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpClient } from "../testkit/mcpClient.js";
import { ANALYSIS_DIMENSIONS } from "../services/review/analysisModel.js";

vi.setConfig({ testTimeout: 30_000 });

const ANALYSED_SHA = "a".repeat(40);
const DELIVERED_SHA = "d".repeat(40);
const PR = { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "dev", branch: "feat/x" };
const readPrState = vi.fn(async () => ({ state: "OPEN" as const, headSha: "e".repeat(40), mergeable: "MERGEABLE" as const }));
const state = { dir: "" };

async function load() {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = state.dir;
  vi.doMock("../services/maestro/deliver.js", async () => ({
    ...(await vi.importActual<typeof import("../services/maestro/deliver.js")>("../services/maestro/deliver.js")),
    readPrState,
  }));
  const registry = await import("../services/board/registry.js");
  const project = await registry.createProject({
    name: "widgets", repoFullName: "acme/widgets", cloneUrl: "https://github.com/acme/widgets.git", baseBranch: "main",
  });
  const analysisCard = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: PR.branch, title: "Análise PR #7" });
  await registry.recordCardPr(analysisCard.id, PR);
  const plainCard = await registry.createCard({ projectId: project.id, title: "Login" });
  const reportService = await import("../services/review/analysisReport.js");
  const round1 = {
    headSha: ANALYSED_SHA, summary: "s", refutedCount: 0, findings: [],
    dimensions: ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const })),
  };
  await reportService.recordAnalysisReport(analysisCard.id, { ...round1, stage: "analysed" });
  await reportService.recordAnalysisReport(analysisCard.id, { ...round1, stage: "done", deliveredSha: DELIVERED_SHA });
  const { createMcpServer } = await import("./server.js");
  const { call } = await connectMcpClient(createMcpServer("test"));
  return { analysisCard, plainCard, call, store: await import("../services/review/analysisStore.js") };
}

beforeEach(async () => {
  state.dir = await mkdtemp(join(tmpdir(), "vibehub-analysis-round-tool-"));
  readPrState.mockClear();
});
afterEach(async () => {
  vi.doUnmock("../services/maestro/deliver.js");
  await rm(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("vibehub_analysis_round", () => {
  it("o card de análise pede a rodada e recebe o roteiro para seguir no mesmo turno", async () => {
    const { analysisCard, call, store } = await load();
    const answer = await call("vibehub_analysis_round", { card: analysisCard.id });
    expect(answer).toMatchObject({ round: 2, sinceSha: DELIVERED_SHA });
    expect(answer.prompt).toEqual(expect.stringContaining("[vibehub · análise de PR] rodada 2"));
    expect((await store.getAnalysis(analysisCard.id))?.nextRound?.round).toBe(2);
  });

  it("outro card é recusado com o motivo e nada é gravado", async () => {
    const { analysisCard, plainCard, call, store } = await load();
    const answer = await call("vibehub_analysis_round", { card: plainCard.id });
    expect(answer.error).toEqual(expect.stringContaining("nao_e_analise"));
    expect((await store.getAnalysis(analysisCard.id))?.nextRound).toBeUndefined();
  });
});
