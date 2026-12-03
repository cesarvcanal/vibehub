import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { PrState } from "../services/maestro/deliver.js";

async function connect({ configured = true, githubPrState = "MERGED" as PrState | null, selfRepo = "acme/vibehub" as string | null } = {}) {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-platform-tools-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  vi.doMock("../services/board/registry.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../services/board/registry.js")>()),
    getCard: vi.fn(async (id: string) => (id === "card-1" ? { id, projectId: "p-erp" } : undefined)),
    getProject: vi.fn(async (id: string) => (id === "p-vibehub" ? { id, name: "vibehub", ...(selfRepo ? { repoFullName: selfRepo } : {}) } : undefined)),
  }));
  const readPrState = vi.fn(async () =>
    (githubPrState ? { state: githubPrState, headSha: "e".repeat(40), mergeable: "UNKNOWN" as const } : null));
  vi.doMock("../services/maestro/deliver.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../services/maestro/deliver.js")>()),
    readPrState,
  }));
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  if (configured) await (await import("../services/settings/settings.js")).updateSettings({ selfProjectId: "p-vibehub" });
  const failures = await import("../services/platformFailures/platformFailures.js");
  const { registerPlatformFailureTools } = await import("./platformFailureTools.js");
  const server = new McpServer({ name: "t", version: "1" });
  registerPlatformFailureTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    const text = (response.content as { type: string; text: string }[])[0]!.text;
    const parsed = (() => {
      try {
        return JSON.parse(text) as Record<string, any>;
      } catch {
        return { schemaError: text };
      }
    })();
    return { isError: response.isError === true, json: parsed };
  };
  const call = (args: Record<string, unknown>) => callTool("vibehub_report_platform_failure", args);
  return { client, call, callTool, failures, readPrState };
}

const REPORT = {
  card: "card-1", kind: "tool_error", component: "vibehub_deliver",
  symptom: "deliver respondeu merged sem PR", evidence: "resposta: { merged: true, prUrl: null }",
  explanation: "A entrega disse que tinha publicado a mudança, mas nenhum pedido de revisão foi aberto.",
};

afterEach(() => {
  vi.doUnmock("../services/board/registry.js");
  vi.doUnmock("../services/maestro/deliver.js");
});

describe("vibehub_report_platform_failure", () => {
  it("registra o relato do agente com o card afetado", async () => {
    const { call, failures } = await connect();
    expect((await call(REPORT)).json).toMatchObject({ recorded: true, occurrences: 1 });
    expect(await failures.listActivePlatformFailures()).toEqual([
      expect.objectContaining({ source: "agent_report", component: "vibehub_deliver", affectedCardIds: ["card-1"] }),
    ]);
  });

  it("mascara token que o agente pôs na evidência", async () => {
    const { call, failures } = await connect();
    await call({ ...REPORT, evidence: `git disse: x-access-token:${"z".repeat(40)}@github.com` });
    expect((await failures.listActivePlatformFailures())[0]!.evidence).not.toContain("z".repeat(40));
  });

  it("mascara token que o agente pôs no componente", async () => {
    const { call, failures } = await connect();
    await call({ ...REPORT, component: `ghp_${"A".repeat(36)}` });
    expect((await failures.listActivePlatformFailures())[0]!.component).not.toContain("A".repeat(36));
  });

  it("sem projeto do vibehub configurado, recusa dizendo onde configurar", async () => {
    const { call } = await connect({ configured: false });
    expect((await call(REPORT)).json.error).toMatch(/Settings/);
  });

  it("lentidão sem medição é recusada", async () => {
    const { call, failures } = await connect();
    expect((await call({ ...REPORT, kind: "measured_slowness" })).json.error).toMatch(/measuredMs/);
    expect(await failures.listActivePlatformFailures()).toEqual([]);
  });

  it("card que não existe é recusado", async () => {
    const { call } = await connect();
    expect((await call({ ...REPORT, card: "ghost" })).json.error).toMatch(/card/);
  });

  it("relato sem evidência é recusado no schema", async () => {
    const { call } = await connect();
    expect((await call({ ...REPORT, evidence: "" })).isError).toBe(true);
  });

  it("relato sem explicação leiga é recusado no schema", async () => {
    const { call } = await connect();
    const { explanation: _explanation, ...withoutExplanation } = REPORT;
    expect((await call(withoutExplanation)).isError).toBe(true);
  });

  it("registra a queixa do usuário com a explicação leiga e o card de origem", async () => {
    const { call, failures } = await connect();
    const complaint = {
      ...REPORT,
      kind: "user_report",
      component: "usage-meter",
      symptom: "medidor semanal mostra a conta Claude anterior",
      evidence: "a pessoa disse: está 57% mas troquei de conta; GET /api/usage devolve 3% para a conta nova",
      explanation: "O medidor de uso no topo do card mostrou o consumo da conta Claude anterior depois da troca de conta.",
      hypothesis: "cache do front",
    };
    expect((await call(complaint)).json).toMatchObject({ recorded: true });
    expect(await failures.listActivePlatformFailures()).toEqual([expect.objectContaining({
      symptom: "user_report: medidor semanal mostra a conta Claude anterior",
      explanation: complaint.explanation,
      originCardId: "card-1",
    })]);
  });

  it("aceita inconsistência que o próprio agente notou", async () => {
    const { call } = await connect();
    expect((await call({ ...REPORT, kind: "inconsistency" })).json).toMatchObject({ recorded: true });
  });

  it("mascara token que o agente pôs na explicação", async () => {
    const { call, failures } = await connect();
    await call({ ...REPORT, explanation: `use o token ghp_${"B".repeat(36)}` });
    expect((await failures.listActivePlatformFailures())[0]!.explanation).not.toContain("B".repeat(36));
  });

  it("relato de falha que o dono já descartou responde dismissed", async () => {
    const { call, failures } = await connect();
    await call(REPORT);
    await failures.dismissPlatformFailure((await failures.listActivePlatformFailures())[0]!.id);
    expect((await call(REPORT)).json).toEqual({ recorded: false, reason: "dismissed" });
  });

  it("com o teto de falhas ativas cheio, responde cap", async () => {
    const { call, failures } = await connect();
    for (const index of Array.from({ length: failures.ACTIVE_FAILURES_CAP }, (_unused, position) => position)) {
      await call({ ...REPORT, component: `part-${String.fromCharCode(97 + (index % 26))}${Math.floor(index / 26)}` });
    }
    expect((await call({ ...REPORT, component: "brand-new" })).json).toEqual({ recorded: false, reason: "cap" });
  });
});

const INVESTIGATION_REPORT = {
  card: "investigation-card", verdict: "not_a_bug",
  conclusion: "O gate parou a suíte no prazo, como deve.",
  howItHappened: "O projeto não tem gate próprio e o npm test inteiro passou de 10 min.",
  cause: "Suíte lenta do projeto.",
  resolution: "Criar um gate só dos testes afetados no projeto.",
};

describe("vibehub_failure_investigation_report", () => {
  async function connectInvestigating(options: Parameters<typeof connect>[0] = {}) {
    const connection = await connect(options);
    const recorded = await connection.failures.recordPlatformFailure({
      source: "backend_error", component: "backend", symptom: "gate timed out", evidence: "mensagem: gate timed out",
    });
    await connection.failures.claimPlatformFailureInvestigation(recorded!.id);
    await connection.failures.setPlatformFailureInvestigationCard(recorded!.id, "investigation-card");
    return { ...connection, failureId: recorded!.id };
  }

  it("grava a conclusão na falha que o card investiga", async () => {
    const { callTool, failures, failureId } = await connectInvestigating();
    const answer = await callTool("vibehub_failure_investigation_report", { ...INVESTIGATION_REPORT, pendingDecision: "Tratar como vermelho do projeto?" });
    expect(answer.json).toMatchObject({ id: failureId, investigationReport: { verdict: "not_a_bug" } });
    const { card: _card, ...reportFields } = INVESTIGATION_REPORT;
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toMatchObject({
      ...reportFields, pendingDecision: "Tratar como vermelho do projeto?",
    });
  });

  it("card que não investiga falha nenhuma é recusado dizendo o motivo", async () => {
    const { callTool } = await connectInvestigating();
    expect((await callTool("vibehub_failure_investigation_report", { ...INVESTIGATION_REPORT, card: "card-1" })).json.error)
      .toMatch(/not investigating/);
  });

  it("veredito desconhecido é recusado no schema", async () => {
    const { callTool } = await connectInvestigating();
    expect((await callTool("vibehub_failure_investigation_report", { ...INVESTIGATION_REPORT, verdict: "talvez" })).isError).toBe(true);
  });

  const FIXING_PR_URL = "https://github.com/acme/vibehub/pull/459";
  const FIXED_BY_PR_REPORT = { ...INVESTIGATION_REPORT, verdict: "vibehub_bug", fixedByPrUrl: FIXING_PR_URL };

  it.each([
    FIXING_PR_URL,
    "https://github.com/Acme/VibeHub/pull/459",
  ])("PR do vibehub já mergeado no GitHub (%s) fica na conclusão como a correção da falha", async (prUrl) => {
    const { callTool, failures, failureId, readPrState } = await connectInvestigating();
    const answer = await callTool("vibehub_failure_investigation_report", { ...FIXED_BY_PR_REPORT, fixedByPrUrl: prUrl });
    expect(answer.isError).toBe(false);
    expect(readPrState).toHaveBeenCalledWith("investigation-card", prUrl);
    expect((await failures.getPlatformFailure(failureId)).investigationReport?.fixedByPrUrl).toBe(prUrl);
  });

  it.each([
    { githubPrState: "OPEN" as const, error: /not merged/ },
    { githubPrState: "CLOSED" as const, error: /not merged/ },
    { githubPrState: null, error: /could not read .* GitHub connection/ },
  ])("PR que o GitHub não mostra mergeado ($githubPrState) é recusado e a conclusão não é gravada", async ({ githubPrState, error }) => {
    const { callTool, failures, failureId } = await connectInvestigating({ githubPrState });
    expect((await callTool("vibehub_failure_investigation_report", FIXED_BY_PR_REPORT)).json.error).toMatch(error);
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it.each([
    { prUrl: "https://github.com/acme/outro-repo/pull/12", selfRepo: "acme/vibehub" },
    { prUrl: "https://example.com/acme/vibehub/pull/459", selfRepo: "acme/vibehub" },
    { prUrl: FIXING_PR_URL, selfRepo: null },
  ])("PR fora do repositório do vibehub ($prUrl, projeto com $selfRepo) é recusado sem consultar o GitHub", async ({ prUrl, selfRepo }) => {
    const { callTool, failures, failureId, readPrState } = await connectInvestigating({ selfRepo });
    expect((await callTool("vibehub_failure_investigation_report", { ...FIXED_BY_PR_REPORT, fixedByPrUrl: prUrl })).json.error)
      .toMatch(/vibehub repository/);
    expect(readPrState).not.toHaveBeenCalled();
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it.each([
    { contradiction: "veredito não é bug", report: { ...FIXED_BY_PR_REPORT, verdict: "not_a_bug" } },
    { contradiction: "veredito inconclusivo", report: { ...FIXED_BY_PR_REPORT, verdict: "inconclusive" } },
    { contradiction: "pergunta ao dono", report: { ...FIXED_BY_PR_REPORT, pendingDecision: "Aumentar o prazo da entrega?" } },
  ])("PR que corrigiu a falha junto com $contradiction é recusado, para nada sumir da lista do dono", async ({ report }) => {
    const { callTool, failures, failureId, readPrState } = await connectInvestigating();
    expect((await callTool("vibehub_failure_investigation_report", report)).json.error).toMatch(/fixedByPrUrl/);
    expect(readPrState).not.toHaveBeenCalled();
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("mascara token que o agente pôs no texto da conclusão", async () => {
    const { callTool, failures, failureId } = await connectInvestigating();
    await callTool("vibehub_failure_investigation_report", { ...INVESTIGATION_REPORT, cause: `token ghp_${"C".repeat(36)} vazou` });
    expect((await failures.getPlatformFailure(failureId)).investigationReport?.cause).not.toContain("C".repeat(36));
  });
});
