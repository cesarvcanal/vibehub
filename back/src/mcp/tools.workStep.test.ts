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
  const { workStepStore } = await import("../services/review/workStep.store.js");
  const { createMcpServer } = await import("./server.js");
  const { call, client } = await connectMcpClient(createMcpServer("test"));
  return { workStepStore, call, client };
}

describe("vibehub_step_summary", () => {
  it("frase grava na etapa aberta do card", async () => {
    const env = await load();
    await env.workStepStore.startStep({ cardId: "c1", flow: { kind: "analysis" }, round: 1, kind: "codeReview", startedAt: 100 });
    const answer = await env.call("vibehub_step_summary", { card: "c1", step: "codeReview", summary: "3 achados: 2 bloqueiam, 1 sugestão" });
    expect(answer).toMatchObject({ cardId: "c1", kind: "codeReview", summary: "3 achados: 2 bloqueiam, 1 sugestão" });
    expect(await env.workStepStore.listForAnalysis("c1")).toEqual([expect.objectContaining({ summary: "3 achados: 2 bloqueiam, 1 sugestão" })]);
  });

  it("frase de etapa que não existe volta erro", async () => {
    const env = await load();
    const answer = await env.call("vibehub_step_summary", { card: "c1", step: "fixes", summary: "Corrigi dois achados" });
    expect(answer).toEqual({ error: "nenhuma etapa fixes neste card" });
  });

  it("summary acima de 160 caracteres é recusado", async () => {
    const env = await load();
    await env.workStepStore.startStep({ cardId: "c1", flow: { kind: "analysis" }, round: 1, kind: "codeReview", startedAt: 100 });
    const refused = await env.client.callTool({
      name: "vibehub_step_summary",
      arguments: { card: "c1", step: "codeReview", summary: "x".repeat(161) },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/160/);
    expect(await env.workStepStore.listForAnalysis("c1")).toEqual([expect.not.objectContaining({ summary: expect.anything() })]);
  });
});
