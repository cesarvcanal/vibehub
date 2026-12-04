import { describe, expect, it } from "vitest";
import type { AnalysisConversation, AnalysisReport, AnalysisTimelineEntry } from "@/api/types";
import { apiReject } from "@/test/render";
import {
  analysisRoundRefusalCode, conversationPredatesAskedRound, currentRoundSteps, newestRoundFirst, reportRound, roundCommits, roundTally,
  shownConversationRound,
} from "@/features/review/lib/analysisRounds";

const report = (over: Partial<AnalysisReport> = {}): AnalysisReport => ({
  cardId: "c1", prUrl: "u", prNumber: 7, analysedSha: "a".repeat(40), stage: "done", summary: "s", refutedCount: 0, updatedAt: 1,
  dimensions: [], findings: [], ...over,
});

describe("rodadas da análise no painel", () => {
  it.each([
    ["relatório sem round é a rodada 1", report(), 1],
    ["relatório com round diz a própria rodada", report({ round: 3 }), 3],
  ])("%s", (_case, read, round) => {
    expect(reportRound(read)).toBe(round);
  });

  it("ordena as rodadas da mais nova para a mais velha, sem mexer na lista recebida", () => {
    const rounds = [report(), report({ round: 3 }), report({ round: 2 })];
    expect(newestRoundFirst(rounds).map(reportRound)).toEqual([3, 2, 1]);
    expect(rounds.map(reportRound)).toEqual([1, 3, 2]);
  });

  it("conta os corrigidos e os ainda abertos de uma rodada", () => {
    const tally = roundTally(report({
      findings: [
        { id: "f1", severity: "blocking", dimension: "tests", status: "fixed", commit: "abc", title: "t" },
        { id: "f2", severity: "question", dimension: "tests", status: "open", title: "t" },
        { id: "f3", severity: "question", dimension: "tests", status: "decided", decision: "d", title: "t" },
      ],
    }));
    expect(tally).toEqual({ fixed: 1, open: 1 });
  });

  it.each([
    ["rodada que leu só o que mudou mostra de onde partiu até o que analisou", report({ sinceSha: "b".repeat(40) }), "bbbbbbb..aaaaaaa"],
    ["rodada que leu o PR inteiro mostra só o commit analisado", report(), "aaaaaaa"],
  ])("%s", (_case, read, commits) => {
    expect(roundCommits(read)).toBe(commits);
  });

  it("a linha do tempo da rodada atual são só os passos do commit que ela analisou", () => {
    const step = (analysedSha: string, at: number): AnalysisTimelineEntry => ({ kind: "recheck", outcome: "clean", cardId: "c1", analysedSha, at });
    const steps = currentRoundSteps([step("b".repeat(40), 1), step("a".repeat(40), 2)], report());
    expect(steps.map((entry) => entry.at)).toEqual([2]);
  });

  describe("conversa da frota anterior à rodada pedida", () => {
    const askedAt = 1_000;
    const conversation = (finished: boolean, speechTimes: number[]): AnalysisConversation => ({
      runId: "wf_1", finished, agents: [],
      items: speechTimes.map((at) => ({ agentId: "a1", at, kind: "text", text: "fala" })),
    });

    it.each([
      ["frota terminada que só falou antes do pedido é da rodada anterior", conversation(true, [10, 999]), { at: askedAt }, true],
      ["frota com fala depois do pedido já é da rodada pedida", conversation(true, [10, 1_001]), { at: askedAt }, false],
      ["frota ainda conversando já é da rodada pedida", conversation(false, [10]), { at: askedAt }, false],
      ["sem rodada pedida a conversa é a da rodada atual", conversation(true, [10]), undefined, false],
    ])("%s", (_case, shownConversation, askedRound, predates) => {
      expect(conversationPredatesAskedRound(shownConversation, askedRound)).toBe(predates);
    });
  });

  it.each([
    ["sem relatório a conversa é da rodada 1", undefined, false, 1],
    ["sem rodada pedida a conversa é a da rodada do relatório", report({ round: 2 }), false, 2],
    ["rodada pedida com a frota nova na tela é a rodada pedida", report({ nextRound: { round: 2, requestedBy: "albert", at: 1 } }), false, 2],
    ["rodada pedida com a frota de antes do pedido na tela mostra a rodada do relatório", report({ nextRound: { round: 2, requestedBy: "albert", at: 1 } }), true, 1],
  ])("%s", (_case, analysis, shownPredatesAskedRound, round) => {
    expect(shownConversationRound(analysis, shownPredatesAskedRound)).toBe(round);
  });

  it.each([
    ["recusa conhecida devolve o código", apiReject(409, "sem_commit_novo: o PR não recebeu commit depois da rodada 1"), "sem_commit_novo"],
    ["card que não é de análise devolve o código", apiReject(404, "nao_e_analise: este card não é um card de análise de PR"), "nao_e_analise"],
    ["erro sem código conhecido devolve nada", apiReject(502, "não deu para ler o estado do PR #7 no GitHub: tente de novo"), null],
  ])("%s", (_case, failure, code) => {
    expect(analysisRoundRefusalCode(failure)).toBe(code);
  });
});
