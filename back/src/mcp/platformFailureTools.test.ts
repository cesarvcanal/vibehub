import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const FIXING_PR_MERGED_AT = Date.parse("2026-12-03T04:00:00Z");

interface GithubPullStub { open: boolean; mergedAt?: number; base: string }

const MERGED_INTO_MAIN: GithubPullStub = { open: false, mergedAt: FIXING_PR_MERGED_AT, base: "main" };

async function connect({ configured = true, githubPull = MERGED_INTO_MAIN as GithubPullStub | null, selfRepo = "acme/vibehub" as string | null } = {}) {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-platform-tools-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const readPull = vi.fn(async (_connectionId: string | null | undefined, _owner: string, _repo: string, number: number) => (githubPull ? {
    number, title: `PR ${number}`, url: `https://github.com/acme/vibehub/pull/${number}`, author: "alice", branch: `fix-${number}`,
    fromFork: false, draft: false, updatedAt: "2026-12-03T04:00:00Z", ...githubPull,
  } : null));
  vi.doMock("../services/github/client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../services/github/client.js")>()),
    readPull,
  }));
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  const registry = await import("../services/board/registry.js");
  const selfProject = await registry.createProject({ name: "vibehub", ...(selfRepo ? { repoFullName: selfRepo } : {}), baseBranch: "main" });
  if (configured) await (await import("../services/settings/settings.js")).updateSettings({ selfProjectId: selfProject.id });
  const erpProject = await registry.createProject({ name: "erp-aux" });
  const affectedCard = await registry.createCard({ projectId: erpProject.id, title: "Entregar a tela de estoque" });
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
  const call = (args: Record<string, unknown>) => callTool("vibehub_report_platform_failure", { card: affectedCard.id, ...args });
  return { client, call, callTool, failures, readPull, selfProject, affectedCardId: affectedCard.id };
}

const REPORT = {
  kind: "tool_error", component: "vibehub_deliver",
  symptom: "deliver respondeu merged sem PR", evidence: "resposta: { merged: true, prUrl: null }",
  explanation: "A entrega disse que tinha publicado a mudança, mas nenhum pedido de revisão foi aberto.",
};

afterEach(() => {
  vi.doUnmock("../services/github/client.js");
});

describe("vibehub_report_platform_failure", () => {
  it("registra o relato do agente com o card afetado", async () => {
    const { call, failures, affectedCardId } = await connect();
    expect((await call(REPORT)).json).toMatchObject({ recorded: true, occurrences: 1 });
    expect(await failures.listActivePlatformFailures()).toEqual([
      expect.objectContaining({ source: "agent_report", component: "vibehub_deliver", affectedCardIds: [affectedCardId] }),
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
    const { call, failures, affectedCardId } = await connect();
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
      originCardId: affectedCardId,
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

const GATE_TIMEOUT_FAILURE = {
  source: "backend_error" as const, component: "backend", symptom: "gate timed out", evidence: "mensagem: gate timed out",
};

describe("vibehub_failure_investigation_report", () => {
  async function connectInvestigating(options: Parameters<typeof connect>[0] = {}) {
    const connection = await connect(options);
    const registry = await import("../services/board/registry.js");
    const investigationCard = await registry.createCard({ projectId: connection.selfProject.id, title: "Investigar a falha" });
    const recorded = await connection.failures.recordPlatformFailure(GATE_TIMEOUT_FAILURE, FIXING_PR_MERGED_AT - 60_000);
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
    const { reportInvestigation, affectedCardId } = await connectInvestigating();
    expect((await reportInvestigation({ card: affectedCardId })).json.error).toMatch(/not investigating/);
  });

  it("veredito desconhecido é recusado no schema", async () => {
    const { reportInvestigation } = await connectInvestigating();
    expect((await reportInvestigation({ verdict: "talvez" })).isError).toBe(true);
  });

  const FIXING_PR_URL = "https://github.com/acme/vibehub/pull/459";
  const FIXED_BY_PR = { verdict: "vibehub_bug", fixedByPrUrl: FIXING_PR_URL };

  it.each([
    FIXING_PR_URL,
    "https://github.com/Acme/VibeHub/pull/459",
  ])("PR do vibehub já mergeado no GitHub (%s) fica na conclusão como a correção da falha, com a hora do merge", async (prUrl) => {
    const { reportInvestigation, failures, failureId, readPull } = await connectInvestigating();
    expect((await reportInvestigation({ ...FIXED_BY_PR, fixedByPrUrl: prUrl })).isError).toBe(false);
    expect(readPull.mock.calls.map(([, owner, repo, number]) => [owner, repo, number])).toEqual([["acme", "vibehub", 459]]);
    expect((await failures.getPlatformFailure(failureId)).investigationReport)
      .toMatchObject({ fixedByPrUrl: prUrl, fixedByPrMergedAt: FIXING_PR_MERGED_AT });
  });

  it("lê o PR no GitHub com a conexão GitHub do card de investigação", async () => {
    const { reportInvestigation, readPull } = await connectInvestigating();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ login: "octocat", name: null, email: null }))));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { connection } = await (await import("../services/github/client.js")).connect("personal", "ghp_token");
    await reportInvestigation(FIXED_BY_PR);
    expect(readPull).toHaveBeenCalledWith(connection.id, "acme", "vibehub", 459);
  });

  it.each([
    { githubState: "aberto", githubPull: { open: true, base: "main" }, error: /not merged/ },
    { githubState: "fechado sem merge", githubPull: { open: false, base: "main" }, error: /not merged/ },
    { githubState: "que o GitHub não acha", githubPull: null, error: /could not read .* GitHub connection/ },
    { githubState: "mergeado em outro ramo", githubPull: { ...MERGED_INTO_MAIN, base: "feat/x" }, error: /merged into feat\/x, not into main/ },
  ])("PR $githubState é recusado e a conclusão não é gravada", async ({ githubPull, error }) => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating({ githubPull });
    expect((await reportInvestigation(FIXED_BY_PR)).json.error).toMatch(error);
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("PR mergeado antes de a falha voltar, passada a carência do deploy, é recusado: ele não a corrigiu", async () => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating();
    await failures.recordPlatformFailure(GATE_TIMEOUT_FAILURE, FIXING_PR_MERGED_AT + failures.RESOLVED_GRACE_MS + 1);
    expect((await reportInvestigation(FIXED_BY_PR)).json.error).toMatch(/after the PR was merged/);
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("bug já corrigido por PR de outro card: concluir o card de investigação, sem PR próprio, resolve a falha na hora daquele merge", async () => {
    const { reportInvestigation, failures, failureId, investigationCardId } = await connectInvestigating();
    await reportInvestigation(FIXED_BY_PR);
    const { failureInvestigationService } = await import("../services/platformFailures/investigation.js");
    expect(await failureInvestigationService.settleInvestigationOfCard(investigationCardId)).toMatchObject({ id: failureId, status: "resolved", resolvedAt: FIXING_PR_MERGED_AT });
    expect(await failures.listActivePlatformFailures()).toEqual([]);
  });

  async function deliverPr(cardId: string) {
    const registry = await import("../services/board/registry.js");
    await registry.recordCardPr(cardId, { number: 459, url: FIXING_PR_URL, base: "main", branch: "fix-459" });
  }

  async function concludeCard(cardId: string) {
    const registry = await import("../services/board/registry.js");
    const watch = await import("../services/platformFailures/watch.js");
    onTestFinished(watch.startPlatformFailureWatch());
    const { onCardEvent } = await import("../services/events/cardEvents.js");
    const concluded = new Promise<void>((resolve) => {
      onTestFinished(onCardEvent((event) => {
        if (event.kind === "concluded" && event.cardId === cardId) resolve();
      }));
    });
    await registry.updateCard(cardId, { column: "done" });
    await concluded;
    await watch.waitForPlatformFailureWatch();
  }

  it("PR do próprio card mergeado direto no GitHub, fora do vibehub: concluir o card resolve a falha na hora daquele merge", async () => {
    const { failures, failureId, investigationCardId } = await connectInvestigating();
    await deliverPr(investigationCardId);
    await concludeCard(investigationCardId);
    expect(await failures.getPlatformFailure(failureId)).toMatchObject({ status: "resolved", resolvedAt: FIXING_PR_MERGED_AT });
    expect(await failures.listActivePlatformFailures()).toEqual([]);
  });

  it.each([
    { githubState: "ainda aberto", githubPull: { open: true, base: "main" } },
    { githubState: "fechado sem merge", githubPull: { open: false, base: "main" } },
    { githubState: "que o GitHub não acha", githubPull: null },
    { githubState: "mergeado em outro ramo", githubPull: { ...MERGED_INTO_MAIN, base: "feat/x" } },
  ])("PR do próprio card $githubState: concluir o card mantém a falha na lista do dono", async ({ githubPull }) => {
    const { failures, failureId, investigationCardId } = await connectInvestigating({ githubPull });
    await deliverPr(investigationCardId);
    await concludeCard(investigationCardId);
    expect(await failures.listActivePlatformFailures()).toMatchObject([{ id: failureId, status: "concluded_without_fix" }]);
  });

  it("falha que voltou depois do merge do próprio card, passada a carência do deploy, continua na lista do dono", async () => {
    const { failures, failureId, investigationCardId } = await connectInvestigating();
    await failures.recordPlatformFailure(GATE_TIMEOUT_FAILURE, FIXING_PR_MERGED_AT + failures.RESOLVED_GRACE_MS + 1);
    await deliverPr(investigationCardId);
    await concludeCard(investigationCardId);
    expect(await failures.listActivePlatformFailures()).toMatchObject([{ id: failureId, status: "concluded_without_fix", occurrences: 2 }]);
  });

  it("PR de outra pessoa, anexado ao card só para revisão, não conta como correção da falha", async () => {
    const { failures, failureId, investigationCardId } = await connectInvestigating();
    const registry = await import("../services/board/registry.js");
    await registry.attachCardPrs(investigationCardId, [{ number: 459, url: FIXING_PR_URL, base: "main", branch: "fix-459" }]);
    await concludeCard(investigationCardId);
    expect(await failures.listActivePlatformFailures()).toMatchObject([{ id: failureId, status: "concluded_without_fix" }]);
  });

  it("GitHub fora do ar na conclusão do card: a falha não é dada como sem correção e continua na lista do dono", async () => {
    const { failures, failureId, investigationCardId, readPull } = await connectInvestigating();
    readPull.mockRejectedValueOnce(new Error("GitHub returned 502 while reading the pull request"));
    await deliverPr(investigationCardId);
    await concludeCard(investigationCardId);
    expect(await failures.listActivePlatformFailures()).toMatchObject([{ id: failureId, status: "investigating" }]);
  });

  it("concluir um card que não investiga falha nenhuma não consulta o GitHub", async () => {
    const { selfProject, readPull } = await connectInvestigating();
    const registry = await import("../services/board/registry.js");
    const ordinaryCard = await registry.createCard({ projectId: selfProject.id, title: "Tela nova" });
    await deliverPr(ordinaryCard.id);
    await concludeCard(ordinaryCard.id);
    expect(readPull).not.toHaveBeenCalled();
  });

  it.each([
    { prUrl: "https://github.com/acme/outro-repo/pull/12", selfRepo: "acme/vibehub" },
    { prUrl: "https://example.com/acme/vibehub/pull/459", selfRepo: "acme/vibehub" },
    { prUrl: FIXING_PR_URL, selfRepo: null },
  ])("PR fora do repositório do vibehub ($prUrl, projeto com $selfRepo) é recusado sem consultar o GitHub", async ({ prUrl, selfRepo }) => {
    const { reportInvestigation, failures, failureId, readPull } = await connectInvestigating({ selfRepo });
    expect((await reportInvestigation({ ...FIXED_BY_PR, fixedByPrUrl: prUrl })).json.error).toMatch(/vibehub repository/);
    expect(readPull).not.toHaveBeenCalled();
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it.each([
    { contradiction: "veredito não é bug", fields: { ...FIXED_BY_PR, verdict: "not_a_bug" } },
    { contradiction: "veredito inconclusivo", fields: { ...FIXED_BY_PR, verdict: "inconclusive" } },
    { contradiction: "pergunta ao dono", fields: { ...FIXED_BY_PR, pendingDecision: "Aumentar o prazo da entrega?" } },
  ])("PR que corrigiu a falha junto com $contradiction é recusado, para nada sumir da lista do dono", async ({ fields }) => {
    const { reportInvestigation, failures, failureId, readPull } = await connectInvestigating();
    expect((await reportInvestigation(fields)).json.error).toMatch(/fixedByPrUrl/);
    expect(readPull).not.toHaveBeenCalled();
    expect((await failures.getPlatformFailure(failureId)).investigationReport).toBeUndefined();
  });

  it("mascara token que o agente pôs no texto da conclusão", async () => {
    const { reportInvestigation, failures, failureId } = await connectInvestigating();
    await reportInvestigation({ cause: `token ghp_${"C".repeat(36)} vazou` });
    expect((await failures.getPlatformFailure(failureId)).investigationReport?.cause).not.toContain("C".repeat(36));
  });
});
