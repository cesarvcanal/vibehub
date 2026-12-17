import { describe, expect, it } from "vitest";
import type { Finding, Review, ReviewPhase } from "@/api/types";
import { CHAT_DECISION_BATCH, chatDecisionsRule } from "@/features/review/rules/chatDecisions.rule";

function createReview(overrides: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 29, phase: "reviewing", round: 1, cardId: "c-author", projectId: "p1",
    prUrl: "https://github.com/acme/hire/pull/29", prBranch: "card/hire", base: "main",
    reviewerUserId: "u-rev", authorUserId: "u-aut", mergerUserId: "u-rev", reviewerCardId: "c-rev",
    findings: [], log: [], createdAt: 1, updatedAt: 2, ...overrides,
  };
}

function createFinding(overrides: Partial<Finding> & Pick<Finding, "id" | "severity">): Finding {
  return { title: `achado ${overrides.id}`, status: "open", introducedInRound: 1, ...overrides };
}

const question = (id: string, overrides: Partial<Finding> = {}) =>
  createFinding({ id, severity: "question", answerOptions: ["Opção 1", "Opção 2"], ...overrides });
const suggestion = (id: string, overrides: Partial<Finding> = {}) => createFinding({ id, severity: "suggestion", ...overrides });
const blocking = (id: string, overrides: Partial<Finding> = {}) => createFinding({ id, severity: "blocking", ...overrides });

describe("listChatDecisions", () => {
  it("no impasse, pergunta as dúvidas, depois os bloqueantes travados, depois as sugestões", () => {
    const review = createReview({ phase: "impasse", findings: [suggestion("s1"), blocking("b1"), question("q1")] });

    const { batch } = chatDecisionsRule.listChatDecisions(review);

    expect(batch.map((item) => [item.kind, item.finding.id])).toEqual([["decision", "q1"], ["decision", "b1"], ["suggestion", "s1"]]);
  });

  it(`mostra ${CHAT_DECISION_BATCH} por vez e conta o total`, () => {
    const review = createReview({ findings: ["q1", "q2", "q3", "q4", "q5", "q6"].map((id) => question(id)) });

    const { batch, total } = chatDecisionsRule.listChatDecisions(review);

    expect(batch.map((item) => item.finding.id)).toEqual(["q1", "q2", "q3", "q4"]);
    expect(total).toBe(6);
  });

  it("as opções da dúvida são as respostas do revisor, a primeira recomendada", () => {
    const [item] = chatDecisionsRule.listChatDecisions(createReview({ findings: [question("q1")] })).batch;

    expect(item.kind === "decision" && item.choices).toEqual([
      expect.objectContaining({ kind: "answer", answer: "Opção 1", recommended: true }),
      expect.objectContaining({ kind: "answer", answer: "Opção 2", recommended: false }),
      expect.objectContaining({ key: "leave", kind: "decision", decision: "drop" }),
      expect.objectContaining({ kind: "comment" }),
    ]);
  });

  it("dúvida antiga sem respostas nem recomendação oferece corrigir e deixar como está, nenhum recomendado", () => {
    const [item] = chatDecisionsRule.listChatDecisions(createReview({ findings: [question("q1", { answerOptions: undefined })] })).batch;

    expect(item.kind === "decision" && item.choices.slice(0, 2)).toEqual([
      expect.objectContaining({ key: "fix", decision: "block", recommended: false }),
      expect.objectContaining({ key: "leave", decision: "drop", recommended: false }),
    ]);
  });

  it("a sugestão vem com corrigir e deixar como está, e cada escolha vira o pedido de aplicar ou de tirar da lista", () => {
    const review = createReview({
      findings: [suggestion("s1", { recommendation: { choice: "leave", reason: "r" } }), suggestion("s2"), suggestion("s3")],
    });
    const { batch } = chatDecisionsRule.listChatDecisions(review);

    expect(batch[0].kind === "suggestion" && batch[0].choices).toEqual([{ key: "leave", recommended: true }, { key: "fix", recommended: false }]);
    expect(chatDecisionsRule.readChatAnswers(batch, { s1: "leave", s2: "fix" }, {})).toEqual({ decisions: [], apply: ["s2"], skip: ["s1"] });
  });

  it("não pergunta o que uma pessoa já decidiu, o bloqueante fora do impasse nem a melhoria", () => {
    const review = createReview({
      phase: "fixing",
      findings: [
        question("q1", { humanDecision: "block", humanAnswer: "Opção 1" }),
        suggestion("s1", { requested: { by: "cesar", at: 1 } }),
        suggestion("s2", { status: "dropped", humanDecision: "drop" }),
        blocking("b1"),
        createFinding({ id: "i1", severity: "improvement" }),
      ],
    });

    expect(chatDecisionsRule.listChatDecisions(review)).toEqual({ batch: [], total: 0 });
  });

  it("no impasse, o bloqueante que uma pessoa já mandou manter não volta a ser perguntado", () => {
    const review = createReview({ phase: "impasse", findings: [blocking("b1", { humanDecision: "keep" })] });

    expect(chatDecisionsRule.listChatDecisions(review).total).toBe(0);
  });

  it.each<ReviewPhase>(["merged", "cancelled"])("com a revisão em %s não pergunta nada", (phase) => {
    const review = createReview({ phase, findings: [question("q1"), suggestion("s1")] });

    expect(chatDecisionsRule.listChatDecisions(review)).toEqual({ batch: [], total: 0 });
  });

  it("com o PR pronto, pergunta as sugestões abertas e nenhuma dúvida: o servidor só aceita a sugestão", () => {
    const review = createReview({ phase: "ready", findings: [question("q1"), suggestion("s1")] });

    expect(chatDecisionsRule.listChatDecisions(review).batch.map((item) => [item.kind, item.finding.id])).toEqual([["suggestion", "s1"]]);
  });
});
