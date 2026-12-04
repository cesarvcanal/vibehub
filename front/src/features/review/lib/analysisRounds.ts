import type { AnalysisConversation, AnalysisReport, AnalysisRoundRequest, AnalysisTimelineEntry } from "@/api/types";
import { apiErrorMessage } from "@/lib/apiError";
import type { Translate } from "@/i18n";

const ROUND_REFUSAL_CODES = new Set([
  "nao_e_analise", "analise_concluida", "rodada_em_andamento", "revisao_ativa", "pr_nao_aberta", "sem_commit_novo",
  "card_working", "sem_papeis", "pessoa_sem_acesso",
]);

const SHORT_SHA_LENGTH = 7;

export function reportRound(report: Pick<AnalysisReport, "round">): number {
  return report.round ?? 1;
}

export function newestRoundFirst<Round extends Pick<AnalysisReport, "round">>(rounds: Round[]): Round[] {
  return [...rounds].sort((left, right) => reportRound(right) - reportRound(left));
}

export function roundTally(report: Pick<AnalysisReport, "findings">): { fixed: number; open: number } {
  const countWithStatus = (status: string) => report.findings.filter((finding) => finding.status === status).length;
  return { fixed: countWithStatus("fixed"), open: countWithStatus("open") };
}

export function roundCommits(report: Pick<AnalysisReport, "analysedSha" | "sinceSha">): string {
  const analysed = report.analysedSha.slice(0, SHORT_SHA_LENGTH);
  return report.sinceSha ? `${report.sinceSha.slice(0, SHORT_SHA_LENGTH)}..${analysed}` : analysed;
}

export interface AnalysisConversationRounds {
  gatheringRound: number | undefined;
  conversationRound: number;
  conversationOfAskedRound: boolean;
}

export function conversationPredatesAskedRound(
  conversation: Pick<AnalysisConversation, "finished" | "items">, askedRound: Pick<AnalysisRoundRequest, "at"> | undefined,
): boolean {
  if (!askedRound) return false;
  const spokeAfterAsk = conversation.items.some((item) => item.at >= askedRound.at);
  if (spokeAfterAsk) return false;
  const newFleetNotTalkingYet = !conversation.finished && conversation.items.length === 0;
  return !newFleetNotTalkingYet;
}

export function analysisConversationRounds(
  analysis: Pick<AnalysisReport, "round" | "nextRound"> | undefined,
  fleetMayRun: boolean,
  conversation: Pick<AnalysisConversation, "finished" | "items"> | null | undefined,
): AnalysisConversationRounds {
  const reportedRound = analysis ? reportRound(analysis) : 1;
  const askedRound = analysis?.nextRound;
  const shownPredatesAskedRound = conversation ? conversationPredatesAskedRound(conversation, askedRound) : false;
  const fleetMayStillCome = (analysis === undefined || askedRound !== undefined) && fleetMayRun;
  const awaitsFleet = conversation !== undefined && fleetMayStillCome && (conversation === null || shownPredatesAskedRound);
  const conversationOfAskedRound = askedRound !== undefined && Boolean(conversation) && !shownPredatesAskedRound;
  return {
    gatheringRound: awaitsFleet ? askedRound?.round ?? reportedRound : undefined,
    conversationRound: conversationOfAskedRound && askedRound ? askedRound.round : reportedRound,
    conversationOfAskedRound,
  };
}

export function currentRoundSteps(timeline: AnalysisTimelineEntry[], report: Pick<AnalysisReport, "analysedSha">): AnalysisTimelineEntry[] {
  return timeline.filter((entry) => entry.analysedSha === report.analysedSha);
}

export function analysisRoundRefusalCode(err: unknown): string | null {
  const code = /^([a-z_]+):/.exec(apiErrorMessage(err))?.[1];
  return code && ROUND_REFUSAL_CODES.has(code) ? code : null;
}

export function analysisRoundRefusalText(err: unknown, t: Translate): string {
  const code = analysisRoundRefusalCode(err);
  return code ? t(`analysis.round.error.${code}`) : apiErrorMessage(err);
}
