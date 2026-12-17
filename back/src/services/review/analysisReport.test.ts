import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANALYSIS_DIMENSIONS, LEGACY_ANALYSIS_DIMENSIONS, analysisVerdict, type AnalysisReport } from "./analysisModel.js";
import type { AnalysisReportInput } from "./analysisReport.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = "b".repeat(40);
const PR = { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "dev", branch: "feat/x" };

async function load() {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-analysis-report-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "";
  const registry = await import("../board/registry.js");
  registry.resetForTesting();
  const project = await registry.createProject({
    name: "widgets", repoFullName: "acme/widgets", cloneUrl: "https://github.com/acme/widgets.git", baseBranch: "main",
  });
  const analysisCard = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat/x", title: "Análise PR #7" });
  await registry.recordCardPr(analysisCard.id, PR);
  const plainCard = await registry.createCard({ projectId: project.id, title: "Login" });
  await registry.recordCardPr(plainCard.id, { ...PR, number: 8, url: "https://github.com/acme/widgets/pull/8" });
  return {
    analysisCard, plainCard,
    reportService: await import("./analysisReport.js"),
    store: await import("./analysisStore.js"),
    events: await import("../events/cardEvents.js"),
  };
}

const DELIVERED_SHA = "d".repeat(40);

const input = (over: Partial<AnalysisReportInput> = {}): AnalysisReportInput => ({
  headSha: SHA, stage: "analysed", summary: "2 achados", refutedCount: 3,
  dimensions: [{ key: "codeReview", status: "ran" }], findings: [],
  ...(over.stage === "done" ? { deliveredSha: DELIVERED_SHA } : {}), ...over,
});

async function parseToolInput(toolArguments: Record<string, unknown>): Promise<AnalysisReportInput> {
  const { analysisReportInput } = await import("../../mcp/tools.js");
  const { card: _card, ...parsed } = analysisReportInput.parse({ card: "card-da-ferramenta", ...toolArguments });
  return parsed;
}

async function saveAnalysedBeforeDeploy(
  store: typeof import("./analysisStore.js"), cardId: string, recorded: Pick<AnalysisReport, "dimensions" | "findings">,
): Promise<void> {
  const report: AnalysisReport = {
    cardId, prUrl: PR.url, prNumber: PR.number, analysedSha: SHA, stage: "analysed", summary: "s", refutedCount: 2, updatedAt: 1, ...recorded,
  };
  await store.saveAnalysis(cardId, () => ({ report, archiveCurrent: false }));
}

const blockingFinding = {
  id: "f1", severity: "blocking" as const, title: "t", problem: "p", fix: "x", dimension: "codeReview" as const, status: "open" as const,
  proof: { kind: "scenario" as const, ref: "a.ts:1" },
};

describe("relatório da análise pela ferramenta do card", () => {
  it("o card de análise grava o relatório com a PR que ele analisa", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    expect(await store.getAnalysis(analysisCard.id)).toMatchObject({
      cardId: analysisCard.id, prUrl: PR.url, prNumber: 7, analysedSha: SHA, stage: "analysed", refutedCount: 3,
    });
  });

  it("card que não é de análise é recusado mesmo com PR, e nada é gravado", async () => {
    const { plainCard, reportService, store } = await load();
    await expect(reportService.recordAnalysisReport(plainCard.id, input())).rejects.toThrow(/não é um card de análise/);
    expect(await store.getAnalysis(plainCard.id)).toBeUndefined();
  });

  it("card inexistente é recusado", async () => {
    const { reportService } = await load();
    await expect(reportService.recordAnalysisReport("nao-existe", input())).rejects.toThrow(/card não encontrado/);
  });

  it("chamar done de novo não duplica o aviso no card", async () => {
    const { analysisCard, reportService, events } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }));
    const cardMessages = (await events.eventsAfter(0)).events.filter((event) => event.cardId === analysisCard.id && event.kind === "message");
    expect(cardMessages).toHaveLength(2);
  });

  it("frota indisponível vira aviso de alerta no card, com o motivo", async () => {
    const { analysisCard, reportService, events } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "fleet_unavailable", unavailableReason: "Workflow desligado" }));
    const cardMessage = (await events.eventsAfter(0)).events.find((event) => event.cardId === analysisCard.id && event.kind === "message");
    expect(cardMessage).toMatchObject({ severity: "warning" });
    expect(cardMessage?.text).toBe(`A análise do PR #${PR.number} não rodou o /code-review: Workflow desligado`);
  });

  it("frota indisponível conclui o card e solta a PR: nenhum card de análise aberto a segura", async () => {
    const { analysisCard, reportService } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "fleet_unavailable", unavailableReason: "Workflow desligado" }));
    const registry = await import("../board/registry.js");
    expect((await registry.getCard(analysisCard.id))?.column).toBe("done");
    expect(registry.openAnalysisCards(await registry.listCards(analysisCard.projectId), PR.url)).toEqual([]);
  });

  it.each([[["analysed"]], [["analysed", "done"]]] as const)("relatório %j não move o card", async (stages) => {
    const { analysisCard, reportService } = await load();
    for (const stage of stages) await reportService.recordAnalysisReport(analysisCard.id, input({ stage }));
    const registry = await import("../board/registry.js");
    expect((await registry.getCard(analysisCard.id))?.column).toBe(analysisCard.column);
  });

  it("relatório done que perde um achado do analysed é recusado", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ findings: [blockingFinding] }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", findings: [] }))).rejects.toThrow(/f1/);
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("analysed");
  });

  it("relatório done que acrescenta um achado que o analysed não trouxe é recusado: o done não reescreve a frota", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ findings: [blockingFinding] }));
    const addedFinding = { ...blockingFinding, id: "f2", severity: "suggestion" as const };
    const doneWithAddedFinding = input({ stage: "done", findings: [blockingFinding, addedFinding] });
    await expect(reportService.recordAnalysisReport(analysisCard.id, doneWithAddedFinding)).rejects.toThrow(/f2.*mudando só status, commit, prDescriptionChange ou decision/);
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("analysed");
  });

  it("a pessoa decide a dúvida depois do done: um novo done com a dúvida decidida é gravado e a análise fica apta", async () => {
    const { analysisCard, reportService, store } = await load();
    const openQuestion = { ...blockingFinding, severity: "question" as const };
    const everyDimension = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: everyDimension, findings: [openQuestion] }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: everyDimension, findings: [openQuestion] }));
    expect(analysisVerdict((await store.getAnalysis(analysisCard.id))!)).toBe("not_apt");

    const decidedQuestion = { ...openQuestion, status: "decided" as const, decision: "fica como está: o cliente pediu assim" };
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: everyDimension, findings: [decidedQuestion] }));

    const saved = (await store.getAnalysis(analysisCard.id))!;
    expect(saved.findings).toEqual([decidedQuestion]);
    expect(analysisVerdict(saved)).toBe("apt");
  });

  it("dois analysed ao mesmo tempo: um é recusado e o gravado é o que foi aceito", async () => {
    const { analysisCard, reportService, store } = await load();
    const secondFinding = { ...blockingFinding, id: "f2" };
    const outcomes = await Promise.allSettled([
      reportService.recordAnalysisReport(analysisCard.id, input({ findings: [blockingFinding] })),
      reportService.recordAnalysisReport(analysisCard.id, input({ findings: [secondFinding] })),
    ]);
    const acceptedReports = outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
    const refusals = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [String(outcome.reason)] : []));
    expect(refusals).toEqual([expect.stringMatching(/analysed já foi gravado/)]);
    expect((await store.getAnalysis(analysisCard.id))?.findings).toEqual(acceptedReports[0]!.findings);
  });

  it("relatório done que perde o unverifiedCount do analysed é recusado; o mesmo done com ele é gravado", async () => {
    const { analysisCard, reportService, store } = await load();
    const dimensionsWithUnverifiedReview = [{ key: "codeReview" as const, status: "ran" as const, unverifiedCount: 3, reason: "3 achados acima do teto" }];
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: dimensionsWithUnverifiedReview }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: [{ key: "codeReview", status: "ran" }] })))
      .rejects.toThrow(/codeReview/);
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: dimensionsWithUnverifiedReview }));
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("done");
  });

  it.each([
    ["rebaixa a severity de um achado", { findings: [{ ...blockingFinding, severity: "suggestion" as const }] }, /f1/],
    ["muda a dimensão de um achado", { findings: [{ ...blockingFinding, dimension: "simplify" as const }] }, /f1/],
    ["troca o estado de uma dimensão que rodou", {
      dimensions: [{ key: "codeReview" as const, status: "skipped" as const, reason: "x" }, { key: "simplify" as const, status: "not_run" as const, reason: "sem resposta" }],
    }, /codeReview/],
  ])("relatório done que %s do analysed é recusado: o veredito não sai do que o card reescreve", async (_case, doneOver, named) => {
    const { analysisCard, reportService } = await load();
    const dimensions = [{ key: "codeReview" as const, status: "ran" as const }, { key: "simplify" as const, status: "not_run" as const, reason: "sem resposta" }];
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions, findings: [blockingFinding] }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions, findings: [blockingFinding], ...doneOver })))
      .rejects.toThrow(named);
  });

  it.each([
    ["ran", "ran" as const],
    ["skipped", "skipped" as const],
  ])("done conclui a simplificação que ainda não tinha rodado no analysed (%s)", async (_case, simplifyStatus) => {
    const { analysisCard, reportService, store } = await load();
    const pendingSimplify = [{ key: "codeReview" as const, status: "ran" as const }, { key: "simplify" as const, status: "not_run" as const, reason: "roda depois das correções" }];
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: pendingSimplify }));
    const finishedSimplify = [{ key: "codeReview" as const, status: "ran" as const }, { key: "simplify" as const, status: simplifyStatus }];
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: finishedSimplify }));
    expect(analysisVerdict((await store.getAnalysis(analysisCard.id))!)).toBe("apt");
  });

  it("done não promove o code review que não rodou no analysed: só a simplificação roda depois dele", async () => {
    const { analysisCard, reportService } = await load();
    const reviewNotRun = [{ key: "codeReview" as const, status: "not_run" as const, reason: "sem resposta" }, { key: "simplify" as const, status: "not_run" as const, reason: "roda depois das correções" }];
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: reviewNotRun }));
    const everyDimensionRan = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: everyDimensionRan })))
      .rejects.toThrow(/dimensão codeReview/);
  });

  it("done não volta uma dimensão que rodou para não rodada", async () => {
    const { analysisCard, reportService } = await load();
    const everyDimensionRan = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: everyDimensionRan }));
    const simplifyUndone = [{ key: "codeReview" as const, status: "ran" as const }, { key: "simplify" as const, status: "not_run" as const, reason: "x" }];
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: simplifyUndone })))
      .rejects.toThrow(/simplify/);
  });

  it("relatório done que acrescenta como ran uma dimensão ausente do analysed é recusado: ausente conta como não rodou", async () => {
    const { analysisCard, reportService } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    const everyDimensionRan = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: everyDimensionRan })))
      .rejects.toThrow(/simplify/);
  });

  it("done de uma análise começada com as dimensões antigas que troca o estado de uma delas é recusado", async () => {
    const { analysisCard, reportService, store } = await load();
    const legacyDimensions = [{ key: "correctness" as const, status: "ran" as const }, { key: "security" as const, status: "not_run" as const, reason: "sem resposta" }];
    await saveAnalysedBeforeDeploy(store, analysisCard.id, { dimensions: legacyDimensions, findings: [] });
    const correctnessSkipped = [{ key: "correctness" as const, status: "skipped" as const, reason: "x" }, legacyDimensions[1]!];
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: correctnessSkipped })))
      .rejects.toThrow(/dimensão correctness/);
  });

  it("análise com o analysed das 6 dimensões antigas, gravado antes do deploy, fecha o done com as mesmas dimensões", async () => {
    const { analysisCard, reportService, store } = await load();
    const legacyDimensions = LEGACY_ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    const legacyFinding = { ...blockingFinding, dimension: "security" as const };
    await saveAnalysedBeforeDeploy(store, analysisCard.id, { dimensions: legacyDimensions, findings: [legacyFinding] });
    const done = await parseToolInput({
      headSha: SHA, stage: "done", deliveredSha: DELIVERED_SHA, summary: "s", refutedCount: 2,
      dimensions: legacyDimensions, findings: [{ ...legacyFinding, scope: "pr", status: "fixed", commit: "abc1234" }],
    });
    await reportService.recordAnalysisReport(analysisCard.id, done);
    const saved = (await store.getAnalysis(analysisCard.id))!;
    expect(saved.stage).toBe("done");
    expect(analysisVerdict(saved)).toBe("apt");
  });

  it("done sobre o analysed da frota antiga fecha sem scope nem recomendação, que a frota antiga não pedia", async () => {
    const { analysisCard, reportService, store } = await load();
    const legacyDimensions = LEGACY_ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
    const legacyBlocking = { ...blockingFinding, dimension: "security" as const };
    const legacySuggestion = { ...blockingFinding, id: "f2", severity: "suggestion" as const, dimension: "tests" as const };
    await saveAnalysedBeforeDeploy(store, analysisCard.id, { dimensions: legacyDimensions, findings: [legacyBlocking, legacySuggestion] });
    const done = await parseToolInput({
      headSha: SHA, stage: "done", deliveredSha: DELIVERED_SHA, summary: "s", refutedCount: 2,
      dimensions: legacyDimensions, findings: [{ ...legacyBlocking, status: "fixed", commit: "abc1234" }, legacySuggestion],
    });
    await reportService.recordAnalysisReport(analysisCard.id, done);
    expect((await store.getAnalysis(analysisCard.id))!.stage).toBe("done");
  });

  it("done sobre o analysed atual sem scope nem recomendação continua recusado na entrada, com o campo que falta", async () => {
    const unscopedSuggestion = { ...blockingFinding, severity: "suggestion" };
    const done = parseToolInput({
      headSha: SHA, stage: "done", deliveredSha: DELIVERED_SHA, summary: "s", refutedCount: 2,
      dimensions: ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" })), findings: [unscopedSuggestion],
    });
    await expect(done).rejects.toThrow(/scope is required[\s\S]*recommendation is required/);
  });

  it.each([
    ["analysed", { findings: [{ ...blockingFinding, dimension: "security", scope: "pr" }] }],
    ["fleet_unavailable", { unavailableReason: "CLI antigo", findings: [] }],
  ] as const)(
    "%s de um card que ainda rodava a frota antiga no deploy, só com as dimensões antigas, é gravado",
    async (stage, over) => {
      const { analysisCard, reportService, store } = await load();
      const legacyDimensions = LEGACY_ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" }));
      await reportService.recordAnalysisReport(
        analysisCard.id,
        await parseToolInput({ headSha: SHA, stage, summary: "s", dimensions: legacyDimensions, ...over }),
      );
      const saved = (await store.getAnalysis(analysisCard.id))!;
      expect(saved.stage).toBe(stage);
      expect(saved.dimensions.map((run) => run.key)).toEqual([...LEGACY_ANALYSIS_DIMENSIONS]);
      expect(saved.findings.map((finding) => finding.dimension)).toEqual(over.findings.map((finding) => finding.dimension));
    },
  );

  it.each([["analysed", {}], ["fleet_unavailable", { unavailableReason: "CLI antigo" }]] as const)(
    "%s que mistura dimensão antiga com fonte nova é recusado, e nada é gravado",
    async (stage, over) => {
      const { analysisCard, reportService, store } = await load();
      const report = async () => await reportService.recordAnalysisReport(
        analysisCard.id,
        await parseToolInput({
          headSha: SHA, stage, summary: "s", dimensions: [{ key: "codeReview", status: "ran" }, { key: "security", status: "ran" }], findings: [], ...over,
        }),
      );
      await expect(report()).rejects.toThrow(/dimensão security.*codeReview e simplify/);
      expect(await store.getAnalysis(analysisCard.id)).toBeUndefined();
    },
  );

  it("analysed da frota antiga com um achado numa fonte nova é recusado: o achado não apareceria sob nenhuma dimensão", async () => {
    const { analysisCard, reportService, store } = await load();
    const analysed = await parseToolInput({
      headSha: SHA, stage: "analysed", summary: "s", dimensions: LEGACY_ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" })),
      findings: [{ ...blockingFinding, scope: "pr" }],
    });
    await expect(reportService.recordAnalysisReport(analysisCard.id, analysed)).rejects.toThrow(/achado f1 com dimensão codeReview/);
    expect(await store.getAnalysis(analysisCard.id)).toBeUndefined();
  });

  it("achado novo com dimensão antiga num analysed novo é recusado: ele não apareceria sob nenhuma fonte", async () => {
    const { analysisCard, reportService, store } = await load();
    const analysed = await parseToolInput({
      headSha: SHA, stage: "analysed", summary: "s", dimensions: [{ key: "codeReview", status: "ran" }],
      findings: [{ ...blockingFinding, dimension: "security", scope: "pr" }],
    });
    await expect(reportService.recordAnalysisReport(analysisCard.id, analysed)).rejects.toThrow(/achado f1.*security/);
    expect(await store.getAnalysis(analysisCard.id)).toBeUndefined();
  });

  it("analysed sem a contagem de derrubados avisa no card só os achados confirmados", async () => {
    const { analysisCard, reportService, events } = await load();
    const { refutedCount: _refutedCount, ...withoutRefutedCount } = input({ findings: [blockingFinding] });
    await reportService.recordAnalysisReport(analysisCard.id, withoutRefutedCount);
    const cardMessage = (await events.eventsAfter(0)).events.find((event) => event.cardId === analysisCard.id && event.kind === "message");
    expect(cardMessage?.text).toBe("Análise do PR #7: 1 achados confirmados.");
  });

  it("segundo relatório analysed é recusado: o que a frota gravou não some por um analysed novo", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ findings: [blockingFinding] }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ findings: [] }))).rejects.toThrow(/analysed já foi gravado/);
    expect((await store.getAnalysis(analysisCard.id))?.findings).toHaveLength(1);
  });

  it("frota indisponível depois do analysed gravado é recusada: os achados do /code-review não somem", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ findings: [blockingFinding] }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "fleet_unavailable", unavailableReason: "x" })))
      .rejects.toThrow(/o \/code-review já rodou/);
    expect((await store.getAnalysis(analysisCard.id))?.findings).toHaveLength(1);
  });

  it("relatório done com outro sha é recusado: o painel mostra o sha que a frota de fato analisou", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", headSha: "f".repeat(40) })))
      .rejects.toThrow(/headSha/);
    expect((await store.getAnalysis(analysisCard.id))?.analysedSha).toBe(SHA);
  });

  it.each([
    ["frota indisponível", { stage: "fleet_unavailable" as const, unavailableReason: "x" }],
    ["um segundo analysed", { stage: "analysed" as const }],
  ])("%s depois do done manda parar, sem mandar refazer o passo 4", async (_case, lateReport) => {
    const { analysisCard, reportService } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }));
    const lateRecording = reportService.recordAnalysisReport(analysisCard.id, input(lateReport));
    await expect(lateRecording).rejects.toThrow("o relatório done já está gravado neste card: a análise está concluída, pare");
  });

  it.each([
    ["outra frota indisponível", { stage: "fleet_unavailable" as const, unavailableReason: "x" }],
    ["um analysed", { stage: "analysed" as const }],
    ["um done", { stage: "done" as const }],
  ])("%s num card reativado depois da frota indisponível é recusado e o card volta a done: nenhum card de análise aberto segura a PR", async (_case, lateReport) => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "fleet_unavailable", unavailableReason: "Workflow desligado" }));
    const registry = await import("../board/registry.js");
    await registry.updateCard(analysisCard.id, { column: "working" });
    const lateRecording = reportService.recordAnalysisReport(analysisCard.id, input(lateReport));
    await expect(lateRecording).rejects.toThrow("o /code-review não rodou neste card: pare; um novo pedido da PR abre outro card");
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("fleet_unavailable");
    expect(registry.openAnalysisCards(await registry.listCards(analysisCard.projectId), PR.url)).toEqual([]);
  });

  it("o sha gravado sai em minúsculas, venha na caixa que vier", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ headSha: SHA.toUpperCase() }));
    expect((await store.getAnalysis(analysisCard.id))?.analysedSha).toBe(SHA);
  });

  it("relatório done com o mesmo sha em outra caixa é aceito: o sha não diferencia maiúsculas", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ headSha: SHA.toUpperCase() }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", headSha: SHA }));
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("done");
  });

  it("relatório done sem o analysed gravado antes é recusado", async () => {
    const { analysisCard, reportService, store } = await load();
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }))).rejects.toThrow(/passo 3/);
    expect(await store.getAnalysis(analysisCard.id)).toBeUndefined();
  });

  it("card de análise já concluído não grava relatório: a PR pode já ter outro card trabalhando nela", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "fleet_unavailable", unavailableReason: "Workflow desligado" }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, input({ stage: "analysed" }))).rejects.toThrow(/concluído/);
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("fleet_unavailable");
  });
});

describe("rodada nova da análise", () => {
  const ROUND_2_SHA = "c".repeat(40);
  const everyDimension = ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const }));
  const openQuestion = { ...blockingFinding, id: "f2", severity: "question" as const };
  const openImprovement = { ...blockingFinding, id: "f3", severity: "improvement" as const };

  async function loadWithRound1Done(round1Findings: AnalysisReportInput["findings"]) {
    const loaded = await load();
    const { analysisCard, reportService, store } = loaded;
    await reportService.recordAnalysisReport(analysisCard.id, input({ dimensions: everyDimension, findings: round1Findings }));
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done", dimensions: everyDimension, findings: round1Findings }));
    await store.saveAnalysisRoundRequest(analysisCard.id, () => ({ round: 2, sinceSha: DELIVERED_SHA, requestedBy: "ana", at: 1 }));
    return loaded;
  }

  const round2 = (over: Partial<AnalysisReportInput> = {}) =>
    input({ round: 2, sinceSha: DELIVERED_SHA, headSha: ROUND_2_SHA, dimensions: everyDimension, ...over });

  it("analysed da rodada 2 arquiva a rodada 1 e herda o bloqueante e a pergunta abertos com a rodada de origem", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([blockingFinding, openQuestion, openImprovement]);
    const newFinding = { ...blockingFinding, id: "f1", title: "novo" };
    await reportService.recordAnalysisReport(analysisCard.id, round2({ findings: [newFinding] }));
    const saved = (await store.getAnalysis(analysisCard.id))!;
    expect(saved).toMatchObject({ round: 2, sinceSha: DELIVERED_SHA, analysedSha: ROUND_2_SHA, stage: "analysed" });
    expect(saved.nextRound).toBeUndefined();
    expect(saved.findings.map((finding) => [finding.id, finding.fromRound])).toEqual([["f1", undefined], ["r1-f1", 1], ["r1-f2", 1]]);
    expect((await store.listPreviousRounds(analysisCard.id)).map((previous) => previous.analysedSha)).toEqual([SHA]);
  });

  it("analysed com rodada diferente da pedida é recusado com o número esperado", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([]);
    await expect(reportService.recordAnalysisReport(analysisCard.id, round2({ round: 3 }))).rejects.toThrow(/rodada 2/);
    expect((await store.getAnalysis(analysisCard.id))?.analysedSha).toBe(SHA);
  });

  it("analysed depois do done sem rodada pedida continua recusado", async () => {
    const { analysisCard, reportService } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }));
    await expect(reportService.recordAnalysisReport(analysisCard.id, round2())).rejects.toThrow(/concluída, pare/);
  });

  it("frota indisponível na rodada 2 sem o motivo é recusada à vista e a rodada pedida fica", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([]);
    await expect(reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "fleet_unavailable" }))).rejects.toThrow(/unavailableReason/);
    expect((await store.getAnalysis(analysisCard.id))?.nextRound?.round).toBe(2);
  });

  it("frota indisponível na rodada 2 não conclui o card e a rodada 1 continua valendo", async () => {
    const { analysisCard, reportService, store, events } = await loadWithRound1Done([]);
    await reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "fleet_unavailable", unavailableReason: "Workflow desligado" }));
    const registry = await import("../board/registry.js");
    expect((await registry.getCard(analysisCard.id))?.column).toBe(analysisCard.column);
    const saved = (await store.getAnalysis(analysisCard.id))!;
    expect(saved).toMatchObject({ analysedSha: SHA, stage: "done" });
    expect(saved.nextRound).toBeUndefined();
    const warning = (await events.eventsAfter(0)).events.findLast((event) => event.cardId === analysisCard.id && event.kind === "message");
    expect(warning).toMatchObject({ severity: "warning" });
    expect(warning?.text).toContain("A rodada 2 da análise do PR #");
    expect(warning?.text).toContain("não rodou o /code-review: Workflow desligado. Peça a rodada de novo.");
  });

  it("done sem deliveredSha é recusado", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    const { deliveredSha: _delivered, ...doneWithoutDelivered } = input({ stage: "done" });
    await expect(reportService.recordAnalysisReport(analysisCard.id, doneWithoutDelivered)).rejects.toThrow(/deliveredSha/);
    expect((await store.getAnalysis(analysisCard.id))?.stage).toBe("analysed");
  });

  it("done grava o commit entregue", async () => {
    const { analysisCard, reportService, store } = await load();
    await reportService.recordAnalysisReport(analysisCard.id, input());
    await reportService.recordAnalysisReport(analysisCard.id, input({ stage: "done" }));
    expect((await store.getAnalysis(analysisCard.id))?.deliveredSha).toBe(DELIVERED_SHA);
  });

  it("pergunta herdada decidida no done da rodada 2 deixa a análise apta", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([openQuestion]);
    await reportService.recordAnalysisReport(analysisCard.id, round2());
    const inherited = (await store.getAnalysis(analysisCard.id))!.findings;
    const decided = inherited.map((finding) => ({ ...finding, status: "decided" as const, decision: "fica assim" }));
    await reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "done", findings: decided }));
    expect(analysisVerdict((await store.getAnalysis(analysisCard.id))!)).toBe("apt");
  });

  it("done da rodada 2 que perde o achado herdado é recusado", async () => {
    const { analysisCard, reportService } = await loadWithRound1Done([blockingFinding]);
    await reportService.recordAnalysisReport(analysisCard.id, round2());
    await expect(reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "done", findings: [] }))).rejects.toThrow(/r1-f1/);
  });

  it("herdado na rodada 3 mantém o id e a rodada de origem da 1", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([blockingFinding]);
    await reportService.recordAnalysisReport(analysisCard.id, round2());
    const inherited = (await store.getAnalysis(analysisCard.id))!.findings;
    await reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "done", findings: inherited }));
    await store.saveAnalysisRoundRequest(analysisCard.id, () => ({ round: 3, requestedBy: "ana", at: 2 }));
    await reportService.recordAnalysisReport(analysisCard.id, round2({ round: 3, headSha: "e".repeat(40) }));
    expect((await store.getAnalysis(analysisCard.id))!.findings.map((finding) => [finding.id, finding.fromRound])).toEqual([["r1-f1", 1]]);
  });

  it("done que chega sem a rodada de origem do herdado guarda a origem que o servidor deu", async () => {
    const { analysisCard, reportService, store } = await loadWithRound1Done([blockingFinding]);
    await reportService.recordAnalysisReport(analysisCard.id, round2());
    const withoutOrigin = (await store.getAnalysis(analysisCard.id))!.findings.map(({ fromRound: _origin, ...finding }) => finding);
    await reportService.recordAnalysisReport(analysisCard.id, round2({ stage: "done", findings: withoutOrigin }));
    expect((await store.getAnalysis(analysisCard.id))!.findings.map((finding) => [finding.id, finding.fromRound])).toEqual([["r1-f1", 1]]);
  });
});
