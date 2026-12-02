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

  it.each([
    ["código de commit no título", { title: "Descrição atribui a correção só ao e6cfac8da" }],
    ["código de commit no problema", { problem: "A describe só recebeu os mocks no ea3f6cb3e, que o PR não cita." }],
    ["número interno do achado no título", { title: "Descrição e thread do f52 não batem" }],
    ["número interno do achado no problema", { problem: "O item f52 da descrição diz outra coisa." }],
  ])("achado com %s é recusado: quem decide pelo painel não sabe o que é", (_case, text) => {
    const parsed = reviewFinding.safeParse({ ...base, severity: "blocking", ...text });
    expect(parsed.success).toBe(false);
  });

  it("achado derrubado com código de commit passa: é só histórico e não pode recusar a rodada inteira", () => {
    expect(reviewFinding.safeParse({ severity: "refuted", title: "e6cfac8da já corrigiu o f3" }).success).toBe(true);
  });

  it("código de commit e número de achado continuam aceitos onde a IA do autor lê: como resolver e a prova", () => {
    const finding = {
      ...base, severity: "blocking",
      fix: "Atualize o item f52 da descrição citando ea3f6cb3e.",
      proof: { kind: "rule", ref: "AGENTS.md §14", detail: "o grep por ea3f6 no corpo do PR não acha nada" },
    };
    expect(reviewFinding.safeParse(finding).success).toBe(true);
  });

  it.each([
    ["tecla de função do PDV", "O atalho F4 do PDV não abre mais a tela de pagamento"],
    ["dar F5 na tela", "A tela só mostra o pedido novo depois de apertar F5"],
    ["código de lote em maiúsculas", "Etiqueta do lote CFE2024 sai em branco"],
  ])("texto de quem usa o sistema não é confundido com código: %s", (_case, title) => {
    expect(reviewFinding.safeParse({ ...base, severity: "blocking", title }).success).toBe(true);
  });

  it("texto claro com número comum, hora e palavra com f e dígito no meio passa", () => {
    const finding = {
      ...base, severity: "blocking",
      title: "A descrição do PR diz que 34 testes passaram, mas a tela de entrada de mercadoria não foi testada",
      problem: "Quem lê o PR às 10:24 acha que a tela foi conferida em 2026. O campo cpf2 e o arquivo f52a.ts não contam.",
    };
    expect(reviewFinding.safeParse(finding).success).toBe(true);
  });

  it("dúvida com 2 ou 3 respostas passa, na ordem do revisor (a recomendada primeiro)", () => {
    const answerOptions = ["Recusar o CPF repetido agora", "Registrar como pendência deliberada", "Unificar os cadastros"];
    const parsed = reviewFinding.parse({ ...base, severity: "question", answerOptions });
    expect(parsed.answerOptions).toEqual(answerOptions);
  });
});
