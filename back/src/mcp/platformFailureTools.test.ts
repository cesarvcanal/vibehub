import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

interface PullStub { url: string; mergedAt?: number; base?: string }

async function connect({ configured = true, pulls = {} }: { configured?: boolean; pulls?: Record<number, PullStub> } = {}) {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-platform-tools-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  vi.doMock("../services/board/registry.js", async (importOriginal) => {
    const registry = await importOriginal<typeof import("../services/board/registry.js")>();
    return { ...registry, getCard: vi.fn(async (id: string) => (id === "card-1" ? { id, projectId: "p-erp" } : await registry.getCard(id))) };
  });
  const readPull = vi.fn(async (_connectionId: unknown, _owner: string, _repo: string, number: number) => {
    const pull = pulls[number];
    if (!pull) return null;
    return {
      number, title: `PR ${number}`, author: "alice", branch: `fix-${number}`, base: "main", fromFork: false, draft: false,
      updatedAt: "2026-12-01T19:13:20Z", open: pull.mergedAt === undefined, ...pull,
    };
  });
  vi.doMock("../services/github/client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../services/github/client.js")>()),
    readPull,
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
  return { client, call, callTool, failures, readPull };
}

const REPORT = {
  card: "card-1", kind: "tool_error", component: "vibehub_deliver",
  symptom: "deliver respondeu merged sem PR", evidence: "resposta: { merged: true, prUrl: null }",
  explanation: "A entrega disse que tinha publicado a mudança, mas nenhum pedido de revisão foi aberto.",
};

afterEach(() => {
  vi.doUnmock("../services/board/registry.js");
  vi.doUnmock("../services/github/client.js");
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
  verdict: "not_a_bug",
  conclusion: "O gate parou a suíte no prazo, como deve.",
  howItHappened: "O projeto não tem gate próprio e o npm test inteiro passou de 10 min.",
  cause: "Suíte lenta do projeto.",
  resolution: "Criar um gate só dos testes afetados no projeto.",
};

describe("vibehub_failure_investigation_report", () => {
  async function connectInvestigating({ repoFullName = "acme/vibehub", ...options }: Parameters<typeof connect>[0] & { repoFullName?: string } = {}) {
    const connection = await connect(options);
    const registry = await import("../services/board/registry.js");
    const project = await registry.createProject({ name: "vibehub", repoFullName, baseBranch: "main" });
    const investigationCard = await registry.createCard({ projectId: project.id, title: "Investigar a falha" });
    const recorded = await connection.failures.recordPlatformFailure({
      source: "backend_error", component: "backend", symptom: "gate timed out", evidence: "mensagem: gate timed out",
    });
    await connection.failures.claimPlatformFailureInvestigation(recorded!.id);
    await connection.failures.setPlatformFailureInvestigationCard(recorded!.id, investigationCard.id);
    const reportInvestigation = (fields: Record<string, unknown> = {}) =>
      connection.callTool("vibehub_failure_investigation_report", { ...INVESTIGATION_REPORT, card: investigationCard.id, ...fields });
    return { ...connection, failureId: recorded!.id, investigationCardId: investigationCard.id, reportInvestigation };
  }

  it("grava a conclusão na falha que o card investiga", async () => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating();
    const answer = await reportInvestigation({ pendingDecision: "Tratar como vermelho do projeto?" });
    expect(answer.json).toMatchObject({ id: failureId, investigationReport: { verdict: "not_a_bug" } });
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toMatchObject({
      ...INVESTIGATION_REPORT, pendingDecision: "Tratar como vermelho do projeto?",
    });
  });

  it("card que não investiga falha nenhuma é recusado dizendo o motivo", async () => {
    const { reportInvestigation } = await connectInvestigating();
    expect((await reportInvestigation({ card: "card-1" })).json.error).toMatch(/not investigating/);
  });

  it("veredito desconhecido é recusado no schema", async () => {
    const { reportInvestigation } = await connectInvestigating();
    expect((await reportInvestigation({ verdict: "talvez" })).isError).toBe(true);
  });

  const FIXED_BY_PR = { verdict: "vibehub_bug", fixedByPrNumber: 452 };
  const MERGE_OF_452 = Date.now();
  const MERGED_PR_452 = { 452: { url: "https://github.com/acme/vibehub/pull/452", mergedAt: MERGE_OF_452 } };

  it("bug já corrigido por um PR mergeado grava a hora do merge lida no GitHub do repositório do card, com a conexão GitHub do card", async () => {
    const { reportInvestigation, failures, failureId, readPull } = await connectInvestigating({ pulls: MERGED_PR_452 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ login: "octocat", name: null, email: null }))));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { connection } = await (await import("../services/github/client.js")).connect("personal", "ghp_token");
    expect((await reportInvestigation(FIXED_BY_PR)).isError).toBe(false);
    expect(readPull).toHaveBeenCalledWith(connection.id, "acme", "vibehub", 452);
    expect((await failures.getPlatformFailure(failureId)).investigationReport?.fixedByPrMergedAt).toBe(MERGE_OF_452);
  });

  it("bug já corrigido por PR de outro card: concluir o card de investigação, sem PR próprio, resolve a falha na hora daquele merge", async () => {
    const { reportInvestigation, failures, failureId, investigationCardId } = await connectInvestigating({ pulls: MERGED_PR_452 });
    await reportInvestigation(FIXED_BY_PR);
    const { settleInvestigationOfCard } = await import("../services/platformFailures/investigation.js");
    expect(await settleInvestigationOfCard(investigationCardId)).toMatchObject({ id: failureId, status: "resolved", resolvedAt: MERGE_OF_452 });
    expect(await failures.listActivePlatformFailures()).toEqual([]);
  });

  it("card que não investiga falha nenhuma é recusado por isso, sem ler o PR no GitHub", async () => {
    const { reportInvestigation, readPull } = await connectInvestigating({ pulls: MERGED_PR_452 });
    expect((await reportInvestigation({ ...FIXED_BY_PR, card: "card-1" })).json.error).toMatch(/not investigating/);
    expect(readPull).not.toHaveBeenCalled();
  });

  it.each([
    ["ainda aberto", { 452: { url: "https://github.com/acme/vibehub/pull/452" } }, /452.*not merged/],
    ["que o GitHub não conhece", {}, /452.*not found/],
    ["mergeado num ramo que não é o do projeto", { 452: { ...MERGED_PR_452[452], base: "feat/x" } }, /452.*merged into feat\/x, not into main/],
  ])("PR %s é recusado dizendo o motivo, sem gravar a conclusão", async (_case, pulls, reason) => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating({ pulls });
    expect((await reportInvestigation(FIXED_BY_PR)).json.error).toMatch(reason);
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("card cujo projeto não tem repositório no GitHub é recusado por isso, sem gravar a conclusão", async () => {
    const { reportInvestigation, failures, failureId, readPull } = await connectInvestigating({ pulls: MERGED_PR_452, repoFullName: "" });
    expect((await reportInvestigation(FIXED_BY_PR)).json.error).toMatch(/no GitHub repository/);
    expect(readPull).not.toHaveBeenCalled();
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("card de investigação apagado do quadro é recusado por isso, sem ler o PR no GitHub", async () => {
    const { reportInvestigation, failures, readPull } = await connectInvestigating({ pulls: MERGED_PR_452 });
    const orphanFailure = await failures.recordPlatformFailure({
      source: "backend_error", component: "backend", symptom: "driver gone", evidence: "mensagem: driver gone",
    });
    await failures.claimPlatformFailureInvestigation(orphanFailure!.id);
    await failures.setPlatformFailureInvestigationCard(orphanFailure!.id, "deleted-card");
    expect((await reportInvestigation({ ...FIXED_BY_PR, card: "deleted-card" })).json.error).toMatch(/card deleted-card not found/);
    expect(readPull).not.toHaveBeenCalled();
  });

  it.each(["not_a_bug", "inconclusive"])("PR que corrigiu com veredito %s é recusado: só um bug do vibehub tem correção", async (verdict) => {
    const { reportInvestigation, readPull } = await connectInvestigating({ pulls: MERGED_PR_452 });
    expect((await reportInvestigation({ ...FIXED_BY_PR, verdict })).json.error).toMatch(/vibehub_bug/);
    expect(readPull).not.toHaveBeenCalled();
  });

  it("mascara token que o agente pôs no texto da conclusão", async () => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating();
    await reportInvestigation({ cause: `token ghp_${"C".repeat(36)} vazou` });
    expect((await failures.getPlatformFailure(failureId)).investigationReport?.cause).not.toContain("C".repeat(36));
  });
});
