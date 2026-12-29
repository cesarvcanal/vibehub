import { describe, expect, it } from "vitest";
import { reviewModel } from "../services/review/model.js";
import { reviewFinding, reviewVerdict } from "./tools.js";

describe("reviewVerdict — o que volta à pessoa vem com o motivo", () => {
  const returned = { id: "f1", status: "open", answerOptions: ["Bloquear o desconto", "Avisar no caixa"] };

  it("respostas novas sem o motivo são recusadas", () => {
    expect(reviewVerdict.safeParse(returned).success).toBe(false);
    expect(reviewVerdict.safeParse({ ...returned, reviewerReply: "O preço cheio não chega ao caixa." }).success).toBe(true);
  });
});

describe("reviewFinding — o achado chega explicado ou é recusado na porta da IA", () => {
  const base = { title: "cache sem teto", problem: "O mapa cresce sem limite.", fix: "Use um LRU.", scope: "pr" };
  const recommendation = { choice: "fix", reason: "O mapa cresce a cada pedido e derruba o servidor." };
  const proof = { kind: "scenario", ref: "src/cache.ts:3" };

  it.each([
    ["bug", { severity: "blocking", proof }],
    ["melhoria", { severity: "improvement", file: "src/cache.ts" }],
  ])("%s do PR sem a correção é recusado: o revisor corrige ou pergunta, nunca só aponta", (_case, over) => {
    const parsed = reviewFinding.safeParse({ ...base, ...over });
    expect(parsed.error?.issues.map((issue) => issue.message).join(" ")).toMatch(/fix it yourself/);
    expect(reviewFinding.safeParse({ ...base, ...over, commit: "abc1234" }).success).toBe(true);
    expect(reviewFinding.safeParse({ ...base, ...over, prDescriptionChange: "Os testes citados batem com o PR." }).success).toBe(true);
  });

  it("achado fora do PR com commit é recusado: ali a IA só mexe se a pessoa mandar", () => {
    const outside = { ...base, severity: "blocking", proof, scope: "outside", recommendation, answerOptions: ["a", "b"] };
    expect(reviewFinding.safeParse({ ...outside, commit: "abc1234" }).success).toBe(false);
    expect(reviewFinding.safeParse(outside).success).toBe(true);
  });

  it("achado fora do PR que vira pergunta também traz as respostas concretas", () => {
    const parsed = reviewFinding.safeParse({ ...base, severity: "blocking", proof, scope: "outside", recommendation });
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain("answerOptions");
  });

  it("sugestão e bloqueante sem 'fix', ou qualquer achado sem 'problem', são recusados", () => {
    expect(reviewFinding.safeParse({ ...base, severity: "suggestion", recommendation, fix: undefined }).success).toBe(false);
    expect(reviewFinding.safeParse({ ...base, severity: "blocking", fix: "  " }).success).toBe(false);
    expect(reviewFinding.safeParse({ ...base, severity: "question", problem: undefined }).success).toBe(false);
  });

  it("dúvida sem 'fix' e achado derrubado só com título passam", () => {
    expect(reviewFinding.safeParse({ ...base, severity: "question", fix: undefined, answerOptions: ["a", "b"], recommendation }).success).toBe(true);
    expect(reviewFinding.safeParse({ severity: "refuted", title: "x" }).success).toBe(true);
    expect(reviewFinding.safeParse({ ...base, severity: "suggestion", recommendation }).success).toBe(true);
  });

  it.each([
    ["sem respostas", undefined],
    ["com uma resposta só", ["Recusar o CPF repetido"]],
    ["com quatro respostas", ["a", "b", "c", "d"]],
    ["com resposta em branco", ["Recusar o CPF repetido", "  "]],
  ])("dúvida %s é recusada: a pessoa escolhe entre 2 e 3 respostas concretas", (_case, answerOptions) => {
    expect(reviewFinding.safeParse({ ...base, severity: "question", answerOptions, recommendation }).success).toBe(false);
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

  it("código de commit e número de achado continuam aceitos onde a IA lê: como resolver e a prova", () => {
    const finding = {
      ...base, severity: "blocking", commit: "ea3f6cb3e",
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
    expect(reviewFinding.safeParse({ ...base, severity: "blocking", proof, commit: "abc1234", title }).success).toBe(true);
  });

  it("texto claro com número comum, hora e palavra com f e dígito no meio passa", () => {
    const finding = {
      ...base, severity: "blocking", proof, commit: "abc1234",
      title: "A descrição do PR diz que 34 testes passaram, mas a tela de entrada de mercadoria não foi testada",
      problem: "Quem lê o PR às 10:24 acha que a tela foi conferida em 2026. O campo cpf2 e o arquivo f52a.ts não contam.",
    };
    expect(reviewFinding.safeParse(finding).success).toBe(true);
  });

  it("dúvida com 2 ou 3 respostas passa, na ordem do revisor (a recomendada primeiro)", () => {
    const answerOptions = ["Recusar o CPF repetido agora", "Registrar como pendência deliberada", "Unificar os cadastros"];
    const parsed = reviewFinding.parse({ ...base, severity: "question", answerOptions, recommendation });
    expect(parsed.answerOptions).toEqual(answerOptions);
  });

  describe("scope e recomendação", () => {
    const outside = { ...base, severity: "improvement", scope: "outside", answerOptions: ["Trocar agora", "Abrir uma tarefa"] };

    it.each([
      ["sem scope", { ...base, severity: "blocking", scope: undefined }, "scope"],
      ["com scope fora da lista", { ...base, severity: "blocking", scope: "elsewhere" }, "scope"],
      ["suggestion sem recomendação", { ...base, severity: "suggestion" }, "recommendation"],
      ["question sem recomendação", { ...base, severity: "question", answerOptions: ["a", "b"] }, "recommendation"],
      ["achado fora do PR sem recomendação", outside, "recommendation"],
      ["melhoria sem arquivo, que o servidor guarda como sugestão, sem recomendação", { ...base, severity: "improvement" }, "recommendation"],
      ["bloqueante sem prova, que o servidor guarda como sugestão, sem recomendação", { ...base, severity: "blocking" }, "recommendation"],
      ["recomendação com código de commit", { ...base, severity: "suggestion", recommendation: { choice: "fix", reason: "Veja o e6cfac8da" } }, "reason"],
      ["recomendação com número de achado", { ...base, severity: "suggestion", recommendation: { choice: "fix", reason: "Igual ao f52" } }, "reason"],
      ["recomendação com motivo em branco", { ...base, severity: "suggestion", recommendation: { choice: "fix", reason: "  " } }, "reason"],
      ["recomendação com motivo acima de 300 caracteres", { ...base, severity: "suggestion", recommendation: { choice: "fix", reason: "a".repeat(301) } }, "reason"],
      ["recomendação com escolha fora da lista", { ...base, severity: "suggestion", recommendation: { choice: "ignore", reason: "x" } }, "choice"],
    ])("achado %s é recusado, com o campo que falta na mensagem", (_case, finding, field) => {
      const parsed = reviewFinding.safeParse(finding);
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues.map((issue) => issue.path))).toContain(field);
    });

    it.each([
      ["bloqueante do PR sem recomendação", { ...base, severity: "blocking", commit: "abc1234", proof: { kind: "rule", ref: "AGENTS.md §3" } }],
      ["melhoria do PR com arquivo, sem recomendação", { ...base, severity: "improvement", commit: "abc1234", file: "src/cache.ts" }],
      ["achado fora do PR com recomendação e respostas", { ...outside, recommendation: { choice: "leave", reason: "O código antigo não é do PR." } }],
      ["achado derrubado sem scope", { severity: "refuted", title: "x" }],
    ])("%s passa", (_case, finding) => {
      expect(reviewFinding.safeParse(finding).success).toBe(true);
    });

    it("a mensagem do scope ausente cita o campo", () => {
      const parsed = reviewFinding.safeParse({ ...base, severity: "blocking", scope: undefined });
      expect(parsed.error?.issues.map((issue) => issue.message).join(" ")).toMatch(/scope is required/);
    });

    it.each([
      ["bloqueante com prova", { ...base, severity: "blocking", proof: { kind: "scenario", ref: "src/old.ts:9" } }],
      ["melhoria", { ...base, severity: "improvement", file: "src/old.ts" }],
    ])("%s fora do PR chega ao painel como pergunta, com a recomendação e as respostas, e nunca é corrigido sozinho", (_case, finding) => {
      const { answerOptions } = outside;
      const recommendationToLeave = { choice: "leave", reason: "O código antigo não é do PR." };
      const parsed = reviewFinding.parse({ ...finding, scope: "outside", answerOptions, recommendation: recommendationToLeave });
      const [stored] = reviewModel.normalizeSubmittedFindings([parsed], 1, []);
      expect(stored).toMatchObject({ severity: "question", status: "open", scope: "outside", answerOptions, recommendation: recommendationToLeave });
    });

    it("scope e recomendação chegam intactos ao resultado", () => {
      const parsed = reviewFinding.parse({ ...outside, recommendation: { choice: "leave", reason: "Fora do PR." } });
      expect(parsed).toMatchObject({ scope: "outside", recommendation: { choice: "leave", reason: "Fora do PR." } });
    });
  });
});
