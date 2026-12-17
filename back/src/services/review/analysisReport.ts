import { getCard, openAnalysisCards, updateCard, type Card, type CardPr } from "../board/registry.js";
import { recordMessage } from "../events/cardEvents.js";
import {
  ANALYSIS_DIMENSIONS, LEGACY_ANALYSIS_DIMENSIONS, reportRound, type AnalysisDimension, type AnalysisFinding, type AnalysisReport, type AnalysisRoundRequest, type AnalysisStage,
  type DimensionRun,
} from "./analysisModel.js";
import { clearAnalysisRoundRequest, getAnalysis, saveAnalysis } from "./analysisStore.js";

export interface AnalysisReportInput {
  headSha: string;
  stage: AnalysisStage;
  summary: string;
  dimensions: DimensionRun[];
  findings: AnalysisFinding[];
  refutedCount?: number;
  unavailableReason?: string;
  round?: number;
  sinceSha?: string;
  deliveredSha?: string;
}

type AnalysisWithAskedRound = AnalysisReport & { nextRound: AnalysisRoundRequest };

function stageMessage(report: AnalysisReport): string {
  switch (report.stage) {
    case "analysed": {
      const confirmedText = `Análise do PR #${report.prNumber}: ${report.findings.length} achados confirmados`;
      return report.refutedCount === undefined ? `${confirmedText}.` : `${confirmedText}, ${report.refutedCount} derrubados na verificação.`;
    }
    case "done":
      return `Análise do PR #${report.prNumber} concluída: ${report.summary}`;
    case "fleet_unavailable":
      return `A análise do PR #${report.prNumber} não rodou o /code-review: ${report.unavailableReason ?? report.summary}`;
  }
}

function findChangedFromSavedReport(saved: AnalysisReport, report: AnalysisReport): string[] {
  const savedFindingIds = new Set(saved.findings.map((finding) => finding.id));
  const changedFindings = saved.findings
    .filter((savedFinding) => {
      const resentFinding = report.findings.find((finding) => finding.id === savedFinding.id);
      return resentFinding?.severity !== savedFinding.severity || resentFinding.dimension !== savedFinding.dimension;
    })
    .map((savedFinding) => `achado ${savedFinding.id}`);
  const addedFindings = report.findings
    .filter((finding) => !savedFindingIds.has(finding.id))
    .map((finding) => `achado ${finding.id}`);
  const recordedDimensionKeys = new Set([...saved.dimensions, ...report.dimensions].map((dimension) => dimension.key));
  const changedDimensions = [...recordedDimensionKeys]
    .filter((key) => {
      const savedDimension = saved.dimensions.find((dimension) => dimension.key === key);
      const resentDimension = report.dimensions.find((dimension) => dimension.key === key);
      const finishedSimplifyAfterFixes = key === "simplify" && savedDimension?.status === "not_run" &&
        resentDimension !== undefined && resentDimension.status !== "not_run";
      const statusChanged = resentDimension?.status !== savedDimension?.status && !finishedSimplifyAfterFixes;
      return statusChanged || resentDimension?.unverifiedCount !== savedDimension?.unverifiedCount;
    })
    .map((key) => `dimensão ${key}`);
  return [...changedFindings, ...addedFindings, ...changedDimensions];
}

function readRecordedSources(report: AnalysisReport): readonly AnalysisDimension[] {
  const legacyKeys: readonly AnalysisDimension[] = LEGACY_ANALYSIS_DIMENSIONS;
  const recordedByLegacyFleet = report.dimensions.length > 0 && report.dimensions.every((run) => legacyKeys.includes(run.key));
  return recordedByLegacyFleet ? LEGACY_ANALYSIS_DIMENSIONS : ANALYSIS_DIMENSIONS;
}

function assertRecordsSourcesOfOneFleet(report: AnalysisReport): void {
  if (report.stage === "done") return;
  const sources = readRecordedSources(report);
  const legacyRun = report.dimensions.find((run) => !sources.includes(run.key));
  if (legacyRun) {
    throw new Error(
      `dimensão ${legacyRun.key} é da frota antiga: o ${report.stage} registra só as fontes codeReview e simplify, ` +
        "ou, de um card que ainda rodava a frota antiga, só as dimensões dela, sem misturar",
    );
  }
  const foundOutsideSources = report.findings.find((finding) => finding.fromRound === undefined && !sources.includes(finding.dimension));
  if (foundOutsideSources) {
    throw new Error(
      `achado ${foundOutsideSources.id} com dimensão ${foundOutsideSources.dimension}: um achado desta rodada vem de ${sources.join(" ou ")}`,
    );
  }
}

class AnalysisDidNotRunError extends Error {}

function opensAskedRound(saved: AnalysisReport | undefined, report: AnalysisReport): saved is AnalysisWithAskedRound {
  return saved?.stage === "done" && saved.nextRound !== undefined && report.stage === "analysed";
}

function assertReportFollowsSaved(saved: AnalysisReport | undefined, report: AnalysisReport): void {
  if (saved?.stage === "fleet_unavailable") {
    throw new AnalysisDidNotRunError("o /code-review não rodou neste card: pare; um novo pedido da PR abre outro card");
  }
  if (opensAskedRound(saved, report)) {
    const askedRound = saved.nextRound.round;
    if (reportRound(report) !== askedRound) {
      throw new Error(`a rodada pedida é a rodada ${askedRound}: grave o analysed com round: ${askedRound}`);
    }
    return;
  }
  if (saved?.stage === "done" && report.stage !== "done") {
    throw new Error("o relatório done já está gravado neste card: a análise está concluída, pare");
  }
  if (report.stage === "fleet_unavailable" && saved) {
    throw new Error("o /code-review já rodou e o relatório analysed está gravado: siga do passo 4, sem fleet_unavailable");
  }
  if (report.stage === "analysed" && saved) {
    throw new Error("o relatório analysed já foi gravado neste card: siga do passo 4 com os findings dele");
  }
  if (report.stage !== "done") return;
  if (!saved) throw new Error("grave antes o relatório analysed (passo 3): o done só confirma o que o /code-review achou");
  if (!report.deliveredSha) {
    throw new Error("o done leva deliveredSha: o head que você entregou (git rev-parse HEAD depois do vibehub_deliver)");
  }
  if (report.analysedSha !== saved.analysedSha) {
    throw new Error(`o done leva o mesmo headSha do analysed (${saved.analysedSha}, o sha do passo 1), não o das correções`);
  }
  const changedFromSaved = findChangedFromSavedReport(saved, report);
  if (changedFromSaved.length > 0) {
    throw new Error(
      `o relatório done muda o que o relatório ${saved.stage} gravou: ${changedFromSaved.join(", ")}; ` +
        "reenvie as mesmas dimensions e os mesmos findings (mesma severity e dimensão), mudando só status, commit, prDescriptionChange ou decision",
    );
  }
}

export async function findActiveAnalysisCard(cards: Card[], prUrl: string): Promise<Card | undefined> {
  for (const openCard of openAnalysisCards(cards, prUrl)) {
    const analysisDidNotRun = (await getAnalysis(openCard.id))?.stage === "fleet_unavailable";
    if (!analysisDidNotRun) return openCard;
  }
  return undefined;
}

export function analysisCardPr(card: Card): CardPr | undefined {
  return card.pushBranch === undefined ? undefined : card.prs?.[0];
}

export async function requireOpenAnalysisCardPr(cardId: string): Promise<CardPr> {
  const card = await getCard(cardId);
  if (!card) throw new Error(`card não encontrado: ${cardId}`);
  const analysedPr = analysisCardPr(card);
  if (!analysedPr) throw new Error("este card não é um card de análise: passe em `card` o $VIBEHUB_CARD_ID do card que analisa a PR");
  if (card.column === "done") throw new Error("este card de análise já foi concluído: pare; um novo pedido da PR abre outro card");
  return analysedPr;
}

export function inheritOpenFindings(previous: AnalysisReport): AnalysisFinding[] {
  const previousRound = reportRound(previous);
  const holdsMerge = (finding: AnalysisFinding) =>
    finding.status === "open" && (finding.severity === "blocking" || finding.severity === "question");
  return previous.findings.filter(holdsMerge).map((finding) => finding.fromRound === undefined
    ? { ...finding, id: `r${previousRound}-${finding.id}`, fromRound: previousRound }
    : finding);
}

function placeInRound(saved: AnalysisReport | undefined, report: AnalysisReport): { report: AnalysisReport; archiveCurrent: boolean } {
  assertReportFollowsSaved(saved, report);
  if (opensAskedRound(saved, report)) {
    return { report: { ...report, findings: [...report.findings, ...inheritOpenFindings(saved)] }, archiveCurrent: true };
  }
  if (report.stage !== "done" || !saved) return { report, archiveCurrent: false };
  const { round: _sentRound, sinceSha: _sentSinceSha, ...doneReport } = report;
  const savedRound = saved.round === undefined ? {} : { round: saved.round };
  const savedSinceSha = saved.sinceSha === undefined ? {} : { sinceSha: saved.sinceSha };
  const findings = report.findings.map((finding) => withSavedOrigin(finding, saved));
  return { report: { ...doneReport, findings, ...savedRound, ...savedSinceSha }, archiveCurrent: false };
}

function withSavedOrigin(finding: AnalysisFinding, saved: AnalysisReport): AnalysisFinding {
  const { fromRound: _sentOrigin, ...sent } = finding;
  const savedOrigin = saved.findings.find((savedFinding) => savedFinding.id === finding.id)?.fromRound;
  return savedOrigin === undefined ? sent : { ...sent, fromRound: savedOrigin };
}

async function dropUnstartedRound(current: AnalysisWithAskedRound, reason: string): Promise<AnalysisReport> {
  const asked = current.nextRound;
  await clearAnalysisRoundRequest(current.cardId, asked.round);
  await recordMessage({
    cardId: current.cardId,
    type: "info",
    severity: "warning",
    text: `A rodada ${asked.round} da análise do PR #${current.prNumber} não rodou o /code-review: ${reason}. Peça a rodada de novo.`,
    idempotencyKey: `analysis-round-unavailable-${asked.round}-${asked.at}`,
  });
  const { nextRound: _cleared, ...stillCurrent } = current;
  return stillCurrent;
}

async function saveAnalysisInRound(report: AnalysisReport): Promise<AnalysisReport> {
  try {
    return await saveAnalysis(report.cardId, (saved) => placeInRound(saved, report));
  } catch (err) {
    if (err instanceof AnalysisDidNotRunError) await updateCard(report.cardId, { column: "done" });
    throw err;
  }
}

export async function recordAnalysisReport(cardId: string, input: AnalysisReportInput): Promise<AnalysisReport> {
  const analysedPr = await requireOpenAnalysisCardPr(cardId);
  const current = await getAnalysis(cardId);
  if (input.stage === "fleet_unavailable" && current?.nextRound) {
    if (!input.unavailableReason) throw new Error("fleet_unavailable leva unavailableReason: o motivo de o /code-review não ter rodado");
    return await dropUnstartedRound({ ...current, nextRound: current.nextRound }, input.unavailableReason);
  }
  const report: AnalysisReport = {
    cardId,
    prUrl: analysedPr.url,
    prNumber: analysedPr.number,
    analysedSha: input.headSha.toLowerCase(),
    stage: input.stage,
    summary: input.summary,
    dimensions: input.dimensions,
    findings: input.findings,
    ...(input.refutedCount === undefined ? {} : { refutedCount: input.refutedCount }),
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
    ...(input.round === undefined ? {} : { round: input.round }),
    ...(input.sinceSha ? { sinceSha: input.sinceSha.toLowerCase() } : {}),
    ...(input.stage === "done" && input.deliveredSha ? { deliveredSha: input.deliveredSha.toLowerCase() } : {}),
    updatedAt: Date.now(),
  };
  assertRecordsSourcesOfOneFleet(report);
  const stored = await saveAnalysisInRound(report);
  if (stored.stage === "fleet_unavailable") await updateCard(cardId, { column: "done" });
  await recordMessage({
    cardId,
    type: "info",
    severity: stored.stage === "fleet_unavailable" ? "warning" : "info",
    text: stageMessage(stored),
    idempotencyKey: `analysis-${stored.stage}-${stored.analysedSha}`,
  });
  return stored;
}
