import { describe, expect, it } from "vitest";
import {
  applyAuthorResponses,
  autoMergeEligible,
  fleetRunForReaders,
  readDistinctHubCardId,
  readReviewSide,
  readReviewNewsSince,
  waivedSuggestions,
  blockingOpen,
  pendingImprovements,
  pendingQuestions,
  reviewModel,
  type Finding,
  type Review,
} from "./model.js";

function finding(over: Partial<Finding> = {}): Finding {
  return { id: "f1", severity: "blocking", title: "t", status: "open", introducedInRound: 1, ...over };
}

function review(findings: Finding[], round = 1): Review {
  return {
    id: "r1", cardId: "c1", projectId: "p1", prNumber: 1, prUrl: "u", prBranch: "b", base: "dev",
    reviewerUserId: "a", authorUserId: "b", mergerUserId: "c", reviewerCardId: "c2",
    round, phase: "reviewing", findings, log: [], nudges: 0, createdAt: 0, updatedAt: 0,
  };
}

describe("normalizeSubmittedFindings", () => {
  it("bloqueante sem prova vira sugestão", () => {
    expect(reviewModel.normalizeSubmittedFindings([{ severity: "blocking", title: "x" }], 1, [])[0].severity).toBe("suggestion");
    const vazia = reviewModel.normalizeSubmittedFindings(
      [{ severity: "blocking", title: "x", proof: { kind: "rule", ref: "" } }], 1, []);
    expect(vazia[0].severity).toBe("suggestion");
    const ok = reviewModel.normalizeSubmittedFindings(
      [
        { severity: "blocking", title: "x", proof: { kind: "failing_test", ref: "a.test.ts:12" } },
        { severity: "blocking", title: "y", proof: { kind: "rule", ref: "CLAUDE.md#3" } },
      ], 1, []);
    expect(ok[0]).toMatchObject({ severity: "blocking", status: "open", introducedInRound: 1, id: "f1" });
    expect(ok[1].id).toBe("f2");
  });

  it.each([
    ["bloqueante com prova", { severity: "blocking" as const, proof: { kind: "scenario" as const, ref: "src/old.ts:9" } }],
    ["bloqueante sem prova", { severity: "blocking" as const }],
    ["melhoria ancorada num arquivo", { severity: "improvement" as const, file: "src/old.ts" }],
  ])("%s fora do PR vira pergunta e guarda a recomendação: fora do PR, a IA só mexe se a pessoa mandar", (_case, item) => {
    const recommendation = { choice: "leave" as const, reason: "O código antigo não é do PR." };
    const [stored] = reviewModel.normalizeSubmittedFindings([{ ...item, title: "x", scope: "outside", recommendation }], 1, []);
    expect(stored).toMatchObject({ severity: "question", scope: "outside", recommendation });
  });

  it("sugestão e pergunta fora do PR ficam como vieram", () => {
    const recommendation = { choice: "leave" as const, reason: "O código antigo não é do PR." };
    const stored = reviewModel.normalizeSubmittedFindings([
      { severity: "suggestion", title: "s", scope: "outside", recommendation },
      { severity: "question", title: "q", scope: "outside", recommendation },
    ], 1, []);
    expect(stored.map((finding) => finding.severity)).toEqual(["suggestion", "question"]);
  });

  it("guarda o problema explicado e como resolver que o revisor mandou", () => {
    const [f] = reviewModel.normalizeSubmittedFindings(
      [{ severity: "suggestion", title: "cache sem teto", problem: "O mapa cresce sem limite e derruba o back.", fix: "Use um LRU de 500." }],
      1, []);
    expect(f).toMatchObject({ problem: "O mapa cresce sem limite e derruba o back.", fix: "Use um LRU de 500." });
  });

  it("ids continuam depois dos já existentes", () => {
    const out = reviewModel.normalizeSubmittedFindings([{ severity: "suggestion", title: "n" }], 1, [finding(), finding({ id: "f2" })]);
    expect(out[0].id).toBe("f3");
  });

  it("achado novo entra em qualquer rodada, com a rodada em que nasceu", () => {
    const proof = { kind: "scenario" as const, ref: "cenário X" };
    const out = reviewModel.normalizeSubmittedFindings([{ severity: "blocking", title: "n", proof }], 2, [finding()]);
    expect(out).toEqual([expect.objectContaining({ id: "f2", introducedInRound: 2, severity: "blocking" })]);
  });

  it.each([
    ["com o commit", { commit: "abc1234" }, { commit: "abc1234" }],
    ["só na descrição do PR", { prDescriptionChange: "A seção de testes cita os três casos." }, { reviewerReply: "A seção de testes cita os três casos." }],
  ])("bug que o revisor já corrigiu %s entra corrigido", (_case, fixedBy, recorded) => {
    const proof = { kind: "scenario" as const, ref: "src/a.ts:3" };
    const [stored] = reviewModel.normalizeSubmittedFindings([{ severity: "blocking", title: "n", proof, ...fixedBy }], 1, []);
    expect(stored).toMatchObject({ severity: "blocking", status: "fixed", ...recorded });
  });

  it("campos do servidor enviados pela IA não chegam ao resultado", () => {
    const sujo = {
      severity: "question", title: "q", humanDecision: "keep", humanAnswer: "faça X", commit: "abc",
      authorReply: "x", reviewerReply: "y", status: "fixed", introducedInRound: 1,
    } as unknown as Parameters<typeof reviewModel.normalizeSubmittedFindings>[0][number];
    const [f] = reviewModel.normalizeSubmittedFindings([sujo], 1, []);
    expect(f).toEqual({ id: "f1", severity: "question", title: "q", status: "open", introducedInRound: 1 });
    expect(pendingQuestions([f]).map((x) => x.id)).toEqual(["f1"]);
  });

  it("guarda scope e recomendação vindos da IA, e a review antiga sem os dois fica igual", () => {
    const recommendation = { choice: "leave" as const, reason: "Fora do que o PR mexeu." };
    const [withBoth] = reviewModel.normalizeSubmittedFindings([{ severity: "suggestion", title: "t", scope: "outside", recommendation }], 1, []);
    expect(withBoth).toMatchObject({ scope: "outside", recommendation });
    const [old] = reviewModel.normalizeSubmittedFindings([{ severity: "suggestion", title: "t" }], 1, []);
    expect(old).not.toHaveProperty("scope");
    expect(old).not.toHaveProperty("recommendation");
  });

  it("copia file, line, proof e fix", () => {
    const proof = { kind: "rule" as const, ref: "r", detail: "d" };
    const [f] = reviewModel.normalizeSubmittedFindings(
      [{ severity: "blocking", title: "t", file: "a.ts", line: 3, proof, fix: "troque" }], 1, []);
    expect(f).toMatchObject({ file: "a.ts", line: 3, proof, fix: "troque", severity: "blocking" });
  });

  it("as opções de resposta do revisor ficam só na dúvida: é a única que espera a escolha de uma pessoa", () => {
    const answerOptions = ["Recusar o CPF repetido agora", "Registrar como pendência deliberada"];
    const proof = { kind: "rule" as const, ref: "r" };
    const [question, blocking] = reviewModel.normalizeSubmittedFindings([
      { severity: "question", title: "q", answerOptions },
      { severity: "blocking", title: "b", proof, fix: "f", answerOptions },
    ], 1, []);
    expect(question.answerOptions).toEqual(answerOptions);
    expect(blocking).not.toHaveProperty("answerOptions");
  });

  it("item com id já existente é pulado (é veredito, não achado novo)", () => {
    const out = reviewModel.normalizeSubmittedFindings(
      [{ id: "f1", severity: "suggestion", title: "de novo" }, { severity: "suggestion", title: "novo" }], 1, [finding()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "f2", title: "novo" });
  });

  it("id informado que não existe é regerado como f<n>", () => {
    const out = reviewModel.normalizeSubmittedFindings([{ id: "zzz", severity: "suggestion", title: "n" }], 1, [finding()]);
    expect(out[0].id).toBe("f2");
  });

});

describe("melhoria autônoma (improvement)", () => {
  const imp = { severity: "improvement" as const, title: "extrai o laço duplicado", problem: "p", fix: "x" };

  it("entra presa ao arquivo que o PR mexe; sem arquivo, vira sugestão opcional", () => {
    const [anchored] = reviewModel.normalizeSubmittedFindings([{ ...imp, file: "src/a.ts", line: 3 }], 1, []);
    expect(anchored).toMatchObject({ severity: "improvement", status: "open", file: "src/a.ts" });
    const [loose] = reviewModel.normalizeSubmittedFindings([imp], 1, []);
    expect(loose.severity).toBe("suggestion");
    const [blank] = reviewModel.normalizeSubmittedFindings([{ ...imp, file: "  " }], 1, []);
    expect(blank.severity).toBe("suggestion");
  });

  it("o autor responde fixed ou wontfix com motivo", () => {
    const r = review([finding({ severity: "improvement" })]);
    expect(applyAuthorResponses(r, [{ id: "f1", status: "wontfix", reply: "mudaria o comportamento" }])[0].status).toBe("wontfix");
    expect(() => applyAuthorResponses(r, [{ id: "f1", status: "wontfix", reply: "" }])).toThrow(/resposta/);
  });

  it("pendente = aberta e ainda sem resposta do autor", () => {
    const fs = [
      finding({ severity: "improvement" }),
      finding({ id: "f2", severity: "improvement", authorReply: "apliquei" }),
      finding({ id: "f3", severity: "improvement", status: "fixed" }),
      finding({ id: "f4", severity: "suggestion" }),
    ];
    expect(pendingImprovements(fs).map((f) => f.id)).toEqual(["f1"]);
  });

  it("melhoria pendente leva a vez ao autor sem esperar ninguém; respondida, não segura", () => {
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "improvement" })], 1)).phase).toBe("fixing");
    const answered = finding({ severity: "improvement", authorReply: "apliquei" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([answered], 2)).phase).toBe("ready");
  });

  it("na última rodada a melhoria não vira impasse nem rodada nova", () => {
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "improvement" })], 3)).phase).toBe("ready");
    const q = finding({ id: "f2", severity: "question" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "improvement" }), q], 3)).phase).toBe("reviewing");
  });

  it("melhoria e dúvida juntas: o autor aplica a melhoria enquanto a dúvida espera a pessoa", () => {
    const q = finding({ id: "f2", severity: "question" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "improvement" }), q], 1)).phase).toBe("fixing");
  });

  it("melhoria nunca segura o merge automático", () => {
    const ready: Review = { ...review([finding({ severity: "improvement" })]), phase: "ready", reviewedSha: "a".repeat(40) };
    expect(autoMergeEligible(ready)).toBe(true);
  });
});

describe("applyAuthorResponses", () => {
  it("autor contesta sem resposta é recusado", () => {
    const r = review([finding()]);
    expect(() => applyAuthorResponses(r, [{ id: "f1", status: "contested", reply: "" }])).toThrow();
    expect(() => applyAuthorResponses(r, [{ id: "f1", status: "contested", reply: "   " }])).toThrow();
  });
  it("aplica fix e contestação sem mutar a revisão", () => {
    const r = review([finding(), finding({ id: "f2" })]);
    const out = applyAuthorResponses(r, [
      { id: "f1", status: "fixed", commit: "abc", reply: "feito" },
      { id: "f2", status: "contested", reply: "não procede" },
    ]);
    expect(out[0]).toMatchObject({ status: "fixed", commit: "abc", authorReply: "feito" });
    expect(out[1]).toMatchObject({ status: "contested", authorReply: "não procede" });
    expect(r.findings[0].status).toBe("open");
  });
  it("id desconhecido lança", () => {
    expect(() => applyAuthorResponses(review([finding()]), [{ id: "zz", status: "fixed", reply: "x" }])).toThrow();
  });
});

describe("applyReviewerVerdicts", () => {
  it("atualiza status e resposta; id desconhecido lança", () => {
    const r = review([finding()], 2);
    const out = reviewModel.applyReviewerVerdicts(r, [{ id: "f1", status: "fixed", reviewerReply: "ok" }]);
    expect(out[0]).toMatchObject({ status: "fixed", reviewerReply: "ok" });
    expect(r.findings[0].status).toBe("open");
    expect(() => reviewModel.applyReviewerVerdicts(r, [{ id: "zz", status: "fixed" }])).toThrow();
  });

  it("ordem que o revisor não consegue cumprir volta à pessoa como pergunta nova, com outras respostas", () => {
    const ordered = finding({ humanDecision: "keep", humanAnswer: "Use o cache antigo" });
    const answerOptions = ["Trocar por um cache novo", "Buscar sempre do servidor"];
    const [asked] = reviewModel.applyReviewerVerdicts(review([ordered], 2), [
      { id: "f1", status: "open", reviewerReply: "O cache antigo já foi removido.", answerOptions },
    ]);
    expect(asked).toMatchObject({ severity: "question", status: "open", answerOptions, reviewerReply: "O cache antigo já foi removido." });
    expect(asked).not.toHaveProperty("humanDecision");
    expect(asked).not.toHaveProperty("humanAnswer");
  });
});

describe("readPhaseAfterReviewerRound", () => {
  it("ready só sem bloqueante aberto e sem dúvida pendente", () => {
    const done = [
      finding({ status: "fixed" }),
      finding({ id: "f2", status: "accepted_risk" }),
      finding({ id: "f3", status: "dropped" }),
      finding({ id: "f4", severity: "question", humanDecision: "keep" }),
    ];
    expect(reviewModel.readPhaseAfterReviewerRound(review(done)).phase).toBe("ready");
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding()], 1)).phase).toBe("fixing");
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ status: "contested" })], 2)).phase).toBe("fixing");
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding()], 3))).toEqual({ phase: "impasse", impasseReason: "rodadas" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "question" })], 1)).phase).toBe("reviewing");
  });
  it("dúvida pendente não gasta rodada nem ganha de bloqueante aberto", () => {
    const q = finding({ id: "f2", severity: "question" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding(), q], 3))).toEqual({ phase: "impasse", impasseReason: "rodadas" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding(), q], 1)).phase).toBe("fixing");
  });
  it("dúvida decidida como block segura; drop libera", () => {
    const blocked = finding({ severity: "question", humanDecision: "block" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([blocked], 1)).phase).not.toBe("ready");
    expect(reviewModel.readPhaseAfterReviewerRound(review([finding({ severity: "question", humanDecision: "drop" })])).phase).toBe("ready");
  });
  it("sugestão nunca segura o ready", () => {
    const sug = [finding({ severity: "suggestion" }), finding({ id: "f2", severity: "suggestion" })];
    expect(reviewModel.readPhaseAfterReviewerRound(review(sug, 3)).phase).toBe("ready");
  });
  it.each<[string, Partial<Finding>]>([
    ["dúvida que a pessoa mandou corrigir", { severity: "question", humanDecision: "block" }],
    ["bloqueio que a pessoa mandou corrigir", { humanDecision: "keep" }],
    ["sugestão que a pessoa pediu", { severity: "suggestion", requested: { by: "mussa", at: 1 } }],
  ])("%s é do revisor, em qualquer rodada", (_case, ordered) => {
    for (const round of [1, 3, 5]) {
      expect(reviewModel.readPhaseAfterReviewerRound(review([finding(ordered)], round))).toEqual({ phase: "reviewing", reviewerApplies: true });
    }
  });
  it("com outra dúvida sem resposta, o revisor espera todas para aplicar de uma vez", () => {
    const answered = finding({ severity: "question", humanDecision: "block" });
    const unanswered = finding({ id: "f2", severity: "question" });
    expect(reviewModel.readPhaseAfterReviewerRound(review([answered, unanswered]))).toEqual({ phase: "reviewing" });
  });
  it("helpers", () => {
    const fs = [finding(), finding({ id: "f2", status: "contested" }), finding({ id: "f3", status: "fixed" }),
      finding({ id: "f4", severity: "question" }), finding({ id: "f5", severity: "question", humanDecision: "keep" })];
    expect(blockingOpen(fs).map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(pendingQuestions(fs).map((f) => f.id)).toEqual(["f4"]);
  });
});

describe("autoMergeEligible", () => {
  const ready = (findings: Finding[]): Review => ({ ...review(findings), phase: "ready", reviewedSha: "a".repeat(40) });

  it("pronta, com o commit revisado e nada em pé: mergeia sozinha", () => {
    expect(autoMergeEligible(ready([]))).toBe(true);
    expect(autoMergeEligible(ready([finding({ status: "fixed" }), finding({ id: "f2", severity: "suggestion", status: "wontfix" })]))).toBe(true);
    expect(autoMergeEligible(ready([finding({ severity: "question", status: "dropped", humanDecision: "drop" })]))).toBe(true);
    expect(autoMergeEligible(ready([finding({ status: "accepted_risk" })]))).toBe(true);
  });

  it("qualquer coisa em pé segura: sugestão aberta, contestado, fase que não é ready, sem commit revisado", () => {
    expect(autoMergeEligible(ready([finding({ severity: "suggestion" })]))).toBe(false);
    expect(autoMergeEligible(ready([finding({ status: "contested" })]))).toBe(false);
    expect(autoMergeEligible({ ...ready([]), phase: "reviewing" })).toBe(false);
    expect(autoMergeEligible({ ...ready([]), reviewedSha: undefined })).toBe(false);
  });

  it("merge já autorizado por quem mergeia: sugestão em pé não segura mais; bloqueante e dúvida seguram", () => {
    const authorized = (findings: Finding[]): Review => ({ ...ready(findings), mergeAuthorized: true });
    expect(autoMergeEligible(authorized([finding({ severity: "suggestion" })]))).toBe(true);
    expect(autoMergeEligible(authorized([finding({ severity: "suggestion", status: "contested" })]))).toBe(true);
    expect(autoMergeEligible(authorized([finding()]))).toBe(false);
    expect(autoMergeEligible(authorized([finding({ status: "contested" })]))).toBe(false);
    expect(autoMergeEligible(authorized([finding({ severity: "question" })]))).toBe(false);
    expect(autoMergeEligible({ ...authorized([]), approvePending: true })).toBe(false);
    expect(autoMergeEligible({ ...authorized([]), phase: "fixing" })).toBe(false);
  });

  it("merge autorizado: a sugestão que alguém já mandou o autor aplicar ('Fazer') segura até ele subir", () => {
    const authorized = (findings: Finding[]): Review => ({ ...ready(findings), mergeAuthorized: true });
    const asked = finding({ severity: "suggestion", requested: { by: "mussa", at: 1 } });
    expect(autoMergeEligible(authorized([asked]))).toBe(false);
    expect(autoMergeEligible(authorized([asked, finding({ id: "f2", severity: "suggestion" })]))).toBe(false);
  });

  it("waivedSuggestions: as sugestões em pé que o merge autorizado deixa passar (para os textos dizerem)", () => {
    const s1 = finding({ severity: "suggestion" });
    const asked = finding({ id: "f2", severity: "suggestion", requested: { by: "mussa", at: 1 } });
    expect(waivedSuggestions({ ...ready([s1, asked]), mergeAuthorized: true }).map((f) => f.id)).toEqual(["f1"]);
    expect(waivedSuggestions(ready([s1]))).toEqual([]);
  });
});

describe("requested — o pedido ao autor acaba quando o achado muda de mão (f10)", () => {
  const requested = { by: "mussa", at: 1 };

  it("a resposta do autor apaga o pedido", () => {
    const r = review([finding({ severity: "suggestion", requested })]);
    expect(applyAuthorResponses(r, [{ id: "f1", status: "fixed", reply: "feito" }])[0]!.requested).toBeUndefined();
  });

  it("o veredito do revisor apaga o pedido", () => {
    const r = review([finding({ severity: "suggestion", requested })]);
    expect(reviewModel.applyReviewerVerdicts(r, [{ id: "f1", status: "open" }])[0]!.requested).toBeUndefined();
  });
});

describe("fleetRunForReaders — o que a tela da revisão recebe da frota", () => {
  it("o motivo de um agente que falhou chega à tela, sem o resto do quadro da sonda", () => {
    const run = fleetRunForReaders({
      runId: "wf_1", name: "vibehub-pr-analysis", phases: ["Julgamento"], total: 1, done: 0, at: 1, finished: true, outcome: "failed",
      agents: [{ id: "a1", label: "juiz", phase: "Julgamento", status: "stopped", error: "You've hit your session limit", toolCount: 3 }],
    });
    expect(run.agents).toEqual([{ id: "a1", label: "juiz", phase: "Julgamento", status: "stopped", error: "You've hit your session limit" }]);
  });

  it.each([
    { model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5" },
    { model: "claude-opus-4-1-20250805", modelLabel: "Opus 4.1" },
    { model: "sonnet", modelLabel: "Sonnet" },
  ])("o modelo $model chega à tela com o nome e a versão: $modelLabel", ({ model, modelLabel }) => {
    const run = fleetRunForReaders({
      runId: "wf_1", name: "vibehub-pr-analysis", phases: ["Revisão"], total: 1, done: 0, at: 1, finished: false,
      agents: [{ id: "a1", label: "revisão: tests", phase: "Revisão", model, status: "running", toolCount: 0 }],
    });
    expect(run.agents[0]).toMatchObject({ model, modelLabel });
  });
});

describe("readDistinctHubCardId: o card que anexou o PR só conta quando não é o que corrige", () => {
  it.each([
    [{ cardId: "fix", hubCardId: "hub" }, "hub"],
    [{ cardId: "own", hubCardId: "own" }, undefined],
    [{ cardId: "own" }, undefined],
  ])("%o → %s", (review, expected) => {
    expect(readDistinctHubCardId(review)).toBe(expected);
  });
});

describe("readReviewSide: o papel de um card na revisão de um PR anexado", () => {
  it.each([
    [{ cardId: "fix", hubCardId: "hub" }, "fix", "author"],
    [{ cardId: "fix", hubCardId: "hub" }, "hub", "hub"],
    [{ cardId: "fix", hubCardId: "hub" }, "other", undefined],
    [{ cardId: "own", hubCardId: "own" }, "own", undefined],
    [{ cardId: "own" }, "own", undefined],
  ])("%o visto do card %s → %s", (review, cardId, expected) => {
    expect(readReviewSide(review, cardId)).toBe(expected);
  });
});

describe("readReviewNewsSince: o que o autor ainda não viu da revisão", () => {
  const AT_ANSWER = 1_000;
  function impasseAfterExtraCheck(): Review {
    const r = review([
      finding({ id: "f1", status: "fixed" }),
      finding({ id: "f2", status: "contested", introducedInRound: 3 }),
      finding({ id: "f3", severity: "question", introducedInRound: 3 }),
      finding({ id: "f4", severity: "question", humanDecision: "block", introducedInRound: 3 }),
      finding({ id: "f5", severity: "improvement", introducedInRound: 3 }),
      finding({ id: "f6", severity: "suggestion", introducedInRound: 3 }),
      finding({ id: "f7", severity: "suggestion", status: "dropped", introducedInRound: 3 }),
    ], 3);
    return {
      ...r,
      phase: "impasse",
      reviewedSha: "a9c036101272917766c5ef3d9bc4193df3883d4c",
      githubReviewId: 6137233687,
      log: [
        { at: AT_ANSWER, round: 3, who: "author", text: "respondi" },
        { at: 2_000, round: 3, who: "reviewer", text: "r3", items: [{ id: "f1", status: "fixed" }, { id: "f2", status: "open", isNew: true }, { id: "f3", status: "open", isNew: true }] },
        { at: 2_001, round: 3, who: "system", text: "Impasse" },
        { at: 3_000, round: 3, who: "human", text: "decidiu", by: "albert", items: [{ id: "f4", status: "open" }] },
      ],
    };
  }

  it("rodada do juiz depois da resposta do autor: contagem por severidade, achados novos e os que seguem com o humano", () => {
    expect(readReviewNewsSince(impasseAfterExtraCheck(), AT_ANSWER)).toEqual({
      phase: "impasse",
      round: 3,
      reviewedSha: "a9c036101272917766c5ef3d9bc4193df3883d4c",
      githubReviewId: 6137233687,
      open: { blocking: 2, question: 1, improvement: 1, suggestion: 1 },
      newFindingIds: ["f2", "f3"],
      withHuman: ["f2", "f4", "f3"],
      humanDecisions: [{ id: "f4", status: "open", by: "albert" }],
    });
  });

  it("fora do impasse só as dúvidas sem decisão seguem com o humano", () => {
    expect(readReviewNewsSince({ ...impasseAfterExtraCheck(), phase: "fixing" }, AT_ANSWER)?.withHuman).toEqual(["f3"]);
  });

  it("só a decisão humana depois do instante: sem achado novo, com a decisão", () => {
    expect(readReviewNewsSince(impasseAfterExtraCheck(), 2_500)).toMatchObject({ newFindingIds: [], humanDecisions: [{ id: "f4" }] });
  });

  it("fala de pessoa que não decide achado ('Tentar de novo') e pedido ao autor de aplicar sugestão não são novidade", () => {
    const r = impasseAfterExtraCheck();
    const after = {
      ...r,
      log: [
        ...r.log,
        { at: 4_000, round: 3, who: "human" as const, text: "Tentar de novo: os testes do merge rodam de novo.", by: "albert" },
        { at: 4_001, round: 3, who: "human" as const, text: "Pediu ao autor aplicar a sugestão f6.", by: "albert", items: [{ id: "f6", status: "open" as const }] },
      ],
    };
    expect(readReviewNewsSince(after, 3_000)).toBeUndefined();
  });

  it("nada do revisor nem de pessoa depois do instante: nada a contar", () => {
    expect(readReviewNewsSince(impasseAfterExtraCheck(), 3_000)).toBeUndefined();
  });
});
