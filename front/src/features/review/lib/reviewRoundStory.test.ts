import { describe, expect, it } from "vitest";
import type { Finding, ReviewEvent } from "@/api/types";
import { readRoundStories } from "@/features/review/lib/reviewRoundStory";

const finding = (id: string, severity: Finding["severity"], introducedInRound: number): Finding => ({
  id, title: id, severity, status: "open", introducedInRound,
});

const FINDINGS = [finding("f1", "blocking", 1), finding("f2", "question", 1), finding("f3", "suggestion", 1), finding("f4", "blocking", 2)];

const LOG: ReviewEvent[] = [
  { at: 10, round: 1, who: "system", text: "Revisão iniciada" },
  { at: 20, round: 1, who: "reviewer", text: "Um bloqueante e uma dúvida.", items: [{ id: "f1", status: "open", isNew: true }] },
  { at: 30, round: 1, who: "human", by: "cesar", text: "Decisão humana em f2: retira.", items: [{ id: "f2", status: "dropped" }] },
  { at: 31, round: 1, who: "human", by: "cesar", text: "Decisão humana em f3: retira.", items: [{ id: "f3", status: "dropped" }] },
  {
    at: 40, round: 1, who: "author", text: "1 corrigido",
    items: [{ id: "f1", status: "fixed", commit: "9c1e2a4b" }, { id: "f3", status: "wontfix" }],
  },
  { at: 50, round: 2, who: "reviewer", text: "Corrigido de verdade, mas a correção quebrou o login.", items: [{ id: "f4", status: "open", isNew: true }] },
];

describe("readRoundStories", () => {
  it("conta cada rodada da mais nova para a mais antiga, com o horário da primeira e da última fala", () => {
    const stories = readRoundStories({ round: 2, log: LOG, findings: FINDINGS });
    expect(stories.map((story) => [story.round, story.startedAt, story.endedAt])).toEqual([[2, 50, 50], [1, 10, 40]]);
  });

  it("diz o que o revisor falou e quantos achados de cada tipo nasceram na rodada", () => {
    const [, first] = readRoundStories({ round: 2, log: LOG, findings: FINDINGS });
    expect(first).toMatchObject({
      reviewerSummaries: ["Um bloqueante e uma dúvida."],
      openedBySeverity: { blocking: 1, question: 1, suggestion: 1 },
    });
  });

  it("junta as decisões seguidas da mesma pessoa numa só", () => {
    const [, first] = readRoundStories({ round: 2, log: LOG, findings: FINDINGS });
    expect(first!.decisions).toEqual([{ by: "cesar", findingIds: ["f2", "f3"] }]);
  });

  it("resume a resposta do autor em contagens e no commit, sem um item por achado", () => {
    const [, first] = readRoundStories({ round: 2, log: LOG, findings: FINDINGS });
    expect(first!.authorAnswers).toEqual([{ fixed: 1, contested: 0, wontfix: 1, commit: "9c1e2a4b" }]);
  });

  it("rodada que ainda não teve fala aparece vazia, sem horário", () => {
    const [current] = readRoundStories({ round: 3, log: LOG, findings: FINDINGS });
    expect(current).toEqual({ round: 3, reviewerSummaries: [], openedBySeverity: {}, decisions: [], authorAnswers: [] });
  });
});
