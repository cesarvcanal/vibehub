import { describe, expect, it } from "vitest";
import type { Finding } from "@/api/types";
import { decisionChoicesRule } from "@/features/review/rules/decisionChoices.rule";

const doubt = (overrides: Partial<Finding> = {}): Finding => ({
  id: "q1", severity: "question", title: "CPF repetido", status: "open", introducedInRound: 1, ...overrides,
});
const stuckBlocking = (overrides: Partial<Finding> = {}): Finding => ({
  id: "b1", severity: "blocking", title: "Sem teto", status: "contested", introducedInRound: 1, ...overrides,
});

describe("listDecisionChoices — a caixa 'Sua decisão' no formato da pergunta do Claude", () => {
  it("dúvida com respostas do revisor: as respostas (a primeira recomendada), depois descartar e o comentário livre", () => {
    const finding = doubt({ answerOptions: ["Recusar o CPF repetido agora", "Registrar como pendência"] });
    expect(decisionChoicesRule.listDecisionChoices(finding, "pending")).toEqual([
      { key: "answer-0", kind: "answer", decision: "block", answer: "Recusar o CPF repetido agora", recommended: true },
      { key: "answer-1", kind: "answer", decision: "block", answer: "Registrar como pendência", recommended: false },
      { key: "drop", kind: "decision", decision: "drop", recommended: false },
      { key: "comment", kind: "comment", decision: "block" },
    ]);
  });

  it("dúvida antiga, sem respostas do revisor: as decisões genéricas com 'corrigir' recomendado, e o comentário livre", () => {
    expect(decisionChoicesRule.listDecisionChoices(doubt(), "pending").map((choice) => choice.key)).toEqual(["block", "accept_risk", "drop", "comment"]);
    expect(decisionChoicesRule.listDecisionChoices(doubt(), "pending")[0]).toMatchObject({ recommended: true });
  });

  it("bloqueante travado no impasse: manter recomendado, aceitar o risco, descartar e o comentário, que mantém o bloqueio", () => {
    expect(decisionChoicesRule.listDecisionChoices(stuckBlocking(), "stuck")).toEqual([
      { key: "keep", kind: "decision", decision: "keep", recommended: true },
      { key: "accept_risk", kind: "decision", decision: "accept_risk", recommended: false },
      { key: "drop", kind: "decision", decision: "drop", recommended: false },
      { key: "comment", kind: "comment", decision: "keep" },
    ]);
  });

  it.each([
    ["bloqueante já mantido", stuckBlocking({ humanDecision: "keep" }), "keep"],
    ["dúvida que a pessoa mandou bloquear", doubt({ humanDecision: "block", answerOptions: ["a", "b"] }), "block"],
  ] as const)("%s, ainda travado: liberar ou descartar, sem recomendada, e o comentário segue a mesma decisão", (_case, finding, commentDecision) => {
    expect(decisionChoicesRule.listDecisionChoices(finding, "held")).toEqual([
      { key: "accept_risk", kind: "decision", decision: "accept_risk", recommended: false },
      { key: "drop", kind: "decision", decision: "drop", recommended: false },
      { key: "comment", kind: "comment", decision: commentDecision },
    ]);
  });

  it("quem não decide não recebe escolha nenhuma", () => {
    expect(decisionChoicesRule.listDecisionChoices(doubt({ answerOptions: ["a", "b"] }), null)).toEqual([]);
  });
});
