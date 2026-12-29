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
  it("dúvida com respostas do revisor: as respostas (a primeira recomendada), depois deixar como está e o comentário livre", () => {
    const finding = doubt({ answerOptions: ["Recusar o CPF repetido agora", "Registrar como pendência"] });
    expect(decisionChoicesRule.listDecisionChoices(finding, "pending")).toEqual([
      { key: "answer-0", kind: "answer", decision: "block", answer: "Recusar o CPF repetido agora", recommended: true },
      { key: "answer-1", kind: "answer", decision: "block", answer: "Registrar como pendência", recommended: false },
      { key: "leave", kind: "decision", decision: "drop", recommended: false },
      { key: "comment", kind: "comment", decision: "block" },
    ]);
  });

  it("dúvida com respostas cujo revisor recomenda deixar como está: o deixar como está vem primeiro e é o único recomendado", () => {
    const finding = doubt({ answerOptions: ["a", "b"], recommendation: { choice: "leave", reason: "custo alto" } });
    expect(decisionChoicesRule.listDecisionChoices(finding, "pending")).toEqual([
      { key: "leave", kind: "decision", decision: "drop", recommended: true },
      { key: "answer-0", kind: "answer", decision: "block", answer: "a", recommended: false },
      { key: "answer-1", kind: "answer", decision: "block", answer: "b", recommended: false },
      { key: "comment", kind: "comment", decision: "block" },
    ]);
  });

  it.each([
    ["recomenda corrigir", { choice: "fix", reason: "erro comprovado" }, ["fix", "leave", "comment"], "fix"],
    ["recomenda deixar como está", { choice: "leave", reason: "repetição tolerada" }, ["leave", "fix", "comment"], "leave"],
    ["antiga, sem recomendação", undefined, ["fix", "leave", "comment"], undefined],
  ] as const)("dúvida sem respostas que %s: corrigir e deixar como está, a recomendada primeiro, e o comentário livre", (_case, recommendation, keys, recommendedKey) => {
    const choices = decisionChoicesRule.listDecisionChoices(doubt({ recommendation }), "pending");
    expect(choices.map((choice) => choice.key)).toEqual(keys);
    expect(choices.filter((choice) => choice.kind === "decision" && choice.recommended).map((choice) => choice.key))
      .toEqual(recommendedKey ? [recommendedKey] : []);
    expect(choices.find((choice) => choice.key === "fix")).toMatchObject({ decision: "block" });
    expect(choices.find((choice) => choice.key === "leave")).toMatchObject({ decision: "drop" });
  });

  it.each([
    ["bloqueante travado, sem resposta de ninguém", stuckBlocking(), "stuck", "keep", true],
    ["bloqueante que uma pessoa já mandou corrigir", stuckBlocking({ humanDecision: "keep" }), "held", "keep", false],
    ["dúvida que uma pessoa já mandou corrigir", doubt({ humanDecision: "block", answerOptions: ["a", "b"] }), "held", "block", false],
  ] as const)("%s: corrigir, deixar como está ou comentar, sem escolha que só mantém o bloqueio", (_case, finding, standing, order, fixRecommended) => {
    expect(decisionChoicesRule.listDecisionChoices(finding, standing)).toEqual([
      { key: "fix", kind: "decision", decision: order, recommended: fixRecommended },
      { key: "leave", kind: "decision", decision: "accept_risk", recommended: false },
      { key: "comment", kind: "comment", decision: order },
    ]);
  });

  it("quem não decide não recebe escolha nenhuma", () => {
    expect(decisionChoicesRule.listDecisionChoices(doubt({ answerOptions: ["a", "b"] }), null)).toEqual([]);
  });
});

describe("readReturnReason — por que a dúvida respondida voltou à pessoa", () => {
  it.each([
    ["dúvida em aberto com a explicação da IA", doubt({ reviewerReply: "quebra o relatório" }), "quebra o relatório"],
    ["dúvida que ninguém respondeu ainda", doubt(), undefined],
    ["dúvida já respondida de novo", doubt({ reviewerReply: "quebra o relatório", humanDecision: "block" }), undefined],
    ["dúvida já corrigida", doubt({ reviewerReply: "feito", status: "fixed" }), undefined],
    ["sugestão pedida que a IA não conseguiu aplicar", doubt({ severity: "suggestion", reviewerReply: "o nome já existe" }), "o nome já existe"],
    ["sugestão pedida de novo", doubt({ severity: "suggestion", reviewerReply: "o nome já existe", requested: { by: "cesar", at: 1 } }), undefined],
    ["bloqueante com fala do revisor", stuckBlocking({ reviewerReply: "ainda falha" }), undefined],
  ] as const)("%s", (_case, finding, expected) => {
    expect(decisionChoicesRule.readReturnReason(finding)).toBe(expected);
  });
});

describe("listSuggestionChoices — corrigir ou deixar como está, sem comentário livre (o pedido da sugestão só leva os dois)", () => {
  const suggestion = (overrides: Partial<Finding> = {}): Finding => ({
    id: "s1", severity: "suggestion", title: "Login repetido", status: "open", introducedInRound: 1, ...overrides,
  });

  it.each([
    ["recomenda corrigir", { choice: "fix", reason: "r" }, [{ key: "fix", recommended: true }, { key: "leave", recommended: false }]],
    ["recomenda deixar como está", { choice: "leave", reason: "r" }, [{ key: "leave", recommended: true }, { key: "fix", recommended: false }]],
    ["antiga, sem recomendação", undefined, [{ key: "fix", recommended: false }, { key: "leave", recommended: false }]],
  ] as const)("sugestão que %s", (_case, recommendation, expected) => {
    expect(decisionChoicesRule.listSuggestionChoices(suggestion({ recommendation }))).toEqual(expected);
  });
});

describe("followSuggestionRecommendations — 'Seguir as recomendações e enviar'", () => {
  const suggestion = (id: string, recommendation?: Finding["recommendation"]): Finding => ({
    id, severity: "suggestion", title: id, status: "open", introducedInRound: 1, recommendation,
  });

  it("sem escolha da pessoa, a recomendação decide: corrigir pede ao autor, deixar como está tira da lista", () => {
    const suggestions = [suggestion("s-fix", { choice: "fix", reason: "r" }), suggestion("s-leave", { choice: "leave", reason: "r" })];
    expect(decisionChoicesRule.followSuggestionRecommendations(suggestions, new Map())).toEqual({ apply: ["s-fix"], skip: ["s-leave"] });
  });

  it("a escolha da pessoa vence a recomendação", () => {
    const suggestions = [suggestion("s1", { choice: "fix", reason: "r" }), suggestion("s2", { choice: "leave", reason: "r" })];
    const picks = new Map([["s1", "leave"], ["s2", "fix"]] as const);
    expect(decisionChoicesRule.followSuggestionRecommendations(suggestions, picks)).toEqual({ apply: ["s2"], skip: ["s1"] });
  });

  it("sugestão antiga, sem escolha nem recomendação, fica de fora e continua aberta", () => {
    const suggestions = [suggestion("s-old"), suggestion("s-old-picked")];
    const picks = new Map([["s-old-picked", "fix"]] as const);
    expect(decisionChoicesRule.followSuggestionRecommendations(suggestions, picks)).toEqual({ apply: ["s-old-picked"], skip: [] });
  });
});
