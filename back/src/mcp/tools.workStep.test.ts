import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpClient } from "../testkit/mcpClient.js";

async function load() {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-step-summary-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  const registry = await import("../services/board/registry.js");
  registry.resetForTesting();
  const project = await registry.createProject({ name: "widgets" });
  const analysisCard = await registry.createCard({ projectId: project.id, title: "Análise: PR 7" }, {}, { pushBranch: "feat/pr-7" });
  const { workStepStore } = await import("../services/review/workStep.store.js");
  const { workStepTrackerService } = await import("../services/review/workStepTracker.service.js");
  const startCodeReview = async () =>
    await workStepTrackerService.observeEvent(analysisCard.id, { type: "command_agent", agentId: "helper-1", status: "running", description: "/code-review" }, 100);
  const { createMcpServer } = await import("./server.js");
  const { call, client } = await connectMcpClient(createMcpServer("test"));
  return { cardId: analysisCard.id, workStepStore, startCodeReview, call, client };
}

describe("vibehub_step_summary", () => {
  it("frase grava na etapa aberta do card", async () => {
    const env = await load();
    await env.startCodeReview();
    const answer = await env.call("vibehub_step_summary", { card: env.cardId, step: "codeReview", summary: "3 achados: 2 bloqueiam, 1 sugestão" });
    expect(answer).toMatchObject({ cardId: env.cardId, kind: "codeReview", summary: "3 achados: 2 bloqueiam, 1 sugestão" });
    expect(await env.workStepStore.listForAnalysis(env.cardId)).toEqual([expect.objectContaining({ summary: "3 achados: 2 bloqueiam, 1 sugestão" })]);
  });

  it("frase de etapa que não existe volta erro", async () => {
    const env = await load();
    const answer = await env.call("vibehub_step_summary", { card: env.cardId, step: "fixes", summary: "Corrigi dois achados" });
    expect(answer).toEqual({ error: "nenhuma etapa fixes na rodada atual deste card" });
  });

  it("summary acima de 160 caracteres é recusado", async () => {
    const env = await load();
    await env.startCodeReview();
    const refused = await env.client.callTool({
      name: "vibehub_step_summary",
      arguments: { card: env.cardId, step: "codeReview", summary: "x".repeat(161) },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/160/);
    expect(await env.workStepStore.listForAnalysis(env.cardId)).toEqual([expect.not.objectContaining({ summary: expect.anything() })]);
  });
});
