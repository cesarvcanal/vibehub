import { describe, it, expect } from "vitest";
import { analysisReportInput } from "./tools.js";

const SHA = "c".repeat(40);
const base = { card: "card-1", headSha: SHA, deliveredSha: "d".repeat(40), stage: "analysed", summary: "ok", refutedCount: 0, dimensions: [], findings: [] };
const blocking = {
  id: "f1", severity: "blocking", title: "t", problem: "p", fix: "x", dimension: "codeReview", status: "open",
  proof: { kind: "scenario", ref: "a.ts:3" }, scope: "pr",
};
const recommendation = { choice: "fix", reason: "O erro aparece para quem usa a tela." };
const { proof: _proof, ...blockingWithoutProof } = blocking;

describe("entrada da vibehub_analysis_report", () => {
  it("aceita o relatório completo", () => {
    expect(analysisReportInput.safeParse({ ...base, findings: [blocking] }).success).toBe(true);
  });
  it.each([
    ["bloqueante sem prova é recusado", { ...base, findings: [blockingWithoutProof] }],
    ["bloqueante com prova de referência vazia é recusado", { ...base, findings: [{ ...blocking, proof: { kind: "scenario", ref: "  " } }] }],
    ["achado sem problema explicado é recusado, como na revisão", { ...base, findings: [{ ...blocking, problem: "" }] }],
    ["dimensão desconhecida é recusada", { ...base, dimensions: [{ key: "estilo", status: "ran" }] }],
    ["achado derrubado não entra no relatório: refuted é recusado", { ...base, findings: [{ ...blocking, severity: "refuted" }] }],
    ["ids de achado repetidos são recusados: o done casa cada achado pelo id", { ...base, findings: [blocking, { ...blocking, title: "outro" }] }],
  ])("%s", (_case, report) => {
    expect(analysisReportInput.safeParse(report).success).toBe(false);
  });
  it.each([
    ["sem scope", { ...blocking, scope: undefined }, "scope"],
    ["suggestion sem recomendação", { ...blocking, severity: "suggestion" }, "recommendation"],
    ["question sem recomendação", { ...blocking, severity: "question" }, "recommendation"],
    ["sugestão fora do PR sem recomendação", { ...blocking, severity: "suggestion", scope: "outside" }, "recommendation"],
    ["melhoria sem arquivo, que vira sugestão, sem recomendação", { ...blocking, severity: "improvement" }, "recommendation"],
    ["recomendação com código de commit", { ...blocking, severity: "suggestion", recommendation: { choice: "fix", reason: "Veja o e6cfac8da" } }, "reason"],
    ["com código de commit no título", { ...blocking, title: "Login quebrou no e6cfac8da" }, "title"],
    ["com código de commit no problema", { ...blocking, problem: "Desde o e6cfac8da o login não abre." }, "problem"],
  ])("achado %s é recusado, com o campo na mensagem", (_case, finding, field) => {
    const parsed = analysisReportInput.safeParse({ ...base, findings: [finding] });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues.map((issue) => issue.path))).toContain(field);
  });
  it("bloqueante do PR sem recomendação passa, e scope e recomendação chegam intactos", () => {
    expect(analysisReportInput.safeParse({ ...base, findings: [blocking] }).success).toBe(true);
    const outside = { ...blocking, severity: "question", scope: "outside", recommendation: { choice: "leave", reason: "Fora do PR." } };
    expect(analysisReportInput.parse({ ...base, findings: [outside] }).findings[0]).toMatchObject({ scope: "outside", recommendation: outside.recommendation });
  });
  it.each([
    ["bloqueante", "blocking"],
    ["melhoria", "improvement"],
  ])("%s fora do PR é recusado: fora do PR o achado é pergunta ou sugestão, que a pessoa decide", (_case, severity) => {
    const outside = { ...blocking, severity, scope: "outside", recommendation: { choice: "leave", reason: "Fora do PR." } };
    const parsed = analysisReportInput.safeParse({ ...base, findings: [outside] });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message).join(" ")).toMatch(/outside finding is a question or a suggestion/);
  });
  it("done sem deliveredSha é recusado, com a mensagem que diz o que falta", () => {
    const { deliveredSha: _delivered, ...baseWithoutDelivered } = base;
    const withoutDelivered = analysisReportInput.safeParse({ ...baseWithoutDelivered, stage: "done" });
    expect(withoutDelivered.success).toBe(false);
    expect(withoutDelivered.error?.issues[0]?.message).toMatch(/deliveredSha/);
    expect(analysisReportInput.safeParse({ ...base, stage: "done", deliveredSha: "d".repeat(40) }).success).toBe(true);
  });
  it.each([
    ["deliveredSha que não é sha completo", { stage: "done", deliveredSha: "abc1234" }],
    ["sinceSha que não é sha completo", { round: 2, sinceSha: "abc1234" }],
    ["rodada zero", { round: 0 }],
  ])("%s é recusado", (_case, over) => {
    expect(analysisReportInput.safeParse({ ...base, ...over }).success).toBe(false);
  });
  it("achado herdado mantém a rodada de origem: a marca não some no done", () => {
    const inherited = { ...blocking, id: "r1-f1", fromRound: 1 };
    const parsed = analysisReportInput.parse({ ...base, stage: "done", findings: [inherited] });
    expect(parsed.findings[0]).toMatchObject({ id: "r1-f1", fromRound: 1 });
  });
  it("rodada nova com o ponto de partida é aceita", () => {
    expect(analysisReportInput.safeParse({ ...base, round: 2, sinceSha: "e".repeat(40) }).success).toBe(true);
  });
  it("frota indisponível exige o motivo", () => {
    expect(analysisReportInput.safeParse({ ...base, stage: "fleet_unavailable" }).success).toBe(false);
    expect(analysisReportInput.safeParse({ ...base, stage: "fleet_unavailable", unavailableReason: "CLI antigo" }).success).toBe(true);
  });
  it("achado corrigido sem o commit que o corrige é recusado, com a mensagem que diz o que falta", () => {
    const withoutCommit = analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blocking, status: "fixed" }] });
    expect(withoutCommit.success).toBe(false);
    expect(withoutCommit.error?.issues.map((issue) => issue.message)).toContain(
      "a fixed finding needs the sha of the commit that fixes it, or prDescriptionChange when the fix is only in the PR description: one of the two",
    );
    expect(analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blocking, status: "fixed", commit: "abc1234" }] }).success).toBe(true);
  });
  it("bloqueante corrigido só na descrição do PR fecha como corrigido, com o que mudou no texto e sem commit", () => {
    const fixedInDescription = { ...blocking, status: "fixed", prDescriptionChange: "a seção Testes passou a citar o comando rodado" };
    const parsed = analysisReportInput.parse({ ...base, stage: "done", findings: [fixedInDescription] });
    expect(parsed.findings[0]).toMatchObject({ status: "fixed", prDescriptionChange: "a seção Testes passou a citar o comando rodado" });
    expect(parsed.findings[0]).not.toHaveProperty("commit");
  });
  it.each([
    ["sem commit nem mudança na descrição", {}],
    ["com mudança na descrição em branco", { prDescriptionChange: "  " }],
    ["com commit e mudança na descrição ao mesmo tempo", { commit: "abc1234", prDescriptionChange: "o texto" }],
  ])("achado corrigido %s é recusado", (_case, fixedBy) => {
    const parsed = analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blocking, status: "fixed", ...fixedBy }] });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toContain(
      "a fixed finding needs the sha of the commit that fixes it, or prDescriptionChange when the fix is only in the PR description: one of the two",
    );
  });
  it("bloqueante corrigido sem prova e sem commit traz as duas recusas de uma vez", () => {
    const parsed = analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blockingWithoutProof, status: "fixed" }] });
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual(expect.arrayContaining([
      "a blocking finding needs proof: failing_test, rule or scenario with ref",
      "a fixed finding needs the sha of the commit that fixes it, or prDescriptionChange when the fix is only in the PR description: one of the two",
    ]));
  });
  it("a recusa do achado decidido fora de dúvida diz o que fazer com cada classe", () => {
    const decidedBlocking = analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blocking, status: "decided", decision: "deixa" }] });
    expect(decidedBlocking.error?.issues.map((issue) => issue.message)).toContain(
      "only a question is decided: a blocking or an improvement is fixed (with its commit, or prDescriptionChange " +
        "when the fix is only in the PR description) or stays open, a suggestion stays open",
    );
  });
  it("dúvida decidida sem a decisão é recusada com a mensagem que diz o que falta", () => {
    const withoutDecision = analysisReportInput.safeParse({ ...base, stage: "done", findings: [{ ...blocking, recommendation, severity: "question", status: "decided" }] });
    expect(withoutDecision.error?.issues.map((issue) => issue.message)).toContain("a decided question needs the person's decision, in one sentence");
  });
  it("dúvida que a pessoa decidiu sem mudar código fecha como decidida, com a decisão dela", () => {
    const question = { ...blocking, recommendation, severity: "question", status: "decided", decision: "fica como está: o cliente pediu assim" };
    expect(analysisReportInput.safeParse({ ...base, stage: "done", findings: [question] }).success).toBe(true);
  });
  it.each([
    ["decidida sem a decisão é recusada", { ...blocking, recommendation, severity: "question", status: "decided" }],
    ["decidida com a decisão em branco é recusada", { ...blocking, recommendation, severity: "question", status: "decided", decision: "  " }],
    ["só dúvida se decide: bloqueante decidido é recusado (corrige com commit ou fica aberto)", { ...blocking, status: "decided", decision: "deixa" }],
    ["só dúvida se decide: melhoria decidida é recusada", { ...blocking, severity: "improvement", status: "decided", decision: "deixa" }],
    ["só dúvida se decide: sugestão decidida é recusada", { ...blocking, recommendation, severity: "suggestion", status: "decided", decision: "deixa" }],
  ])("%s", (_case, finding) => {
    expect(analysisReportInput.safeParse({ ...base, stage: "done", findings: [finding] }).success).toBe(false);
  });
  it("a dimensão leva quantos achados a frota não verificou", () => {
    const dimensions = [{ key: "codeReview", status: "ran", unverifiedCount: 2, reason: "2 achados sem veredito" }];
    expect(analysisReportInput.parse({ ...base, dimensions }).dimensions[0]).toMatchObject({ unverifiedCount: 2 });
  });
  it("o relatório registra o /code-review e o /simplify, sem a contagem de derrubados", () => {
    const { refutedCount: _refutedCount, ...withoutRefutedCount } = base;
    const dimensions = [{ key: "codeReview", status: "ran" }, { key: "simplify", status: "ran" }];
    const parsed = analysisReportInput.parse({ ...withoutRefutedCount, dimensions });
    expect(parsed.dimensions.map((dimension) => dimension.key)).toEqual(["codeReview", "simplify"]);
    expect(parsed).not.toHaveProperty("refutedCount");
  });
  it("achado herdado de uma análise antiga volta com a dimensão que ela gravou: o done reenvia o achado como está", () => {
    const inherited = { ...blocking, id: "r1-f1", fromRound: 1, dimension: "security" };
    expect(analysisReportInput.parse({ ...base, stage: "done", findings: [inherited] }).findings[0]).toMatchObject({ dimension: "security" });
  });
});
