import { describe, expect, it } from "vitest";
import { reviewFinding } from "./tools.js";

describe("reviewFinding — o achado chega explicado ou é recusado na porta da IA", () => {
  const base = { title: "cache sem teto", problem: "O mapa cresce sem limite.", fix: "Use um LRU." };

  it("sugestão e bloqueante sem 'fix', ou qualquer achado sem 'problem', são recusados", () => {
    expect(reviewFinding.safeParse({ ...base, severity: "suggestion", fix: undefined }).success).toBe(false);
    expect(reviewFinding.safeParse({ ...base, severity: "blocking", fix: "  " }).success).toBe(false);
    expect(reviewFinding.safeParse({ ...base, severity: "question", problem: undefined }).success).toBe(false);
  });

  it("dúvida sem 'fix' e achado derrubado só com título passam", () => {
    expect(reviewFinding.safeParse({ ...base, severity: "question", fix: undefined, answerOptions: ["a", "b"] }).success).toBe(true);
    expect(reviewFinding.safeParse({ severity: "refuted", title: "x" }).success).toBe(true);
    expect(reviewFinding.safeParse({ ...base, severity: "suggestion" }).success).toBe(true);
  });

  it.each([
    ["sem respostas", undefined],
    ["com uma resposta só", ["Recusar o CPF repetido"]],
    ["com quatro respostas", ["a", "b", "c", "d"]],
    ["com resposta em branco", ["Recusar o CPF repetido", "  "]],
  ])("dúvida %s é recusada: a pessoa escolhe entre 2 e 3 respostas concretas", (_case, answerOptions) => {
    expect(reviewFinding.safeParse({ ...base, severity: "question", answerOptions }).success).toBe(false);
  });

  it("dúvida com 2 ou 3 respostas passa, na ordem do revisor (a recomendada primeiro)", () => {
    const answerOptions = ["Recusar o CPF repetido agora", "Registrar como pendência deliberada", "Unificar os cadastros"];
    const parsed = reviewFinding.parse({ ...base, severity: "question", answerOptions });
    expect(parsed.answerOptions).toEqual(answerOptions);
  });
});
