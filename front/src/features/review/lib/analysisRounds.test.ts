import { describe, expect, it } from "vitest";
import type { AnalysisConversation, AnalysisReport, AnalysisTimelineEntry } from "@/api/types";
import { apiReject } from "@/test/render";
import {
  analysisConversationRounds, analysisRoundRefusalCode, conversationPredatesAskedRound, currentRoundSteps, newestRoundFirst, reportRound,
  roundCommits, roundTally,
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

  describe("conversa da frota e a rodada pedida", () => {
    const askedAt = 1_000;
    const roundTwoAsked = report({ nextRound: { round: 2, requestedBy: "albert", at: askedAt } });
    const conversation = (finished: boolean, speechTimes: number[]): AnalysisConversation => ({
      runId: "wf_1", finished, agents: [],
      items: speechTimes.map((at) => ({ agentId: "a1", at, kind: "text", text: "fala" })),
    });

    it.each([
      ["frota terminada que só falou antes do pedido é da rodada anterior", conversation(true, [10, 999]), { at: askedAt }, true],
      ["frota com fala depois do pedido já é da rodada pedida", conversation(true, [10, 1_001]), { at: askedAt }, false],
      ["frota de antes do pedido com agente que nunca respondeu continua sendo da rodada anterior", conversation(false, [10]), { at: askedAt }, true],
      ["frota nova que ainda não falou já é da rodada pedida", conversation(false, []), { at: askedAt }, false],
      ["sem rodada pedida a conversa é a da rodada atual", conversation(true, [10]), undefined, false],
    ])("%s", (_case, shownConversation, askedRound, predates) => {
      expect(conversationPredatesAskedRound(shownConversation, askedRound)).toBe(predates);
    });

    it.each([
      ["sem relatório, com o card trabalhando, espera a frota da rodada 1", undefined, true, null,
        { gatheringRound: 1, conversationRound: 1, conversationOfAskedRound: false }],
      ["sem relatório, com o card parado, não espera frota", undefined, false, null,
        { gatheringRound: undefined, conversationRound: 1, conversationOfAskedRound: false }],
      ["relatório sem rodada pedida mostra a conversa da rodada dele sem esperar", report({ round: 2 }), true, conversation(true, [10]),
        { gatheringRound: undefined, conversationRound: 2, conversationOfAskedRound: false }],
      ["conversa ainda não carregada não espera frota", roundTwoAsked, true, undefined,
        { gatheringRound: undefined, conversationRound: 1, conversationOfAskedRound: false }],
      ["rodada 2 pedida, com a conversa de antes do pedido e o card trabalhando, espera a frota da rodada 2", roundTwoAsked, true, conversation(true, [10]),
        { gatheringRound: 2, conversationRound: 1, conversationOfAskedRound: false }],
      ["rodada 2 pedida, com a conversa de antes do pedido e o card parado, não espera frota", roundTwoAsked, false, conversation(true, [10]),
        { gatheringRound: undefined, conversationRound: 1, conversationOfAskedRound: false }],
      ["rodada 2 pedida com a frota nova falando mostra a conversa da rodada 2", roundTwoAsked, true, conversation(false, [1_001]),
        { gatheringRound: undefined, conversationRound: 2, conversationOfAskedRound: true }],
      ["rodada 3 pedida sobre o relatório da rodada 2 espera a frota da rodada 3", report({ round: 2, nextRound: { round: 3, requestedBy: "albert", at: askedAt } }), true, conversation(true, [10]),
        { gatheringRound: 3, conversationRound: 2, conversationOfAskedRound: false }],
    ])("%s", (_case, analysis, fleetMayRun, shownConversation, rounds) => {
      expect(analysisConversationRounds(analysis, fleetMayRun, shownConversation)).toEqual(rounds);
    });
  });

  it.each([
    ["recusa conhecida devolve o código", apiReject(409, "sem_commit_novo: o PR não recebeu commit depois da rodada 1"), "sem_commit_novo"],
    ["card que não é de análise devolve o código", apiReject(404, "nao_e_analise: este card não é um card de análise de PR"), "nao_e_analise"],
    ["erro sem código conhecido devolve nada", apiReject(502, "não deu para ler o estado do PR #7 no GitHub: tente de novo"), null],
  ])("%s", (_case, failure, code) => {
    expect(analysisRoundRefusalCode(failure)).toBe(code);
  });
});
