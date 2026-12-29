import { describe, expect, it } from "vitest";
import type { Finding, Review, ReviewNews } from "./model.js";
import {
  analysisPrompt, authorFixPrompt, authorMergeConflictPrompt, authorMergeGatePrompt, authorReviewNewsText, phaseNoticeText, reviewerApprovePrompt, reviewerDeltaPrompt, reviewerOrdersPrompt, reviewerRoundPrompt,
} from "./prompts.js";
import { RECHECK_SUBAGENT_DESCRIPTION } from "./workStep.constant.js";

function review(findings: Finding[] = []): Review {
  return {
    id: "r1", cardId: "c1", projectId: "p1", prNumber: 7, prUrl: "u", prBranch: "b", base: "main",
    reviewerUserId: "a", authorUserId: "b", mergerUserId: "c", reviewerCardId: "c2",
    round: 1, phase: "reviewing", findings, log: [], nudges: 0, createdAt: 0, updatedAt: 0,
  };
}

describe("verificação do merge vermelha: o que o autor recebe", () => {
  it("diz o comando que falhou com a base do PR, traz o fim da saída e lembra que a verificação roda na worktree dele", () => {
    const text = authorMergeGatePrompt({
      ...review(), phase: "ready", reviewedSha: "a".repeat(40),
      mergeGate: { sha: "a".repeat(40), state: "failed", output: "FAIL back/src/x.test.ts", at: 1 },
    });
    expect(text).toContain("npm run verify:changed -- origin/main");
    expect(text).toContain("FAIL back/src/x.test.ts");
    expect(text).toMatch(/deixe-a no commit que subiu, sem mudança não commitada/);
    expect(text).toMatch(/ao fim do seu turno o vibehub roda a verificação de novo/);
    expect(text).not.toMatch(/gh run rerun|GitHub Actions/);
  });
});

describe("rodada 1 do revisor: o /code-review no PR inteiro", () => {
  it("roda o /code-review pela ferramenta Skill no PR inteiro e espera o resultado antes de submeter", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toContain('skill "code-review", args "high origin/main...HEAD"');
    expect(text).toMatch(/espere o resultado dela/);
    expect(text.indexOf("/code-review high")).toBeLessThan(text.indexOf("vibehub_review_submit"));
  });
});

describe("o revisor resolve o que acha, numa passada só", () => {
  const SHA = "a".repeat(40);

  it("simplifica e commita, roda o /code-review uma vez, corrige, envia e só então entrega", () => {
    const text = reviewerRoundPrompt(review());
    const steps = ["skill /simplify", "skill /code-review high", "Corrija você mesmo", "git push origin HEAD:b", "vibehub_review_submit com"];
    const positions = steps.map((step) => text.indexOf(step));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((first, second) => first - second));
    expect(text.match(/args "high /g)).toHaveLength(1);
  });

  it("só pergunta quando a correção é duvidosa, sai do PR ou pode afetar o que já funciona", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toMatch(/Bug com solução clara nunca vira pergunta/);
    expect(text).toMatch(/pode quebrar ou mudar algo que já funciona/);
    expect(text).not.toMatch(/Não escreva no código do autor/);
  });

  it("os commits da correção levam o crédito do coautor", () => {
    const trailer = "Co-authored-by: Ana <ana@example.com>";
    expect(reviewerRoundPrompt(review(), { coauthorTrailer: trailer })).toContain(trailer);
    expect(reviewerDeltaPrompt({ ...review(), round: 2 }, { coauthorTrailer: trailer })).toContain(trailer);
  });

  it("a resposta da pessoa volta ao revisor como ordem, sem rodar as skills de novo", () => {
    const answered: Finding = {
      id: "f1", severity: "question", title: "Desconto em promoção", status: "open", introducedInRound: 1,
      humanDecision: "block", humanAnswer: "Vale só no preço cheio",
    };
    const requested: Finding = { id: "f2", severity: "suggestion", title: "Aviso curto", status: "open", introducedInRound: 1, requested: { by: "mussa", at: 1 } };
    const text = reviewerOrdersPrompt({ ...review([answered, requested]), round: 2, reviewedSha: SHA });
    expect(text).toContain("resposta de quem decidiu (faça o que ela diz): Vale só no preço cheio");
    expect(text).toContain("Aviso curto");
    expect(text).toContain("vibehub_review_submit");
    expect(text).not.toMatch(/skill "code-review"|skill \/simplify/);
  });
});

describe("rodadas 2 e 3 do revisor: o /code-review só no que mudou", () => {
  const SHA = "a".repeat(40);

  it("o comentário que virou commit volta ao revisor, que roda o /code-review só no diff desde o sha revisado e confere a lista fechada com ele", () => {
    const text = reviewerDeltaPrompt({ ...review(), round: 2, reviewedSha: SHA });
    expect(text).toContain(`args "high ${SHA}..HEAD"`);
    expect(text).toContain(`git diff ${SHA}..HEAD`);
  });

  it("com merge da base desde o sha revisado, o revisor troca o range pelo PR inteiro, sem o código da base", () => {
    const text = reviewerDeltaPrompt({ ...review(), round: 2, reviewedSha: SHA });
    expect(text).toMatch(new RegExp(`git rev-list --merges ${SHA}\\.\\.HEAD[^\\n]*troque o range por origin/main\\.\\.\\.HEAD`));
  });

  it("rodada 1, e rodada sem sha revisado, rodam o /code-review no PR inteiro", () => {
    expect(reviewerRoundPrompt(review())).toContain('args "high origin/main...HEAD"');
    expect(reviewerDeltaPrompt({ ...review(), round: 2 })).toContain('args "high origin/main...HEAD"');
  });

  it("rodada pedida pelo botão Rodar os agentes de novo manda a skill ler o PR inteiro, mesmo com sha revisado", () => {
    const text = reviewerDeltaPrompt({ ...review(), round: 4, reviewedSha: SHA, fullFleetRound: 4 });
    expect(text).toContain('args "high origin/main...HEAD"');
    expect(text).toContain("a skill lê o PR inteiro");
  });

  it("a rodada automática depois de uma pedida pelo botão volta a ler só o que mudou", () => {
    const text = reviewerDeltaPrompt({ ...review(), round: 3, reviewedSha: SHA, fullFleetRound: 2 });
    expect(text).toContain(`args "high ${SHA}..HEAD"`);
  });
});

describe("/code-review do revisor interrompido por um deploy", () => {
  it.each([
    ["rodada 1", reviewerRoundPrompt(review())],
    ["rodada 2", reviewerDeltaPrompt({ ...review(), round: 2, reviewedSha: "a".repeat(40) })],
  ])("na %s, a skill que parou sem resultado roda de novo uma vez, e a que falha de novo vira revisão à mão dita no summary", (_round, text) => {
    expect(text).toMatch(/parar sem resultado[^\n]*rode-a de novo, uma vez/);
    expect(text).toMatch(/revise o diff você mesmo e diga no summary que o \/code-review falhou/);
  });
});

describe("prompts da revisão: achado explicado", () => {
  it("o revisor é instruído a mandar o problema e como resolver, não só o título", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toMatch(/title, problem,/);
    expect(text).toMatch(/- problem: o problema em português do dia a dia/);
    expect(text).toMatch(/- fix: o que a IA vai fazer/);
  });

  it("o revisor escreve título e problema para quem não sabe programar: sem commit, número de achado nem termo de código", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toMatch(/Em title e problem, NUNCA: código de commit[^\n]*número de achado[^\n]*nome de função/);
    expect(text).toMatch(/O que é técnico[^\n]*vai em file, line e proof \(o detalhe em proof\.detail\)/);
  });

  it("da rodada 2 em diante, o achado novo que a correção criou segue a mesma regra de escrita", () => {
    const text = reviewerDeltaPrompt({ ...review(), round: 2, reviewedSha: "a".repeat(40) });
    expect(text).toMatch(/Em title e problem, NUNCA: código de commit[^\n]*número de achado[^\n]*nome de função/);
    expect(text).toMatch(/O que é técnico[^\n]*vai em file, line e proof \(o detalhe em proof\.detail\)/);
  });

  const requested = { by: "mussa", at: 1 };

  it("o revisor recebe o problema e como resolver de cada sugestão pedida", () => {
    const suggestion: Finding = {
      id: "f1", severity: "suggestion", title: "cache sem teto", status: "open", introducedInRound: 1, requested,
      problem: "O mapa cresce sem limite.", fix: "Use um LRU de 500.",
    };
    const text = reviewerOrdersPrompt(review([suggestion]));
    expect(text).toContain("problema: O mapa cresce sem limite.");
    expect(text).toContain("como resolver: Use um LRU de 500.");
  });

  it("problema e como resolver longos e em passos chegam inteiros, com as quebras indentadas sob o achado", () => {
    const fix = `1. Troque o Map por um LRU.\n2. Teste o teto.\n${"detalhe ".repeat(100)}`;
    const text = reviewerOrdersPrompt(review([
      { id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1, problem: "p", fix, requested },
    ]));
    expect(text).toContain("como resolver: 1. Troque o Map por um LRU.\n      2. Teste o teto.");
    expect(text).toContain("detalhe ".repeat(100).trim());
  });

  it("a lista publicada no GitHub também leva o problema", () => {
    expect(reviewerRoundPrompt(review())).toMatch(/\(severidade, arquivo:linha, problema, prova, como resolver\)/);
  });

  it("achado antigo, sem problema, segue saindo sem a parte vazia", () => {
    const oldFinding: Finding = { id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1, requested };
    expect(reviewerOrdersPrompt(review([oldFinding]))).not.toContain("problema:");
  });

  it("o revisor é instruído a dar 2 ou 3 respostas concretas a cada dúvida, a recomendada primeiro", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toMatch(/answerOptions\?/);
    expect(text).toMatch(/- answerOptions: obrigatório em question: 2 ou 3 respostas concretas/);
    expect(text).toMatch(/a primeira é a que você recomenda/);
  });

  it("a IA do autor e o revisor leem o que a pessoa respondeu à dúvida, como a ordem a cumprir", () => {
    const answeredDoubt: Finding = {
      id: "f1", severity: "question", title: "CPF repetido", status: "open", introducedInRound: 1, problem: "p",
      answerOptions: ["Recusar o CPF repetido agora", "Registrar como pendência"], humanDecision: "block",
      humanAnswer: "Recusar o CPF repetido agora",
    };
    const said = "resposta de quem decidiu (faça o que ela diz): Recusar o CPF repetido agora";
    expect(authorFixPrompt(review([answeredDoubt]))).toContain(said);
    expect(reviewerDeltaPrompt({ ...review([answeredDoubt]), round: 2 })).toContain(said);
  });

  it("sugestão pedida sai marcada no texto, com quem pediu", () => {
    const suggestion: Finding = { id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1, requested };
    expect(reviewerOrdersPrompt(review([suggestion]))).toContain("- f1 [suggestion, aberto, pedida por mussa] t");
  });
});

describe("autonomia corretiva: bug no que o PR fez se corrige, melhoria fora do escopo é sugestão", () => {
  const suggestion: Finding = { id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1 };

  it("o revisor classifica bug ou incongruência no que o PR fez como bloqueante ou dúvida, nunca como sugestão", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toContain("Bug ou incongruência no que o PR fez não é sugestão");
    expect(text).toMatch(/ou melhoria opcional; o que está fora do que o PR mudou leva scope outside/);
  });

  it("o autor corrige sem perguntar o que é bug, não amplia escopo, e na dúvida de intenção explica em vez de aplicar", () => {
    const text = authorFixPrompt(review([suggestion]));
    expect(text).toContain("Bug ou incongruência no que o PR fez: corrija sem perguntar");
    expect(text).toContain("dúvida sobre a intenção");
  });
});

describe("merge autorizado com sugestão em pé: os textos não dizem 'nada em aberto'", () => {
  const suggestion: Finding = { id: "f1", severity: "suggestion", title: "renomear", status: "open", introducedInRound: 1 };
  const ready = (r: Partial<Review> = {}): Review => ({ ...review([suggestion]), phase: "ready", reviewedSha: "a".repeat(40), ...r });

  it("aviso de fase e prompt do Approve contam as sugestões que não seguram", () => {
    const r = ready({ mergeAuthorized: true });
    expect(phaseNoticeText(r)).toMatch(/merge autorizado por quem mergeia; 1 sugestão em aberto não segura/);
    expect(phaseNoticeText(r)).not.toMatch(/nada em aberto/);
    expect(reviewerApprovePrompt(r)).toMatch(/merge autorizado por quem mergeia; 1 sugestão em aberto não segura/);
  });

  it("sem sugestão em pé, o texto de sempre", () => {
    expect(phaseNoticeText({ ...ready({ mergeAuthorized: true }), findings: [] })).toMatch(/nada em aberto/);
  });
});

describe("prompts da revisão: o merge por ordem", () => {
  it("caso real (PR #215): autor e revisor sabem que, mandados mergear por quem tem papel, mergeiam pelo vibehub_deliver", () => {
    const ready = { ...review(), phase: "ready" as const, reviewedSha: "a".repeat(40) };
    for (const text of [authorFixPrompt(review()), reviewerRoundPrompt(review()), reviewerApprovePrompt(ready)]) {
      expect(text).toMatch(/Não mergeie o PR por conta própria/);
      expect(text).toMatch(/mandar mergear NESTE card, mergeie: chame vibehub_deliver com card e from = o \$VIBEHUB_CARD_ID/);
      expect(text).toMatch(/authorized: true/);
      expect(text).toMatch(/Nunca por `gh pr merge`/);
      expect(text).not.toMatch(/nada de vibehub_deliver|não chame vibehub_deliver/);
    }
  });
});

describe("prompts da revisão: tempo de cada rodada", () => {
  it("revisor e autor testam por recorte e sabem que antes do merge o vibehub espera o CI ou roda o verify:changed, sem mandar ler o CI", () => {
    const delta = { ...review(), round: 2, reviewedSha: "a".repeat(40) };
    for (const text of [reviewerRoundPrompt(review()), reviewerDeltaPrompt(delta), authorFixPrompt(review())]) {
      expect(text).toMatch(/rode só os testes do que o PR tocou/);
      expect(text).toMatch(/antes do merge o vibehub espera o CI do GitHub \(ou, sem CI, roda o verify:changed do repositório/);
      expect(text).not.toMatch(/gh pr checks|gh run/);
    }
  });

  it("comando de teste longo troca por recorte no mesmo limite do AGENTS.md, uns 2 minutos", () => {
    for (const text of [reviewerRoundPrompt(review()), authorFixPrompt(review())]) {
      expect(text).toContain("Comando que passaria de uns 2 minutos troca por um recorte menor");
    }
  });

  it("palavra reservada na fala citada sai desarmada; branch, caminho e comandos do PR chegam intactos", () => {
    // Finding f1 of the review of #264: defusing the whole prompt changed the card's branch and the push created another one.
    const f: Finding = {
      id: "f1", severity: "blocking", title: "o ultracode some", status: "open", introducedInRound: 1,
      problem: "Sem o ULTRATHINK na barra.", fix: "Volte o ultracode em src/ultracode.ts.",
      proof: { kind: "failing_test", ref: "src/ultracode.test.ts:3", detail: "falha com ultrathink" },
      authorReply: "mantém o ultracode", reviewerReply: "o ultrathink segue",
    };
    const base = { ...review([f]), prBranch: "card/suporte-ultracode-ab12" };
    const delta = { ...base, round: 2, reviewedSha: "a".repeat(40) };
    for (const text of [reviewerDeltaPrompt(delta), authorFixPrompt(base)]) {
      expect(text).toContain("src/ultracode.test.ts:3");
      for (const piece of ["o ultra-code some", "Sem o ULTRA-THINK", "Volte o ultra-code em src/ultracode.ts", "falha com ultra-think",
        "mantém o ultra-code", "o ultra-think segue"]) expect(text).toContain(piece);
    }
    expect(reviewerDeltaPrompt(delta)).toContain("git reset --hard origin/card/suporte-ultracode-ab12");
    expect(authorFixPrompt(base)).toContain("git push origin HEAD:card/suporte-ultracode-ab12");
  });
});

describe("prompts da revisão: bug não é sugestão", () => {
  it("o revisor é instruído a bloquear bug real no escopo do PR (com cenário) e a deixar como sugestão só o que não é bug", () => {
    for (const text of [reviewerRoundPrompt(review()), authorFixPrompt(review())]) {
      expect(text).toMatch(/Bug no código deste PR \(comportamento errado, falha, quebra, brecha de segurança, perda de dado, regressão\) TEM essa prova: é bloqueante/);
      expect(text).toMatch(/Sugestão é só o que não é bug no escopo/);
    }
    const round = reviewerRoundPrompt(review());
    expect(round).toMatch(/- suggestion: SÓ o que não é bug no escopo do PR/);
    expect(round).toContain("blocking com proof.kind = scenario (ref = arquivo:linha, detail = o caso que dá errado)");
  });
});

describe("quem age em cada achado: revisor e autor leem as mesmas classes", () => {
  const improvement: Finding = {
    id: "f1", severity: "improvement", title: "tira a duplicação", status: "open", introducedInRound: 1, file: "src/a.ts", fix: "x",
  };
  const delta = { ...review([improvement]), round: 2, reviewedSha: "a".repeat(40) };
  const texts = [reviewerRoundPrompt(review()), reviewerDeltaPrompt(delta), authorFixPrompt(review([improvement]))];

  it("o mesmo bloco de classes chega ao revisor (rodada e delta) e ao autor que corrige a rodada", () => {
    for (const text of texts) {
      expect(text).toContain("Autonomia técnica não é autonomia de produto");
      expect(text).toMatch(/- improvement — a IA aplica sozinha/);
      expect(text).toMatch(/- question — espera a decisão de uma pessoa/);
    }
  });

  it("revisor e autor leem que estilo, nome, comentário ou volta que viola regra escrita é blocking com proof.kind = rule", () => {
    for (const text of texts) {
      expect(text).toMatch(/Linha do PR que viola uma regra escrita do repo \(AGENTS\.md, CLAUDE\.md ou equivalente\) é blocking com proof\.kind = rule, mesmo quando é de estilo, nome, comentário, duplicação ou volta desnecessária/);
      expect(text).toMatch(/se uma regra escrita exige a melhoria, é blocking/);
      expect(text).not.toMatch(/fugir do padrão estabelecido do repo;/);
    }
  });

  it("estilo e nome sem regra escrita que os decida continuam sugestão", () => {
    for (const text of texts) {
      expect(text).toContain("automática (estilo, nome ou refatoração que nenhuma regra escrita decide).");
    }
  });

  it("o autor corrige bug com o teste que falha sem a correção, visto vermelho antes do verde", () => {
    expect(authorFixPrompt(review([improvement]))).toContain("com commit e com um teste que falha sem a correção (o vermelho visto antes do verde)");
  });

  it("o autor não recebe ordem de recusar volta desnecessária que o revisor bloqueou por regra escrita", () => {
    expect(authorFixPrompt(review([improvement])))
      .toContain("- Fora do escopo, feature nova ou mudança de uma decisão intencional: não faça; responda explicando.");
  });

  it("dúvida só para decisão de intenção ou produto, inclusive colisão com o que já funcionava; nunca como saída fácil", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toMatch(/mudar regra de negócio ou o comportamento esperado/);
    expect(text).toMatch(/altera algo que já funcionava sem deixar claro que era a intenção, ou pode colidir com uma funcionalidade existente/);
    expect(text).toMatch(/Dúvida não é saída fácil: erro comprovado com uma solução coerente com o que foi pedido é blocking/);
    expect(text).toMatch(/Os exemplos ilustram o critério; não são uma lista fechada/);
  });

  it("melhoria presa ao escopo: o revisor ancora no arquivo do PR e o autor não sai dele", () => {
    expect(reviewerRoundPrompt(review())).toMatch(/file obrigatório, num arquivo que o PR altera/);
    expect(reviewerRoundPrompt(review())).toContain('severity: "blocking" | "improvement" | "suggestion" | "question" | "refuted"');
    const text = authorFixPrompt(review([improvement]));
    expect(text).toMatch(/Melhorias autônomas \(aplique agora, sem esperar ninguém/);
    expect(text).toContain("- f1 [improvement, aberto] tira a duplicação (src/a.ts)");
    expect(text).toMatch(/só nos arquivos que o PR já altera/);
    expect(text).toMatch(/wontfix só em sugestão e melhoria/);
  });

  it("em bug e melhoria, o autor decide como resolver, não o que o sistema faz", () => {
    expect(authorFixPrompt(review())).toMatch(/Em bug e melhoria, você decide COMO resolver, não O QUE o sistema deve fazer/);
  });

  it("no delta o revisor confere a melhoria aplicada e trata como bug novo a que saiu do escopo", () => {
    const answered = { ...improvement, authorReply: "apliquei", commit: "abc" };
    const r: Review = {
      ...review([answered]), round: 2, reviewedSha: "a".repeat(40),
      log: [{ at: 1, round: 1, who: "author", text: "x", items: [{ id: "f1", status: "open" }] }],
    };
    const text = reviewerDeltaPrompt(r);
    expect(text).toMatch(/Melhorias que o autor respondeu/);
    expect(text).toContain("- f1 [improvement, aberto] tira a duplicação");
    expect(text).toMatch(/saiu do escopo do PR ou mudou comportamento: achado novo blocking, que você corrige/);
  });
});

describe("prompt da análise de PR", () => {
  const input = { cardId: "card-9", prNumber: 636, prUrl: "https://github.com/acme/erp/pull/636", branch: "feat-x", base: "dev" };

  it("define o que é prova antes das classes, que a citam como \"regras acima\"", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    const proofRule = text.indexOf("blocking só com prova: o teste que falha, a regra escrita do repo");
    expect(proofRule).toBeGreaterThan(-1);
    expect(proofRule).toBeLessThan(text.indexOf("Precisa de prova (regras acima)"));
  });

  it("a correção de cada achado e a reconferência avisam o painel pela vibehub_analysis_step, com o card certo", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toContain('vibehub_analysis_step com card: "card-9", kind: "fixing" e findingId');
    expect(text).toContain('kind: "fixed", findingId e commit');
    expect(text).toContain('vibehub_analysis_step com card: "card-9", kind: "recheck"');
  });

  it("correção entregue depois do done grava o done de novo, para o selo acompanhar", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toContain("toda correção entregue depois do done (verificação vermelha, reconferência) grava o done de novo");
  });

  it("parte do código atual da PR e lê as regras do repositório antes de julgar", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toContain("git fetch origin && git reset --hard origin/feat-x");
    expect(text).toContain("AGENTS.md");
  });

  it("roda o /code-review com --fix no PR inteiro, contra a base da PR", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toContain('args "high origin/dev...HEAD --fix"');
  });

  it("grava o relatório no próprio card depois do juiz e no fim", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toContain("vibehub_analysis_report");
    expect(text).toContain('stage: "analysed"');
    expect(text).toContain('stage: "done"');
    expect(text).toContain('card: "card-9"');
  });

  it("o relatório done repete o codeReview do passo 3 e só completa a simplificação: o veredito depende delas", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toMatch(/stage: "done"[^\n]*as dimensions do passo 3 com o codeReview igual e o simplify no estado do passo 6/);
  });

  it("o relatório done leva o headSha do passo 1, não o das correções, como o servidor exige", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toMatch(/stage: "done"[^\n]*o mesmo headSha do passo 1/);
  });

  it("entrega sem authorized por conta própria, e mergeia com authorized e from = o próprio card quando a pessoa manda", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/Entregue as correções[^\n]*sem authorized/);
    expect(text).toMatch(/Se a pessoa mandar mergear[^\n]*vibehub_deliver com card = "card-9", from = "card-9", branch = "dev" e authorized: true/);
    expect(text).not.toContain("o merge é de uma pessoa");
  });

  it("o relatório analysed vai uma vez só, como o servidor exige", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toMatch(/stage: "analysed"[^\n]*uma vez só/);
  });

  it("skill que parou sem resultado (o processo caiu, como num deploy) roda de novo uma vez do zero, e parando de novo vira fleet_unavailable", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toMatch(
      /parar sem resultado[^\n]*descarte o que ela deixou sem commit \(git checkout -- \.\) e rode-a de novo, uma vez; se parar de novo, siga a linha do fleet_unavailable/,
    );
  });

  it("achado que se corrige só na descrição do PR é corrigido nela e fecha como fixed com prDescriptionChange, sem commit", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/se corrige só na descrição do PR[^\n]*gh pr edit[^\n]*--body-file[^\n]*sem commit nem vibehub_analysis_step/);
    expect(text).toMatch(/stage: "done"[^\n]*"fixed" e o commit, "fixed" e prDescriptionChange/);
  });

  it("a entrega não contradiz a correção na descrição: o deliver vai sem body para não reescrever a descrição inteira", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).not.toContain("a descrição do PR é do autor");
    expect(text).toMatch(/sem title nem body \(o deliver reescreveria a descrição inteira do autor; o achado da descrição se corrige como no passo 5\)/);
  });

  it("só a descrição corrigida, sem commit novo, entrega como deliveredSha o sha do passo 1", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toContain("o sha do passo 1 se nenhum commit foi entregue");
  });

  it("dúvida respondida sem mudança de código fecha como decided, com a decisão da pessoa, num novo relatório done", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/Quando a pessoa responder uma question[^\n]*status "decided" e decision[^\n]*grave de novo o relatório done/);
    expect(text).toMatch(/stage: "done"[^\n]*"decided" com a decision/);
  });

  it("dúvida cuja resposta pede mudança é corrigida, entregue e gravada como fixed num novo done, mesmo depois do passo 8", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(input)).toMatch(
      /Quando a pessoa responder uma question: se a resposta pede mudança, corrija como no passo 5, entregue \(passo 7\) e marque fixed com o commit[^\n]*Nos dois casos, se o done já foi gravado, grave de novo o relatório done/,
    );
  });

  it("sem a skill /code-review, reporta fleet_unavailable e para, sem análise sozinho no lugar dela", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toContain('stage: "fleet_unavailable"');
    expect(text).toMatch(/Não rode a análise sozinho/);
  });

  it("só a sessão principal escreve, e um subagente sem contexto reconfere o que a correção mudou", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/único escritor/);
    expect(text).toContain("git diff <sha analisado>..HEAD");
  });

  it("as questions só são perguntadas depois que os bloqueantes foram corrigidos e entregues, todas numa pergunta só", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    const askStep = text.indexOf("Pergunte as questions");
    expect(askStep).toBeGreaterThan(text.indexOf("Entregue as correções"));
    expect(text).toMatch(/question: não pergunte agora/);
    expect(text).toMatch(/Pergunte as questions[^\n]*uma chamada só da AskUserQuestion/);
  });

  it("testes do achado filtrados durante a correção e uma rodada só do recorte no fim, sem repetir o que já passou", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/Durante a correção, rode só o teste do achado, filtrado pelo caso/);
    expect(text).toMatch(/uma rodada só dos testes dos arquivos que você mexeu/);
    expect(text).toMatch(/nunca a suíte inteira/);
    expect(text).toMatch(/não rode de novo o teste que já passou/);
  });

  it("classifica com o mesmo critério da revisão e só pergunta o que é de intenção", async () => {
    const { analysisPrompt, reviewerRoundPrompt: round } = await import("./prompts.js");
    const text = analysisPrompt(input);
    const classes = round(review()).match(/Quem age em cada achado[^]*?não são uma lista fechada\./)?.[0];
    expect(classes).toBeDefined();
    expect(text).toContain(classes!);
  });

  it("corrige com teste primeiro, comenta tudo na PR e entrega sem merge próprio nem reescrever a descrição", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(input);
    expect(text).toMatch(/teste que reproduz/);
    expect(text).not.toContain("${");
    expect(text).toContain('vibehub_deliver com card = "card-9" e branch = "dev"');
    expect(text.split("\n").find((line) => line.startsWith("7."))).not.toContain("authorized: true");
    expect(text).toMatch(/sem title nem body/);
  });

  it("publica os comentários dos achados e o resumo numa única revisão COMMENT, como pede o AGENTS.md", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const publishStep = analysisPrompt(input).split("\n").find((line) => line.startsWith("9.")) ?? "";
    expect(publishStep).toContain("pulls/636/reviews --method POST");
    expect(publishStep).toContain('"event": "COMMENT"');
    expect(publishStep).not.toContain("pulls/636/comments");
    expect(publishStep).not.toContain("gh pr review 636 --comment");
  });

  it("revisão recusada por um comentário fora do diff: o achado vai para o resumo e a revisão sai de novo", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const publishStep = analysisPrompt(input).split("\n").find((line) => line.startsWith("9.")) ?? "";
    expect(publishStep).toContain("422");
    expect(publishStep).toContain("PENDING");
  });

  it("push recusado porque a PR andou: rebase sobre o código novo, nunca o reset que apagaria as correções", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const deliverStep = analysisPrompt(input).split("\n").find((line) => line.startsWith("7."))!;
    expect(deliverStep).toContain("git fetch origin && git rebase origin/feat-x");
    expect(deliverStep).not.toMatch(/reset|passo 1/);
    expect(analysisPrompt(input).match(/reset --hard/g)).toHaveLength(1);
  });
});

describe("aviso ao autor: o painel publicou revisão nova", () => {
  const SHA = "a9c036101272917766c5ef3d9bc4193df3883d4c";
  const news: ReviewNews = {
    phase: "impasse", round: 3, reviewedSha: SHA, githubReviewId: 6137233687,
    open: { blocking: 12, question: 2, improvement: 2, suggestion: 1 },
    newFindingIds: ["f139", "f140"], withHuman: ["f124", "f139", "f140"],
    humanDecisions: [{ id: "f124", status: "accepted_risk", by: "albert" }],
  };
  const pr = { ...review(), prNumber: 633, prUrl: "https://github.com/multiversoatacado/erp-aux/pull/633", round: 3, phase: "impasse" as const };

  it("diz o número da revisão no GitHub, o commit, a contagem por severidade, os achados novos, os que seguem com o humano e a situação", () => {
    const text = authorReviewNewsText(pr, news, "impasse: o revisor humano decide cada item travado");
    for (const piece of [
      "[vibehub · revisão de PR]", "PR #633", "rodada 3.",
      "https://github.com/multiversoatacado/erp-aux/pull/633#pullrequestreview-6137233687", "commit a9c0361",
      "12 bloqueia", "2 decisão", "2 melhoria", "1 sugestão",
      "Achados novos: f139, f140", "Seguem com o humano (decide no painel): f124, f139, f140",
      "f124: risco aceito (albert)", "Situação: impasse: o revisor humano decide cada item travado",
    ]) expect(text).toContain(piece);
    expect(text).toMatch(/não trate o PR como pronto para o merge/i);
    expect(text).toMatch(/avise quem/i);
  });

  it("sem número lido no GitHub diz isso, e sem novidade numa parte diz 'nenhum'", () => {
    const text = authorReviewNewsText(pr, { ...news, githubReviewId: undefined, newFindingIds: [], withHuman: [], humanDecisions: [] }, "a vez é do autor");
    expect(text).toContain("número da revisão no GitHub não lido");
    expect(text).toContain("Achados novos: nenhum");
    expect(text).toContain("Seguem com o humano (decide no painel): nenhum");
    expect(text).not.toContain("Decisões humanas");
  });
});

describe("prompt da rodada nova da análise de PR", () => {
  const SINCE_SHA = "d".repeat(40);
  const inheritedBlocking = {
    id: "r1-f1", severity: "blocking" as const, title: "corrida no merge", problem: "p", fix: "x", dimension: "correctness" as const,
    status: "open" as const, fromRound: 1, file: "back/src/a.ts", line: 12, proof: { kind: "scenario" as const, ref: "a.ts:12" },
  };
  const round2 = {
    cardId: "card-9", prNumber: 636, prUrl: "https://github.com/acme/erp/pull/636", branch: "feat-x", base: "dev",
    round: 2, sinceSha: SINCE_SHA, inherited: [inheritedBlocking],
  };

  it("rodada 2 passa ao /code-review só o que mudou desde o sinceSha e confere merge da base antes", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const text = analysisPrompt(round2);
    expect(text).toMatch(/^\[vibehub · análise de PR\] rodada 2 · PR #636/);
    expect(text).toContain(`args "high ${SINCE_SHA}..HEAD --fix"`);
    expect(text).toContain("troque o range por origin/dev...HEAD e tire o sinceSha do relatório");
    expect(text).toContain(`git rev-list --merges ${SINCE_SHA}..origin/feat-x`);
    expect(text).toContain(`git merge-base --is-ancestor ${SINCE_SHA} origin/feat-x`);
    expect(text).toContain("round: 2");
  });

  it("rodada sem ponto de partida lê o PR inteiro e não fala em sinceSha", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    const { sinceSha: _since, ...wholePr } = round2;
    const text = analysisPrompt(wholePr);
    expect(text).toContain("rodada 2");
    expect(text).not.toContain("sinceSha");
    expect(text).not.toContain("rev-list --merges");
  });

  it("rodada 2 lista os achados herdados pelo id, com arquivo e linha", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(round2)).toMatch(/r1-f1 · blocking · corrida no merge · back\/src\/a\.ts:12/);
  });

  it("rodada 2 sem herdados não fala em achados herdados", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt({ ...round2, inherited: [] })).not.toContain("herdad");
  });

  it("a revisão publicada da rodada 2 diz a rodada no resumo", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt(round2)).toContain('"body": "Rodada 2: <resumo>"');
  });

  it.each([
    ["rodada 1", {}],
    ["rodada 2", { round: 2, sinceSha: SINCE_SHA }],
  ])("o done da %s pede o deliveredSha", async (_case, over) => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt({ ...round2, round: undefined, sinceSha: undefined, inherited: undefined, ...over }))
      .toMatch(/stage: "done"[^\n]*deliveredSha/);
  });

  it("rodada 1 continua sem a palavra rodada no cabeçalho", async () => {
    const { analysisPrompt } = await import("./prompts.js");
    expect(analysisPrompt({ ...round2, round: undefined, sinceSha: undefined, inherited: undefined }))
      .toMatch(/^\[vibehub · análise de PR\] PR #636/);
  });
});

describe("revisão de PR pelo /code-review da Anthropic, com cada decisão em três partes", () => {
  const analysisInput = { cardId: "card-9", prNumber: 636, prUrl: "https://github.com/acme/erp/pull/636", branch: "feat-x", base: "dev" };
  const suggestion: Finding = { id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1, fix: "x" };
  const SHA = "a".repeat(40);

  it("na análise, o que o --fix mexeu por um item que não vira achado é desfeito, e cada commit leva só a correção dos achados registrados", () => {
    const text = analysisPrompt(analysisInput);
    expect(text).toMatch(/Item que não se confirma e não vira finding: desfaça tudo o que o --fix mexeu por ele, com a ferramenta Edit, devolvendo o texto original de git show HEAD:<arquivo>/);
    expect(text).toMatch(/Antes de cada commit, rode git diff e confira que ele traz só a correção dos achados registrados: o que não for de nenhum deles, desfaça com a ferramenta Edit[^\n]*o commit leva só os arquivos dos achados que ele lista/);
    expect(text.indexOf("Antes de cada commit, rode git diff")).toBeLessThan(text.indexOf("6. Simplificação"));
  });

  it("a análise roda o /code-review com --fix pela ferramenta Skill, sem a frota feita à mão", () => {
    const text = analysisPrompt(analysisInput);
    expect(text).toContain('Rode a skill /code-review pela ferramenta Skill, com args "high origin/dev...HEAD --fix"');
    expect(text).not.toContain("Workflow(");
  });

  it.each([
    ["o revisor", () => reviewerRoundPrompt(review()), 'args "high origin/main...HEAD"'],
    ["a análise", () => analysisPrompt(analysisInput), 'args "high origin/dev...HEAD --fix"'],
  ])("%s não passa ao /code-review opções que o CLI do Agent SDK não conhece e leria como alvo da revisão", (_who, buildPrompt, args) => {
    const text = buildPrompt();
    expect(text).toContain(args);
    expect(text).not.toContain("--include-pre-existing");
    expect(text).not.toContain("--include-nits");
  });

  it.each([
    ["rodada 1", () => reviewerRoundPrompt(review()), "high origin/main...HEAD"],
    ["rodada 2", () => reviewerDeltaPrompt({ ...review(), round: 2, reviewedSha: SHA }), `high ${SHA}..HEAD`],
  ])("o revisor da %s roda o /code-review high só lendo, sem --fix", (_round, buildPrompt, args) => {
    const text = buildPrompt();
    expect(text).toContain("/code-review high");
    expect(text).toContain(`args "${args}"`);
    expect(text).not.toContain("--fix");
    expect(text).not.toContain("Workflow(");
  });

  it.each([
    ["a análise", () => analysisPrompt(analysisInput)],
    ["o revisor", () => reviewerRoundPrompt(review())],
  ])("%s leva cada item do /code-review para um finding pelos campos, sem depender de um formato de saída", (_who, buildPrompt) => {
    const text = buildPrompt();
    expect(text).toContain("file e line nos campos file e line; o defeito (summary) no problem, em palavras de quem usa o sistema");
    expect(text).toContain('o cenário de falha no proof, kind "scenario" (ref = arquivo:linha), com o texto técnico na íntegra em proof.detail');
    expect(text).toMatch(/O fix é você quem escreve, em palavras de quem usa o sistema: o que a correção mudou, no que a skill aplicou, ou o que mudaria, no que ela pulou e no que está fora do PR/);
    expect(text).not.toMatch(/Fix:|Failure scenario|\bNit\b|Fix da skill/);
  });

  it("o achado fora do PR que o --fix corrigiu é desfeito antes do commit e vira pergunta com a recomendação", () => {
    expect(analysisPrompt(analysisInput)).toMatch(
      /Se o --fix mexeu num achado outside, desfaça só esse trecho antes de qualquer commit, com a ferramenta Edit[^\n]*question com recommendation/,
    );
  });

  it("a análise grava o analysed com a simplificação por rodar e o done com ela rodada", () => {
    const text = analysisPrompt(analysisInput);
    expect(text).toMatch(/stage: "analysed"[^\n]*\{ key: "codeReview", status: "ran" \}, \{ key: "simplify", status: "not_run"/);
    expect(text).toMatch(/stage: "done"[^\n]*simplify[^\n]*ran, ou skipped com o motivo no summary/);
  });

  it("a análise roda o /simplify sobre o diff do PR, só no código que o PR mudou, num commit próprio", () => {
    expect(analysisPrompt(analysisInput)).toMatch(/\/simplify[^\n]*Só vale o que mexe no código que o PR mudou[^\n]*commit próprio/);
  });

  it("a correção do autor guarda o commit de partida antes de corrigir e roda o /simplify só no que mudou nesta rodada", () => {
    const text = authorFixPrompt(review());
    expect(text).toMatch(/Antes de corrigir, guarde o commit de partida desta rodada: git rev-parse HEAD/);
    expect(text).toMatch(/\/simplify[^\n]*git diff <commit de partida>\.\.HEAD[^\n]*Só vale o que mexe nas linhas que você mudou nesta rodada: desfaça o resto com a ferramenta Edit[^\n]*commit próprio/);
    expect(text).not.toContain("/simplify pela ferramenta Skill sobre o diff do PR");
    expect(text.indexOf("Antes de corrigir, guarde o commit de partida")).toBeLessThan(text.indexOf("Lista fechada"));
  });

  it("a sugestão pedida se aplica exatamente como foi mostrada, sem /simplify e, se não der, volta com respostas novas", () => {
    const text = reviewerOrdersPrompt(review([{ ...suggestion, requested: { by: "cesar", at: 1 } }]));
    expect(text).toMatch(/faça exatamente a resposta de quem decidiu; sem resposta escrita, faça o que o item mostra em "como resolver"/);
    expect(text).toContain("não improvise, devolva como open com respostas novas");
    expect(text).not.toContain("/simplify");
  });

  it("a correção do autor faz exatamente a sugestão que a pessoa pediu no painel, ou responde wontfix com o motivo", () => {
    const text = authorFixPrompt(review());
    expect(text).toMatch(/- Sugestão que uma pessoa pediu no painel: faça exatamente o fix mostrado, e nada além; se não der para fazer exatamente isso, não improvise: responda wontfix com o motivo\./);
    expect(text).not.toMatch(/Sugestão ou dúvida que uma pessoa mandou corrigir[^\n]*wontfix/);
    expect(text).toContain('"wontfix" (wontfix só em sugestão e melhoria)');
  });

  it("dúvida que a pessoa mandou corrigir e que não dá para fazer exatamente volta como contested, que o servidor aceita em dúvida", () => {
    expect(authorFixPrompt(review())).toMatch(
      /- Dúvida que uma pessoa mandou corrigir no painel: faça exatamente a resposta de quem decidiu, e nada além; se não der para fazer exatamente isso, não improvise: responda contested com o motivo \(wontfix vale só para sugestão e melhoria\)\./,
    );
  });

  it("dúvida que a pessoa mandou corrigir pelo botão Corrigir, sem resposta escrita, segue o como resolver do achado", () => {
    expect(authorFixPrompt(review())).toMatch(
      /Dúvida que uma pessoa mandou corrigir no painel: [^\n]*Sem resposta escrita \(ela escolheu Corrigir\), faça exatamente o que o achado mostra em "como resolver"/,
    );
  });

  it("as sugestões pedidas na correção do autor fecham com fixed ou wontfix, nunca contested", () => {
    const requestedSuggestion: Finding = { ...suggestion, requested: { by: "cesar", at: 1 } };
    const text = authorFixPrompt(review([requestedSuggestion]));
    expect(text).toMatch(/Sugestões que uma pessoa pediu no painel[^\n]*fixed com o commit, ou wontfix com o motivo de não dar para fazer exatamente isso/);
  });

  it("o que fica fora do PR deixa de ser sugestão e vira scope outside, com a recomendação", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).not.toMatch(/suggestion[^\n]*fora do escopo do PR/);
    expect(text).toMatch(/scope, em todo achado: "pr"[^\n]*"outside"[^\n]*nunca é blocking nem improvement/);
    expect(text).toContain('scope: "pr" | "outside", recommendation?: { choice: "fix" | "leave", reason }');
  });

  it("achado que o próprio revisor acha aceitável não entra, e o que espera uma pessoa vem em três partes", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).toContain("Achado que você mesmo considera aceitável (a regra tolera, custo desprezível) não é achado: não reporte");
    expect(text).toMatch(/três partes[^\n]*problem = o que está acontecendo[^\n]*fix = o que a IA vai fazer[^\n]*recommendation = \{ choice/);
  });
});

describe("revisão de PR: o que foi aplicado, o que espera uma pessoa e como desfazer", () => {
  const analysisInput = { cardId: "card-9", prNumber: 636, prUrl: "https://github.com/acme/erp/pull/636", branch: "feat-x", base: "dev" };
  const requested: Finding = {
    id: "f1", severity: "suggestion", title: "t", status: "open", introducedInRound: 1, fix: "x", requested: { by: "cesar", at: 1 },
  };
  const unrequested: Finding = { id: "f2", severity: "suggestion", title: "u", status: "open", introducedInRound: 1, fix: "y" };

  it.each([
    ["a análise", () => analysisPrompt(analysisInput)],
    ["a correção do autor", () => authorFixPrompt(review())],
  ])("%s desfaz um trecho com a ferramenta Edit a partir do git show HEAD, nunca com git checkout -p, que sem terminal não desfaz nada", (_who, buildPrompt) => {
    const text = buildPrompt();
    expect(text).not.toContain("checkout -p");
    expect(text).toContain("com a ferramenta Edit, devolvendo o texto original de git show HEAD:<arquivo>, e confira com git diff <arquivo> que o pedaço sumiu");
  });

  it("na análise, o que a skill aplicou no PR vai como corrigido, o que ela pulou espera uma pessoa sem ser aplicado, e o de fora é desfeito", () => {
    const text = analysisPrompt(analysisInput);
    expect(text).toMatch(/Tudo o que a skill aplicou no que o PR mudou é blocking \(bug\) ou improvement \(item menor, de qualidade\) e fecha como fixed com o commit/);
    expect(text).toMatch(/O que ela pulou[^\n]*é question ou suggestion, open, sem aplicar/);
    expect(text).toContain("Nada aplicado fica open");
  });

  it("o item menor do /code-review no que o PR mudou é melhoria, não sugestão", () => {
    expect(reviewerRoundPrompt(review())).toContain("Item menor (de qualidade, não bug) no que o PR mudou é improvement");
  });

  it("a correção do autor faz as sugestões pedidas e só lista as que ninguém pediu, sem aplicá-las", () => {
    const text = authorFixPrompt(review([requested, unrequested]));
    expect(text).not.toContain("aplique as que valem no escopo");
    expect(text).toMatch(/Sugestões que ninguém pediu \(não aplique: uma pessoa escolhe no painel/);
    expect(text).toMatch(/Sugestões que uma pessoa pediu no painel \(faça exatamente o fix de cada uma/);
    expect(text).toMatch(/- Em bug e melhoria, você decide COMO resolver/);
  });

  it("a análise escreve o achado em palavras de quem usa o sistema, com o detalhe técnico da skill na prova", () => {
    const text = analysisPrompt(analysisInput);
    expect(text).toMatch(/Em title e problem, NUNCA: código de commit/);
    expect(text).toContain("com o texto técnico na íntegra em proof.detail");
  });

  it("fix tem uma definição só, e a dúvida diz a recomendada pela primeira resposta e o motivo na recommendation", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).not.toMatch(/em qual arquivo\/função/);
    expect(text).toMatch(/- fix: o que a IA vai fazer, numa frase concreta[^\n]*onde mudar \(arquivo, função\) vai em proof\.detail/);
    expect(text).toMatch(/a primeira é a que você recomenda, e recommendation\.reason diz por quê; recommendation\.choice é fix se a recomendada muda o código, leave se deixa como está/);
    expect(text).toContain("Deixar como está");
    expect(text).not.toContain("Descartar");
  });

  it("sugestão que ninguém pediu não é aplicada nem quando é bug: volta como contested dizendo que é bug", () => {
    const text = authorFixPrompt(review([unrequested]));
    expect(text).not.toContain("mesmo que tenha vindo como sugestão");
    expect(text).toMatch(/Sugestões que ninguém pediu[^\n]*se uma delas é um bug de verdade, não corrija: responda contested explicando que é bug/);
  });

  it("o motivo de a skill ter pulado um item vai em palavras de quem usa o sistema, com o técnico na prova", () => {
    expect(analysisPrompt(analysisInput)).toContain(
      "com o motivo dela em palavras de quem usa o sistema no problem; o técnico em proof.detail",
    );
  });

  it("o problema antigo fora do diff é scope outside, com recomendação, perguntado à pessoa", () => {
    const text = reviewerRoundPrompt(review());
    expect(text).not.toContain("problema antigo fora do diff)");
    expect(text).toMatch(/Achado fora do que o PR mudou[^\n]*scope "outside" com recommendation, perguntado à pessoa/);
  });
});

describe("correção e análise de PR seguem o fluxo de trabalho do repositório", () => {
  const analysisInput = { cardId: "card-9", prNumber: 636, prUrl: "https://github.com/acme/erp/pull/636", branch: "feat-x", base: "dev" };

  it.each([
    ["a correção do autor", () => authorFixPrompt(review())],
    ["a análise de PR", () => analysisPrompt(analysisInput)],
  ])("%s usa em cada etapa a skill ou o agente que o .claude/CLAUDE.md do repositório indica", (_prompt, buildPrompt) => {
    const text = buildPrompt();
    expect(text).toMatch(/Em cada etapa[^\n]*skill ou o agente que o \.claude\/CLAUDE\.md \(ou o AGENTS\.md\) do repositório indica/);
    expect(text).toMatch(/general-purpose só quando o repositório não cobre a etapa, e diga isso no chat/);
  });

  it("a reconferência da análise despacha o revisor que o repositório indica para revisão independente", () => {
    expect(analysisPrompt(analysisInput)).toMatch(/ {3}Reconferência:[^\n]*pelo agente ou pela skill de revisão independente que o repositório indica/);
  });

  it("a reconferência da análise dá ao subagente a description pela qual o painel reconhece a etapa", () => {
    expect(analysisPrompt(analysisInput)).toMatch(new RegExp(` {3}Reconferência:[^\\n]*ferramenta Agent com description: "${RECHECK_SUBAGENT_DESCRIPTION}"`));
  });
});

describe("frase de cada etapa pela ferramenta vibehub_step_summary", () => {
  const analysisInput = { cardId: "analysis-card", prNumber: 7, prUrl: "u", branch: "b", base: "main" } as Parameters<typeof analysisPrompt>[0];
  const reviewed = { ...review(), cardId: "author-card", reviewerCardId: "reviewer-card" };
  it.each([
    ["revisor, rodada 1", () => reviewerRoundPrompt(reviewed), "reviewer-card", ["codeReview"]],
    ["revisor, rodada 2", () => reviewerDeltaPrompt({ ...reviewed, round: 2 }), "reviewer-card", ["codeReview"]],
    ["autor, correção", () => authorFixPrompt(reviewed, []), "author-card", ["fixes", "simplify"]],
    ["análise", () => analysisPrompt(analysisInput), "analysis-card", ["codeReview", "fixes", "simplify", "recheck", "delivery"]],
  ])("%s pede a frase de cada etapa dele, no card certo", (_flow, build, cardId, steps) => {
    const text = build();
    expect(text).toContain("vibehub_step_summary");
    for (const step of steps) {
      expect(text).toContain(`vibehub_step_summary com card: "${cardId}", step "${step}"`);
    }
    expect(text).toMatch(/Se a ferramenta recusar, siga/);
  });

  it.each([
    ["verificação do merge vermelha", () => authorMergeGatePrompt(review())],
    ["conflito com a base", () => authorMergeConflictPrompt(review())],
  ])("o trabalho do autor fora da rodada de correção (%s) não pede a frase, porque não abre etapa", (_flow, build) => {
    expect(build()).not.toContain("vibehub_step_summary");
  });

  it("a frase da revisão do código da análise vem antes das linhas de contingência", () => {
    const text = analysisPrompt(analysisInput);
    expect(text.indexOf('step "codeReview"')).toBeLessThan(text.indexOf("fleet_unavailable"));
    expect(text.indexOf('step "codeReview"')).toBeLessThan(text.indexOf("rode-a de novo, uma vez"));
  });
});
