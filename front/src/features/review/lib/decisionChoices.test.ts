import { describe, expect, it } from "vitest";
import type { Finding } from "@/api/types";
import { listDecisionChoices } from "@/features/review/lib/decisionChoices";

const doubt = (overrides: Partial<Finding> = {}): Finding => ({
  id: "q1", severity: "question", title: "CPF repetido", status: "open", introducedInRound: 1, ...overrides,
});
const stuckBlocking = (overrides: Partial<Finding> = {}): Finding => ({
  id: "b1", severity: "blocking", title: "Sem teto", status: "contested", introducedInRound: 1, ...overrides,
});

describe("listDecisionChoices — a caixa 'Sua decisão' no formato da pergunta do Claude", () => {
  it("dúvida com respostas do revisor: as respostas (a primeira recomendada), depois descartar e o comentário livre", () => {
    const finding = doubt({ answerOptions: ["Recusar o CPF repetido agora", "Registrar como pendência"] });
    expect(listDecisionChoices(finding, ["block", "accept_risk", "drop"])).toEqual([
      { kind: "answer", decision: "block", answer: "Recusar o CPF repetido agora", recommended: true },
      { kind: "answer", decision: "block", answer: "Registrar como pendência", recommended: false },
      { kind: "decision", decision: "drop", recommended: false },
      { kind: "comment", decision: "block" },
    ]);
  });

  it("dúvida antiga, sem respostas do revisor: as decisões genéricas com 'corrigir' recomendado, e o comentário livre", () => {
    expect(listDecisionChoices(doubt(), ["block", "accept_risk", "drop"])).toEqual([
      { kind: "decision", decision: "block", recommended: true },
      { kind: "decision", decision: "accept_risk", recommended: false },
      { kind: "decision", decision: "drop", recommended: false },
      { kind: "comment", decision: "block" },
    ]);
  });

  it("bloqueante travado no impasse: manter recomendado, aceitar o risco, descartar e o comentário, que mantém o bloqueio", () => {
    expect(listDecisionChoices(stuckBlocking(), ["keep", "accept_risk", "drop"])).toEqual([
      { kind: "decision", decision: "keep", recommended: true },
      { kind: "decision", decision: "accept_risk", recommended: false },
      { kind: "decision", decision: "drop", recommended: false },
      { kind: "comment", decision: "keep" },
    ]);
  });

  it.each([
    ["bloqueante já mantido", stuckBlocking({ humanDecision: "keep" }), "keep"],
    ["dúvida que a pessoa mandou bloquear", doubt({ humanDecision: "block", answerOptions: ["a", "b"] }), "block"],
  ] as const)("%s, ainda travado: liberar ou descartar, sem recomendada, e o comentário segue a mesma decisão", (_case, finding, commentDecision) => {
    expect(listDecisionChoices(finding, ["accept_risk", "drop"])).toEqual([
      { kind: "decision", decision: "accept_risk", recommended: false },
      { kind: "decision", decision: "drop", recommended: false },
      { kind: "comment", decision: commentDecision },
    ]);
  });

  it("quem não decide não recebe escolha nenhuma", () => {
    expect(listDecisionChoices(doubt({ answerOptions: ["a", "b"] }), [])).toEqual([]);
  });
});
