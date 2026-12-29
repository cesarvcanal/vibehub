import type { WorkStepKind } from "./workStep.types.js";
import { RECHECK_SUBAGENT_DESCRIPTION } from "./workStep.constant.js";
import { verifyCommandLine } from "../maestro/verify.service.js";
import { clipLine } from "../../utils/clipLine.js";
import { defuseUltraWords } from "../../utils/ultraWords.js";
import {
  actionableForAuthor, autoMergeEligible, waivedText, IMPASSE_ROUNDS, MERGE_GATE_AUTO_RETRIES, MERGE_GATE_NOT_RUN_RETRIES, pendingImprovements, pendingQuestions, type Finding,
  reviewModel, type FindingStatus, type HeadMovedCause, type HeadMovedFrom, type MergeGateRetry, type Review, type ReviewNews,
} from "./model.js";
import type { AnalysisFinding } from "./analysisModel.js";

/**
 * PR REVIEW TEXTS — what the orchestrator types into the reviewer's card and into the author's.
 *
 * What came from the other AI (titles, answers, proofs) goes in on a single line and capped: the text
 * travels through a heredoc to tmux, and a multi-page answer helps nobody decide.
 *
 * Pure functions: the review goes in, the text comes out.
 */

export const TOOL_SUBMIT = "vibehub_review_submit";
export const TOOL_RESPOND = "vibehub_review_respond";

/**
 * An explanatory text of the finding (the problem, how to solve it) with its line breaks preserved and
 * indented under the finding: it is what the person read on the panel, and numbered steps flattened onto
 * one line lost their meaning. A high cap, the same as the tool's schema. PURE.
 */
function indentedBlock(text: string | undefined, indent: string, max = 2000): string {
  const t = String(text ?? "").replace(/\r/g, "").trim();
  const capped = t.length > max ? `${t.slice(0, max - 1)}…` : t;
  return capped.split("\n").map((l) => l.trimEnd()).filter((l, i, all) => l !== "" || (all[i - 1] ?? "") !== "").join(`\n${indent}`);
}

/**
 * What the other AI or a person wrote, as it goes into the text typed into the card: on one line (or as
 * a block) and with `ultrathink`/`ultracode` defused, since there they are a quote, not a request of the
 * turn. The template (branch, sha, commands) does not go through here: defusing it would change the push's branch. PURE.
 */
const quoted = (text: string | undefined, max = 300): string => defuseUltraWords(clipLine(text, max));
const quotedBlock = (text: string | undefined, indent: string, max?: number): string =>
  defuseUltraWords(indentedBlock(text, indent, max));

const STATUS_PT: Record<FindingStatus, string> = {
  open: "aberto",
  fixed: "corrigido",
  contested: "contestado",
  accepted_risk: "risco aceito",
  dropped: "retirado",
  wontfix: "não vai aplicar",
};

function header(r: Review): string {
  return (
    `[vibehub · revisão de PR] Revisão ${r.id} · PR #${r.prNumber} (${r.prUrl}) · ` +
    `branch ${r.prBranch} -> ${r.base} · rodada ${r.round}.`
  );
}

/** The rules that apply to both sides, said the same way in the four texts. */
function rules(): string {
  return [
    "Regras desta revisão:",
    "- Não mergeie o PR por conta própria. Se uma pessoa com papel na revisão (responsável, revisor, autor ou coautor) " +
      "mandar mergear NESTE card, mergeie: chame vibehub_deliver com card e from = o $VIBEHUB_CARD_ID deste terminal e " +
      "authorized: true. O vibehub só mergeia a revisão pronta, preso ao commit aprovado, e diz o motivo se recusar. " +
      "Nunca por `gh pr merge` nem pela API do GitHub.",
    "- Só bloqueia com prova: teste que falha, regra escrita do repo citada (arquivo e trecho), ou cenário concreto com " +
      "arquivo:linha. Bug no código deste PR (comportamento errado, falha, quebra, brecha de segurança, perda de dado, " +
      "regressão) TEM essa prova: é bloqueante e se resolve neste PR, nunca sugestão. Sugestão é só o que não é bug no " +
      "escopo nem viola regra escrita do repo (estilo, nome ou refatoração que nenhuma regra escrita decide, melhoria opcional): " +
      "aparece, não bloqueia, não abre rodada; " +
      "a melhoria que preserva o comportamento no código do PR é improvement, que a IA aplica sozinha. Achado fora do que " +
      "o PR mudou (problema antigo, outro lugar) é scope \"outside\" com recommendation, perguntado à pessoa.",
    // Measured in the transcripts of the erp-aux reviews (PRs #599, #605, #624, #627): most of the round
    // went into 5-to-10-minute commands (the whole suite, `npm ci`, `tsc --force`), one after the other.
    "- Teste por recorte: rode só os testes do que o PR tocou (o arquivo ou a pasta). A suíte inteira não roda aqui: " +
      "antes do merge o vibehub espera o CI do GitHub (ou, sem CI, roda o verify:changed do repositório no que o PR mudou). Comando que passaria de uns 2 minutos troca por um recorte menor.",
  ].join("\n");
}

const where = (f: Finding): string => (f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : "");

function proofText(f: Finding): string {
  if (!f.proof) return "sem prova";
  const detail = f.proof.detail ? ` — ${quoted(f.proof.detail, 200)}` : "";
  return `${f.proof.kind} ${clipLine(f.proof.ref, 160)}${detail}`;
}

/** A finding in one header line and one details line: what it is, where, the proof and what each side said. */
function findingLine(f: Finding): string {
  const loc = where(f);
  const tags = [
    f.severity, STATUS_PT[f.status], f.humanDecision ? `decisão humana: ${f.humanDecision}` : "",
    f.requested ? `pedida por ${clipLine(f.requested.by, 60)}` : "",
  ].filter(Boolean);
  const head = `- ${f.id} [${tags.join(", ")}] ${quoted(f.title, 200)}${loc ? ` (${loc})` : ""}`;
  const parts = [`prova: ${proofText(f)}`];
  if (f.authorReply !== undefined) parts.push(`autor: "${quoted(f.authorReply)}"${f.commit ? ` (commit ${clipLine(f.commit, 60)})` : ""}`);
  if (f.reviewerReply !== undefined) parts.push(`revisor: "${quoted(f.reviewerReply)}"`);
  const blocks = [
    f.problem ? `\n    problema: ${quotedBlock(f.problem, "      ")}` : "",
    f.fix ? `\n    como resolver: ${quotedBlock(f.fix, "      ")}` : "",
    f.humanAnswer ? `\n    resposta de quem decidiu (faça o que ela diz): ${quotedBlock(f.humanAnswer, "      ")}` : "",
  ].join("");
  return `${head}\n    ${parts.join("; ")}${blocks}`;
}

const lines = (list: Finding[], empty: string): string => (list.length ? list.map(findingLine).join("\n") : `  (${empty})`);

/**
 * What the reviewer judges in a delta round: what blocks and was not withdrawn or accepted as a risk
 * (by a human or not). An item a human ordered blocked is in: the reviewer checks its "fixed".
 */
function underReview(f: Finding): boolean {
  const blocks = f.severity === "blocking" || (f.severity === "question" && f.humanDecision === "block");
  const humanClosed = f.humanDecision === "accept_risk" || f.humanDecision === "drop";
  return blocks && f.status !== "accepted_risk" && f.status !== "dropped" && !humanClosed;
}

/**
 * WHO ACTS on each finding, in the same words for the reviewer (who classifies) and for the author (who
 * acts): if each side read a different version, the reviewer would send as a question what the author
 * would fix, and vice versa. The cut is the corrective autonomy of AGENTS.md §12: clear expected behaviour,
 * the AI resolves it; resolving it requires deciding what the system does, a person decides. The examples
 * illustrate the criterion, they are not a closed list (César's request, 2026-11-12).
 */
const FINDING_CLASSES = [
  "Quem age em cada achado. A pergunta que separa: o comportamento " +
    "esperado está claro? Se está, a IA resolve sozinha, e decide COMO resolver. Se resolver exige decidir O QUE o sistema " +
    "deve fazer, uma pessoa decide. Autonomia técnica não é autonomia de produto.",
  "- blocking — a IA corrige sem perguntar: bug, erro de lógica, inconsistência, validação ausente, comportamento " +
    "que contraria o que o PR quis fazer, contradição com uma solução evidente. Precisa de prova (regras acima). Linha do " +
    "PR que viola uma regra escrita do repo (AGENTS.md, CLAUDE.md ou equivalente) é blocking com proof.kind = rule, mesmo " +
    "quando é de estilo, nome, comentário, duplicação ou volta desnecessária.",
  "- improvement — a IA aplica sozinha, na mesma rodada: melhoria técnica válida no código que o PR já mexe, que " +
    "preserva a regra de negócio, a intenção e o comportamento esperado (simplificar, tirar duplicação, deixar mais claro " +
    "ou mais seguro o que o PR escreveu) que nenhuma regra escrita exige: se uma regra escrita exige a melhoria, é blocking. " +
    "file obrigatório, num arquivo que o PR altera. Não amplia escopo: se aplicar " +
    "exigiria mexer fora do PR, mudar comportamento ou contrato, não é improvement.",
  "- question — espera a decisão de uma pessoa, e só quando resolver exige decidir intenção ou produto: intenção ambígua; " +
    "mudar regra de negócio ou o comportamento esperado; mudar arquitetura ou estrutura de forma relevante; fugir de uma " +
    "convenção do repo que nenhuma regra escrita decide; caminhos razoáveis com impactos diferentes e nenhum tecnicamente evidente; ou o PR altera algo " +
    "que já funcionava sem deixar claro que era a intenção, ou pode colidir com uma funcionalidade existente. Em problem, " +
    "o conflito; em fix, o que a IA vai fazer se a pessoa mandar corrigir; as alternativas vão em answerOptions. Dúvida não é saída fácil: erro comprovado com uma solução " +
    "coerente com o que foi pedido é blocking.",
  "- suggestion — opcional, uma pessoa escolhe no painel: o que não é preciso para corrigir nada e não justifica mudança " +
    "automática (estilo, nome ou refatoração que nenhuma regra escrita decide).",
  "- scope, em todo achado: \"pr\" quando o defeito está no que o PR acrescentou ou alterou; \"outside\" quando está em " +
    "código antigo ou em outro lugar. Achado outside nunca é blocking nem improvement, porque a IA não mexe sozinha fora do " +
    "que o PR mudou: ele aparece como question ou suggestion, para uma pessoa decidir, com recommendation leave por padrão.",
  "- Achado que você mesmo considera aceitável (a regra tolera, custo desprezível) não é achado: não reporte. Por isso " +
    "nenhum achado do PR leva recommendation leave.",
  "- Todo achado que espera uma pessoa (question, suggestion e todo outside) se lê em três partes, sem abrir o código: " +
    "problem = o que está acontecendo, como quem usa o sistema vê; fix = o que a IA vai fazer se a pessoa mandar corrigir, " +
    "numa frase concreta; recommendation = { choice: \"fix\" | \"leave\", reason: o motivo numa frase, sem código de commit " +
    "nem número de achado }. O motivo concorda com a escolha: motivo que diz que pode ficar é leave.",
  "Os exemplos ilustram o critério; não são uma lista fechada.",
].join("\n");

const FINDING_FIELDS =
  "findings: [{ severity: \"blocking\" | \"improvement\" | \"suggestion\" | \"question\" | \"refuted\", title, problem, " +
  "scope: \"pr\" | \"outside\", recommendation?: { choice: \"fix\" | \"leave\", reason }, file?, line?, " +
  "proof?: { kind: \"failing_test\" | \"rule\" | \"scenario\", ref, detail? }, fix, answerOptions?, " +
  "commit? | prDescriptionChange? }]  (todo blocking e improvement do PR leva o commit da correção, ou prDescriptionChange quando " +
  "ela foi só na descrição do PR: o servidor recusa o que você só apontou)";

export const FINDING_TEXT_RULES = [
  "Escreva cada achado para uma pessoa que vai decidir pelo painel, sem abrir o código e sem saber programar:",
  "- title: uma linha com o defeito como quem usa o sistema o vê (\"A descrição do PR não diz qual mudança " +
    "corrigiu o teste da entrada de mercadoria\"), não como o código o chama.",
  "- problem: o problema em português do dia a dia, 2 a 4 frases curtas: o que está errado, em que situação aparece " +
    "e o que acontece se ficar assim (quem é afetado, o que quebra ou piora).",
  "- Em title e problem, NUNCA: código de commit (e6cfac8da), número de achado (f52), nome de função, de arquivo " +
    "ou de variável, termo de teste ou de git (commit, describe, mock, stub, thread, hunk, HEAD, rebase). Diga o que a coisa " +
    "faz: \"o teste da tela de entrada de mercadoria\", não \"a describe do seletor\"; \"a resposta no comentário do " +
    "PR\", não \"a thread\"; \"uma mudança\", não \"um commit\". O servidor recusa title e problem com código de commit ou número de achado.",
  "- O que é técnico (commit, arquivo:linha, nome de função, comando) vai em file, line e proof (o detalhe em proof.detail), " +
    "onde a IA lê.",
];

function classification(): string {
  return [
    "Classifique cada achado:",
    FINDING_CLASSES,
    "",
    "Em detalhe:",
    "- blocking: SÓ com prova. proof.kind = failing_test (ref = o teste que falha, ex. src/x.test.ts:12), rule (ref = a regra " +
      "escrita do repo, ex. CLAUDE.md, com o trecho em detail) ou scenario (ref = arquivo:linha, detail = o cenário concreto " +
      "que quebra, inclusive funcionalidade que já existia). Bloqueante sem prova vira sugestão no servidor.",
    "- suggestion: SÓ o que não é bug no escopo do PR nem viola regra escrita do repo: estilo, nome, legibilidade ou " +
      "refatoração que nenhuma regra escrita decide, ou melhoria opcional; o que está fora do que o PR mudou leva scope " +
      "outside, como acima. Bug ou incongruência " +
      "no que o PR fez não é sugestão: é blocking com proof.kind = scenario (ref = arquivo:linha, detail = o caso que dá " +
      "errado). Na dúvida entre os dois, e o defeito é real e alcançável, é blocking.",
    "- improvement: você aplica agora, junto dos bugs. Nunca segura o merge.",
    "- question: uma pessoa responde no painel e a resposta volta para você aplicar. Resolva todo o resto sem esperar por ela.",
    "- refuted: achado que você conferiu no código e derrubou (fica só no histórico).",
    "- scope em todo achado, e recommendation em question, suggestion e todo outside, como acima: o servidor recusa o achado sem eles.",
    "",
    ...FINDING_TEXT_RULES,
    "- fix: o que a IA vai fazer, numa frase concreta que a pessoa entende e com o resultado esperado; onde mudar " +
      "(arquivo, função) vai em proof.detail. Obrigatório em todo blocking, improvement e suggestion.",
    "- answerOptions: obrigatório em question: 2 ou 3 respostas concretas para a pessoa escolher no painel, cada uma " +
      "uma frase própria deste caso, com o que você fará se ela for a escolhida (nada de resposta genérica, como manter ou aceitar o risco); a primeira é a que você recomenda, e recommendation.reason " +
      "diz por quê; recommendation.choice é fix se a recomendada muda o código, leave se deixa como está. Deixar como está " +
      "e um comentário livre o painel já oferece: não os repita como opção.",
  ].join("\n");
}

function submitCall(r: Review, extra: string): string {
  return [
    `No fim, chame a ferramenta MCP ${TOOL_SUBMIT} com:`,
    `  card: "${r.reviewerCardId}"   (o $VIBEHUB_CARD_ID deste terminal)`,
    `  review: "${r.id}"`,
    `  round: ${r.round}`,
    "  headSha: o sha completo de `git rev-parse HEAD` (40 caracteres)",
    "  summary: uma ou duas frases com o resultado da rodada",
    `  ${extra}`,
    "Não termine o turno sem chamar essa ferramenta: é ela que leva a rodada adiante.",
  ].join("\n");
}

/**
 * What to do when `gh pr review` fails. GitHub refuses a review (and an Approve) of one's own PR, and the
 * reviewer's account may lack permission: an AI that stopped at the error would end the turn without the
 * tool, and the review would go to the impasse "IA não respondeu" every round. The record on vibehub is
 * what moves the loop forward; GitHub is the shop window.
 */
function ghReviewFallback(tool: string): string {
  return (
    "   Se o `gh pr review` falhar (ex.: o GitHub recusa review do próprio PR, ou a conta não tem permissão), não pare: " +
    `chame ${tool} mesmo assim, com o erro no summary.`
  );
}

const REVIEWER_IDENTITY =
  "Você é o REVISOR deste PR, e é você quem corrige o que achar: commits e push na branch do PR saem na sua conta. O card do " +
  "autor não recebe lista de correção. vibehub_deliver aqui só serve para o merge por ordem (regras abaixo).";

const wholePrRange = (base: string): string => `origin/${base}...HEAD`;
const codeReviewRange = (base: string, sinceSha: string | undefined): string => (sinceSha ? `${sinceSha}..HEAD` : wholePrRange(base));

const CODE_REVIEW_OUTPUT =
  "   A skill devolve os itens que achou (o formato pode variar, por exemplo uma lista em JSON com file, line, summary e " +
  "failure_scenario) e diz o que corrigiu e o que pulou, e por quê. Cada item vira um finding: file e line nos campos " +
  "file e line; o defeito (summary) no problem, em palavras de quem usa o sistema; o cenário de falha no proof, kind " +
  "\"scenario\" (ref = arquivo:linha), com o texto técnico na íntegra em proof.detail. O fix é você quem escreve, em " +
  "palavras de quem usa o sistema: o que a correção mudou, no que a skill aplicou, ou o que mudaria, no que ela pulou e " +
  "no que está fora do PR. Item menor (de qualidade, não bug) no que o PR mudou é improvement. Confira cada item no " +
  "código antes de levar: o que não se confirma não entra.";

const UNDO_SNIPPET =
  "com a ferramenta Edit, devolvendo o texto original de git show HEAD:<arquivo>, e confira com git diff <arquivo> que o pedaço sumiu";

function stepSummaryLine(cardId: string, step: WorkStepKind, when: string, example: string): string {
  return `   ${when}, chame vibehub_step_summary com card: "${cardId}", step "${step}" e summary: o que a etapa fez, ` +
    `numa frase de quem usa o sistema (ex.: "${example}"). Se a ferramenta recusar, siga.`;
}

const ROUND_START_STEP = "Antes de corrigir, guarde o commit de partida desta rodada: git rev-parse HEAD.";

const ROUND_SIMPLIFY_STEP =
  "1. Rode a skill /simplify pela ferramenta Skill sobre o que você mudou nesta rodada (git diff <commit de partida>..HEAD). " +
  `Só vale o que mexe nas linhas que você mudou nesta rodada: desfaça o resto ${UNDO_SNIPPET}. O que ficar vai num commit próprio.`;

function codeReviewScopeNote(review: Review, sinceSha: string | undefined, requestedOnPanel: boolean): string[] {
  if (sinceSha) {
    return [
      `   O range ${sinceSha}..HEAD faz a skill ler só o que mudou desde a rodada anterior. Antes, rode git rev-list --merges ${sinceSha}..HEAD: ` +
        `se sair algum commit (o autor fez merge da base), troque o range por ${wholePrRange(review.base)}, porque esse diff traria o código da base, e a skill lê o PR inteiro.`,
    ];
  }
  if (requestedOnPanel) {
    return ["   Esta rodada foi pedida no painel (Rodar os agentes de novo): a skill lê o PR inteiro, não só o que mudou."];
  }
  return [];
}

function codeReviewStep(review: Review, stepNumber: number): string[] {
  const requestedOnPanel = review.fullFleetRound === review.round;
  const readsWholePr = review.round === 1 || requestedOnPanel;
  const sinceSha = readsWholePr ? undefined : review.reviewedSha;
  return [
    `${stepNumber}. Rode a skill /code-review high pela ferramenta Skill: skill "code-review", args "high ${codeReviewRange(review.base, sinceSha)}". ` +
      "Uma vez só. A skill só aponta, quem corrige é você: espere o resultado dela antes de seguir.",
    ...codeReviewScopeNote(review, sinceSha, requestedOnPanel),
    CODE_REVIEW_OUTPUT,
    "   Se a skill parar sem resultado (o processo do Claude Code caiu, como num reinício do painel), rode-a de novo, uma vez.",
    "   Se a ferramenta Skill não tiver o code-review, ou a skill falhar de novo, revise o diff você mesmo e diga no " +
      "summary que o /code-review falhou e por quê.",
    stepSummaryLine(review.reviewerCardId, "codeReview", "Ao fim desta etapa", "3 achados: 2 bloqueiam, 1 sugestão"),
  ];
}

export interface ReviewerPromptOptions {
  coauthorTrailer?: string;
}

function checkoutStep(review: Review): string[] {
  return [
    "1. Ponha o worktree na cabeça do PR:",
    `   git fetch origin && git reset --hard origin/${review.prBranch}`,
    "   e guarde o sha: git rev-parse HEAD",
    "   Leia o AGENTS.md (e o CLAUDE.md, se houver) da raiz: é contra eles que o código é julgado e corrigido.",
  ];
}

function fixStep(review: Review, stepNumber: number, opts: ReviewerPromptOptions): string[] {
  return [
    `${stepNumber}. Corrija você mesmo, sem perguntar, todo blocking e todo improvement no que o PR mudou, um commit por assunto. ` +
      "Em bug, escreva o teste que reproduz a falha e veja falhar antes de corrigir.",
    `   ${REPO_WORKFLOW_STEPS}`,
    "   Bug com solução clara nunca vira pergunta. Pergunte (question, com answerOptions) só quando você não tem certeza da " +
      "correção porque ela: exige decidir o que o sistema deve fazer; pode quebrar ou mudar algo que já funciona; contradiz uma " +
      "regra ou uma decisão do PR; mexe fora do que o PR mudou; ou aumenta muito o tamanho do PR. Nesses casos, não aplique nada desse item.",
    ...(opts.coauthorTrailer
      ? [`   Em cada commit, termine a mensagem com esta linha (o crédito do coautor no Git): ${opts.coauthorTrailer}`]
      : []),
    "   Achado que se corrige só na descrição do PR: gh pr view --json body, mude só o trecho errado e grave com gh pr edit " +
      "--body-file (arquivo fora do repositório); no lugar do commit, ele leva prDescriptionChange.",
    "   No fim, releia uma vez o diff da sua correção e resolva o que ela tiver quebrado. Não rode as skills de novo.",
    stepSummaryLine(review.reviewerCardId, "fixes", "Ao fim das correções", "Corrigi 2 bugs e deixei 1 pergunta"),
  ];
}

function pushStep(review: Review, stepNumber: number): string[] {
  return [
    `${stepNumber}. Rode uma vez os testes do que você mexeu e o typecheck do pacote, corrija o que falhar e envie: git push origin HEAD:${review.prBranch}`,
    `   Push recusado porque o PR andou: git fetch origin && git rebase origin/${review.prBranch}, rode de novo os testes do conflito e envie. ` +
      'Recusado por falta de permissão: não use outra credencial; chame vibehub_report com state "blocked" e o erro no summary, e pare.',
  ];
}

function publishStep(review: Review, stepNumber: number): string[] {
  return [
    `${stepNumber}. Publique no GitHub, na sua conta, a lista (severidade, arquivo:linha, problema, prova, como resolver) com o commit que ` +
      `corrigiu cada item e as perguntas em aberto: gh pr review ${review.prNumber} --comment --body "<lista>"`,
    ghReviewFallback(TOOL_SUBMIT),
  ];
}

export function reviewerRoundPrompt(review: Review, opts: ReviewerPromptOptions = {}): string {
  return [
    header(review),
    REVIEWER_IDENTITY,
    rules(),
    "",
    ...checkoutStep(review),
    `2. Rode a skill /simplify pela ferramenta Skill sobre o diff do PR (git diff ${wholePrRange(review.base)}). Só vale o que mexe no ` +
      `código que o PR mudou, sem mudar comportamento: desfaça o resto ${UNDO_SNIPPET}. O que ficar vai num commit próprio, antes do passo 3.`,
    stepSummaryLine(review.reviewerCardId, "simplify", "Ao fim do passo 2", "Simplifiquei 2 trechos, sem mudar o comportamento"),
    ...codeReviewStep(review, 3),
    `4. ${classification()} A skill não classifica: a severidade e o scope de cada item são seus, por esse critério.`,
    ...fixStep(review, 5, opts),
    ...pushStep(review, 6),
    ...publishStep(review, 7),
    `8. ${submitCall(review, FINDING_FIELDS)}`,
  ].join("\n");
}

export function ordersWithoutVerdictText(unanswered: Finding[]): string {
  return [
    `ordem_sem_resposta: ${unanswered.map((finding) => finding.id).join(", ")}. Uma pessoa mandou corrigir no painel. Faça o que ela ` +
      "respondeu, envie e mande em verdicts fixed com o commit; se não der para fazer exatamente isso, mande open com reviewerReply e answerOptions novas:",
    lines(unanswered, ""),
  ].join("\n");
}

const ORDER_VERDICTS =
  "verdicts: [{ id, status: \"fixed\" (com commit) | \"open\" (não dá para fazer exatamente isso: reviewerReply diz por quê, em palavras " +
  "de quem usa o sistema, e answerOptions traz 2 ou 3 respostas novas), commit?, reviewerReply?, answerOptions? }]";

export function reviewerOrdersPrompt(review: Review, opts: ReviewerPromptOptions = {}): string {
  return [
    header(review),
    REVIEWER_IDENTITY,
    "Uma pessoa respondeu no painel. Aplique o que ela mandou, e nada além.",
    rules(),
    "",
    ...checkoutStep(review),
    "2. Para cada item, faça exatamente a resposta de quem decidiu; sem resposta escrita, faça o que o item mostra em \"como resolver\". " +
      "Em bug, com o teste que falha sem a correção. Não dá para fazer exatamente isso: não improvise, devolva como open com respostas novas.",
    lines(review.findings.filter(reviewModel.isOrderedByPerson), "nenhum item"),
    ...(opts.coauthorTrailer
      ? [`   Em cada commit, termine a mensagem com esta linha (o crédito do coautor no Git): ${opts.coauthorTrailer}`]
      : []),
    ...pushStep(review, 3),
    ...publishStep(review, 4),
    `5. ${submitCall(review, `${ORDER_VERDICTS}, um para cada item acima, e findings: []`)}`,
  ].join("\n");
}

/** The findings the author answered after the reviewer's last message: what the reviewer has not checked yet. */
function answeredSinceReviewer(r: Review): Set<string> {
  const lastReviewer = r.log.map((e) => e.who).lastIndexOf("reviewer");
  const ids = new Set<string>();
  for (const e of r.log.slice(lastReviewer + 1)) {
    if (e.who === "author") for (const it of e.items ?? []) ids.add(it.id);
  }
  return ids;
}

/** Round 2+: only the diff since the previous round, against the closed list. */
export function reviewerDeltaPrompt(r: Review, opts: ReviewerPromptOptions = {}): string {
  const judged = r.findings.filter(underReview);
  const humanBlocked = judged.filter((f) => f.humanDecision === "block" || f.humanDecision === "keep");
  const waiting = pendingQuestions(r.findings);
  // The open suggestions, and the ones the author answered after the reviewer's last message (not yet checked by them).
  const answered = answeredSinceReviewer(r);
  // A question the author answered (resolved or explained) and no human decided: the reviewer checks.
  const answeredDoubts = r.findings.filter((f) => f.severity === "question" && !f.humanDecision && answered.has(f.id));
  const stillWaiting = waiting.filter((f) => !answered.has(f.id));
  const suggestions = r.findings.filter((f) => f.severity === "suggestion" && (f.status === "open" || answered.has(f.id)));
  const improvements = r.findings.filter((f) => f.severity === "improvement" && answered.has(f.id));
  const since = r.reviewedSha
    ? `git diff ${r.reviewedSha}..HEAD`
    : "o PR inteiro (não há sha da rodada anterior)";
  const requestedOnPanel = r.fullFleetRound === r.round;
  return [
    header(r),
    REVIEWER_IDENTITY,
    requestedOnPanel
      ? "Uma pessoa pediu no painel para rodar os agentes de novo: revise o PR inteiro outra vez."
      : "O PR mudou, ou o autor respondeu, depois da sua última entrega: confira só o que entrou.",
    rules(),
    "",
    ...checkoutStep(r),
    ...codeReviewStep(r, 2),
    ...(requestedOnPanel
      ? ["   Nesta rodada, use o resultado do /code-review para conferir cada item da lista abaixo e para achar o que ainda não foi achado, em qualquer ponto do PR."]
      : [`   Nesta rodada, olhe o que mudou desde a rodada anterior: ${since}. Se nada mudou no código, pule a skill e só confira a lista.`]),
    `3. Lista da revisão (confira cada item no código e dê um veredito):`,
    lines(judged, "nenhum item em aberto"),
    ...(humanBlocked.length
      ? [
        `   ${humanBlocked.map((f) => f.id).join(", ")}: um humano mandou bloquear. Só fixed ou open; dropped é ignorado ` +
          "pelo servidor (a IA não retira o que um humano bloqueou).",
      ]
      : []),
    ...(answeredDoubts.length
      ? [
        "   Dúvidas que o autor respondeu: fixed se ele resolveu de verdade, dropped se você aceita a explicação, open se " +
          "continua dúvida (aí ela volta a esperar o revisor humano).",
        lines(answeredDoubts, ""),
      ]
      : []),
    ...(stillWaiting.length
      ? ["   Esperando o revisor humano (não dê veredito):", lines(stillWaiting, "")]
      : []),
    ...(suggestions.length
      ? [
        "   Sugestões (não bloqueiam): dê fixed só às que o diff aplicou de verdade; open se o autor disse que aplicou e não " +
          "aplicou; dropped se aceitar o motivo de um contestado/não vai aplicar; as demais, deixe fora dos vereditos.",
        lines(suggestions, ""),
      ]
      : []),
    ...(improvements.length
      ? [
        "   Melhorias que o autor respondeu: fixed se aplicou de verdade, sem sair do escopo; open se disse que aplicou e " +
          "não aplicou; dropped se aceita o motivo do wontfix. Se a melhoria saiu do escopo do PR ou mudou comportamento: " +
          "achado novo blocking, que você corrige.",
        lines(improvements, ""),
      ]
      : []),
    "   Vereditos possíveis, e só estes: fixed (corrigido de verdade, conferido no diff: se ainda falha, corrija você e mande o " +
      "commit), dropped (você aceita a contestação do autor), open (só o que precisa de uma pessoa: reviewerReply diz por quê e, " +
      "fora das sugestões, answerOptions traz 2 ou 3 respostas concretas).",
    `4. ${classification()} Achado novo entra em findings; não repita item que já está na lista.`,
    ...fixStep(r, 5, opts),
    ...pushStep(r, 6),
    ...publishStep(r, 7),
    `8. ${submitCall(
      r,
      `verdicts: [{ id, status: "fixed" | "open" | "dropped", commit?, reviewerReply?, answerOptions? }], ${FINDING_FIELDS}`,
    )}`,
  ].join("\n");
}

const REPO_WORKFLOW_STEPS =
  "Em cada etapa (diagnóstico, correção em TDD, verificação, subagente), use a skill ou o agente que o .claude/CLAUDE.md " +
  "(ou o AGENTS.md) do repositório indica para ela: este texto diz o que fazer, o repositório diz como; general-purpose " +
  "só quando o repositório não cobre a etapa, e diga isso no chat.";

/**
 * Corrective autonomy (AGENTS.md §12): what breaks what the PR meant to do gets fixed without asking;
 * what widens the scope is not done; a doubt about intent belongs to the person, not the AI.
 */
const CORRECTIVE_AUTONOMY = [
  "- Bug ou incongruência no que o PR fez: corrija sem perguntar, com commit e com um teste que falha sem a correção (o " +
    "vermelho visto antes do verde).",
  "- Melhoria autônoma (improvement): aplique sem esperar ninguém, só o que o item descreve e só nos arquivos que o PR já " +
    "altera, sem mudar regra, contrato ou comportamento. Se aplicar exigir sair disso, não aplique: wontfix com o motivo.",
  "- Fora do escopo, feature nova ou mudança de uma decisão intencional: não faça; responda explicando.",
  "- Em bug e melhoria, você decide COMO resolver, não O QUE o sistema deve fazer. Correção que exige decidir a intenção do PR, muda regra de " +
    "negócio ou comportamento esperado, ou altera algo que já funcionava e pode colidir com outra funcionalidade sem estar " +
    "claro que era a intenção: não aplique; responda com a dúvida sobre a intenção e as consequências de cada caminho, para " +
    "a pessoa decidir no painel.",
];

/**
 * The closed list for the author: fix what is a bug within the scope, dispute only with proof. With a
 * co-author on the review, `coauthorTrailer` is the `Co-authored-by: Nome <email>` line that gives them the credit in Git.
 */
export function authorFixPrompt(
  r: Review, opts: { coauthorTrailer?: string; news?: { summary: ReviewNews; situation: string } } = {},
): string {
  const todo = r.findings.filter(actionableForAuthor);
  const waiting = pendingQuestions(r.findings);
  const openSuggestions = r.findings.filter((f) => f.severity === "suggestion" && f.status === "open");
  const requestedSuggestions = openSuggestions.filter((f) => f.requested);
  const unrequestedSuggestions = openSuggestions.filter((f) => !f.requested);
  const improvements = pendingImprovements(r.findings);
  return [
    header(r),
    ...(opts.news ? [...reviewNewsLines(r, opts.news.summary, opts.news.situation), ""] : []),
    "O revisor encontrou problemas no seu PR. Siga a skill superpowers:receiving-code-review: confira cada item com rigor " +
      "técnico antes de agir, sem concordar por educação.",
    REPO_WORKFLOW_STEPS,
    rules(),
    "",
    FINDING_CLASSES,
    "",
    ROUND_START_STEP,
    "Para cada item da lista fechada:",
    "- Bug dentro do escopo do PR (inclusive criado pela sua correção): corrija com commit e com teste que prove a correção.",
    "- Discorda: conteste só com prova (teste, regra escrita do repo, cenário com arquivo:linha). Contestação sem prova volta aberta.",
    "- Sugestão que uma pessoa pediu no painel: faça exatamente o fix mostrado, e nada além; se não der para fazer " +
      "exatamente isso, não improvise: responda wontfix com o motivo.",
    "- Dúvida que uma pessoa mandou corrigir no painel: faça exatamente a resposta de quem decidiu, e nada além; se não " +
      "der para fazer exatamente isso, não improvise: responda contested com o motivo (wontfix vale só para sugestão e melhoria). " +
      "Sem resposta escrita (ela escolheu Corrigir), faça exatamente o que o achado mostra em \"como resolver\".",
    ...CORRECTIVE_AUTONOMY,
    "",
    "Lista fechada (responda cada um):",
    lines(todo, "nenhum item"),
    ...(improvements.length
      ? [
        "Melhorias autônomas (aplique agora, sem esperar ninguém; responda TODAS: fixed com o commit, ou wontfix com o motivo):",
        lines(improvements, ""),
      ]
      : []),
    ...(waiting.length
      ? [
        "Dúvidas (o revisor humano pode decidir no painel; se você resolver, responda fixed com o commit, ou contested com a " +
          "explicação e a prova — o revisor confere):",
        lines(waiting, ""),
      ]
      : []),
    ...(requestedSuggestions.length
      ? [
        "Sugestões que uma pessoa pediu no painel (faça exatamente o fix de cada uma, e nada além; responda cada uma: " +
          "fixed com o commit, ou wontfix com o motivo de não dar para fazer exatamente isso):",
        lines(requestedSuggestions, ""),
      ]
      : []),
    ...(unrequestedSuggestions.length
      ? [
        "Sugestões que ninguém pediu (não aplique: uma pessoa escolhe no painel; elas não precisam de resposta, mas se uma " +
          "delas é um bug de verdade, não corrija: responda contested explicando que é bug):",
        lines(unrequestedSuggestions, ""),
      ]
      : []),
    "",
    "Depois de corrigir:",
    ...(opts.coauthorTrailer
      ? [`Em cada commit desta correção, termine a mensagem com esta linha (o crédito do co-autor no Git): ${opts.coauthorTrailer}`]
      : []),
    stepSummaryLine(r.cardId, "fixes", "Ao terminar de corrigir os achados, antes do passo 1", "Corrigi 2 bloqueios e contestei 1 achado"),
    ROUND_SIMPLIFY_STEP,
    stepSummaryLine(r.cardId, "simplify", "Ao fim do passo 1", "Simplifiquei 2 trechos, sem mudar o comportamento"),
    "2. Rode os testes do que você mexeu.",
    `3. Faça push na branch do PR: git push origin HEAD:${r.prBranch}`,
    "   O push desta correção é o git push acima, não o vibehub_deliver: o PR já existe. Se o push for recusado, " +
      `responda com o erro no reply e chame ${TOOL_RESPOND} mesmo assim.`,
    `4. Responda cada achado no PR: gh pr comment ${r.prNumber} --body "<id>: corrigido em <commit> / contestado porque <prova>"`,
    "5. Guarde o sha: git rev-parse HEAD",
    `6. No fim, chame a ferramenta MCP ${TOOL_RESPOND} com:`,
    `   card: "${r.cardId}"   (o $VIBEHUB_CARD_ID deste terminal)`,
    `   review: "${r.id}"`,
    `   round: ${r.round}`,
    "   headSha: o sha do passo 5 (40 caracteres)",
    "   items: [{ id, status: \"fixed\" | \"contested\" | \"wontfix\" (wontfix só em sugestão e melhoria), commit?, reply }]",
    "   Não termine o turno sem chamar essa ferramenta: é ela que devolve a vez ao revisor.",
  ].join("\n");
}

/** The notice, on the author's card (the reviewer's stays hidden from the board), of a question waiting for whoever decides. */
export function authorQuestionNoticeText(r: Review, decider: string): string {
  const n = pendingQuestions(r.findings).length;
  return `PR #${r.prNumber}: ${n} ${n === 1 ? "dúvida" : "dúvidas"} esperando a decisão de ${decider} no painel da revisão`;
}

function reviewNewsLines(r: Review, news: ReviewNews, situation: string): string[] {
  const idList = (ids: string[]) => (ids.length ? ids.join(", ") : "nenhum");
  const commit = news.reviewedSha ? `commit ${news.reviewedSha.slice(0, 7)}` : "commit revisado não registrado";
  const githubReview = news.githubReviewId !== undefined
    ? `revisão ${news.githubReviewId} no GitHub (${r.prUrl}#pullrequestreview-${news.githubReviewId})`
    : "número da revisão no GitHub não lido";
  const decisions = news.humanDecisions.map((decision) =>
    `${decision.id}: ${STATUS_PT[decision.status]}${decision.by ? ` (${decision.by})` : ""}`);
  return [
    `A revisão deste PR tem novidade que você ainda não respondeu. Última rodada do revisor: ${githubReview}, ${commit}.`,
    `Em aberto agora: ${news.open.blocking} bloqueia, ${news.open.question} decisão, ${news.open.improvement} melhoria, ` +
      `${news.open.suggestion} sugestão.`,
    `Achados novos: ${idList(news.newFindingIds)}.`,
    `Seguem com o humano (decide no painel): ${idList(news.withHuman)}.`,
    ...(decisions.length ? [`Decisões humanas no painel: ${decisions.join("; ")}.`] : []),
    `Situação: ${situation}.`,
    "Não trate o PR como pronto para o merge enquanto houver bloqueante em aberto. Leia os achados na revisão do GitHub " +
      "ou no painel antes de seguir, e avise quem pediu o trabalho do que mudou.",
  ];
}

export function authorReviewNewsText(r: Review, news: ReviewNews, situation: string): string {
  return [header(r), ...reviewNewsLines(r, news, situation)].join("\n");
}

/** Ready: the reviewer approves on GitHub. Approving is not merging. */
export function reviewerApprovePrompt(r: Review): string {
  const risks = r.findings.filter((f) => f.status === "accepted_risk");
  return [
    header(r),
    autoMergeEligible(r)
      ? `A revisão terminou ${waivedText(r) ? `sem bloqueante (${waivedText(r)})` : "sem nada em aberto"}: depois do seu Approve, o PAINEL mergeia sozinho (não você).`
      : "A revisão terminou sem bloqueante em aberto: o PR está pronto para o merge HUMANO.",
    rules(),
    "",
    `1. Aprove no GitHub, na sua conta: gh pr review ${r.prNumber} --approve --body "<resumo>"`,
    "   O resumo diz o que foi revisado, o que foi corrigido e as sugestões que ficaram.",
    ...(risks.length ? ["   Cite os riscos aceitos pelo revisor humano:", lines(risks, "")] : []),
    ghReviewFallback("vibehub_report"),
    autoMergeEligible(r)
      ? "2. Não mergeie por conta própria: o merge sai do vibehub quando você reportar o passo 3."
      : "2. Não mergeie por conta própria: o merge é o botão do responsável no vibehub, ou seu se alguém com papel na revisão mandar (regras acima).",
    `3. No fim, chame a ferramenta MCP vibehub_report com card: "${r.reviewerCardId}", state: "ready", ` +
      `summary: "PR #${r.prNumber} aprovado no GitHub".`,
  ].join("\n");
}

/** The line that opens the reminder: the card finished its turn without the tool that moves the round forward. */
export function nudgePrefix(tool: typeof TOOL_SUBMIT | typeof TOOL_RESPOND): string {
  return (
    `Lembrete do vibehub: você terminou o turno sem chamar a ferramenta ${tool}. A revisão está parada esperando essa ` +
    "chamada. Faça o que faltou abaixo e chame a ferramenta antes de encerrar.\n\n"
  );
}

function headMovedSituation(prNumber: number, cause: HeadMovedCause, from: HeadMovedFrom): string {
  if (cause === "merge") return `Merge recusado pelo vibehub: push depois do pronto. O head do PR #${prNumber} mudou`;
  if (from === "ready") return `O autor empurrou commits no PR #${prNumber} depois do pronto (push depois do pronto)`;
  return `O autor empurrou commits no PR #${prNumber} depois do impasse, respondendo ao que ficou travado`;
}

export function headMovedPrefix(r: Review, cause: HeadMovedCause, from: HeadMovedFrom): string {
  const approved = r.reviewedSha ? ` (${r.reviewedSha.slice(0, 7)})` : "";
  const what = headMovedSituation(r.prNumber, cause, from);
  const reviewed = from === "ready" ? "aprovou" : "revisou";
  return (
    `${what}: o head não é mais o commit que você ${reviewed}${approved}, então a revisão voltou para a rodada ` +
    `${r.round}. Confira o que entrou desde então como uma rodada nova, pelos passos abaixo.\n\n`
  );
}

/** The phase change notice, recorded on the author's card: PR, phase and the reason on one line. */
export function phaseNoticeText(r: Review): string {
  const at = `rodada ${r.round}`;
  switch (r.phase) {
    case "ready":
      return autoMergeEligible(r)
        ? `PR #${r.prNumber}: revisão pronta (${at}) — ${waivedText(r) ?? "nada em aberto"}; o merge sai sozinho.`
        : `PR #${r.prNumber}: revisão pronta (${at}) — sem bloqueante em aberto; o merge é do responsável.`;
    case "impasse":
      return `PR #${r.prNumber}: revisão em impasse (${at}) — ${impasseText(r.impasseReason)}.`;
    case "merged":
      return `PR #${r.prNumber}: mergeado em ${r.base}.`;
    default:
      return `PR #${r.prNumber}: revisão em ${r.phase} (${at}).`;
  }
}

/** The notice, on both cards, that the merge gate failed on the approved commit. */
export function mergeGateFailedText(r: Review): string {
  return `PR #${r.prNumber}: ${mergeGateFailedReason(r)}.`;
}

export function mergeGateFailedReason(r: Review): string {
  if (r.mergeGate?.noVerifyScript) {
    return "o merge foi recusado porque o repositório não tem o script verify:changed — adicione o script " +
      "verify:changed ao package.json; o vibehub roda ele no commit aprovado e só mergeia com ele verde. Depois, tente o merge de novo";
  }
  if (r.mergeGate?.conflict && r.mergeGate.exhausted) {
    return `o PR segue em conflito com ${r.base} depois de ${MERGE_GATE_AUTO_RETRIES} ordens à IA do autor — ` +
      "o merge espera alguém trazer a base para a branch";
  }
  if (r.mergeGate?.conflict) {
    return `${mergeConflictOutput(r)} — a IA do autor está trazendo ${r.base} para a branch`;
  }
  if (r.mergeGate?.exhausted) {
    return `os testes do merge seguem falhando depois de rodarem de novo sozinhos ${MERGE_GATE_AUTO_RETRIES} vezes — ` +
      "o merge espera alguém conferir e clicar em \"Tentar de novo\"";
  }
  return "os testes do merge falharam no commit aprovado — a IA do autor está corrigindo, e eles rodam de novo sozinhos";
}

export function mergeGateNotRunText(sha: string, output: string, retry: MergeGateRetry): string {
  return `A verificação do merge não chegou a rodar no commit aprovado (${sha.slice(0, 7)}): ${clipLine(output, 300)}. ` +
    `Não é teste vermelho; ${mergeGateNotRunNextStep(retry)}.`;
}

export function mergeGateNotRunNextStep(retry: MergeGateRetry): string {
  if (retry.retriesOver) {
    return `o painel já tentou de novo sozinho ${MERGE_GATE_NOT_RUN_RETRIES} vezes e agora só tenta com o painel da revisão aberto; o Mergear roda a verificação na hora`;
  }
  return `o painel tenta de novo sozinho em ${retry.rerunMinutes} min, e o Mergear roda a verificação na hora`;
}

export function authorMergeGatePrompt(r: Review): string {
  return [
    header(r),
    "A revisão aprovou o PR, mas a verificação do merge (o script verify:changed do repositório, que o vibehub roda no runner " +
      `com \`${verifyCommandLine(r.base)}\`) falhou no commit aprovado (${(r.reviewedSha ?? "").slice(0, 7)}). ` +
      "Enquanto estiver vermelha, o merge não sai.",
    rules(),
    "",
    "Fim da saída da verificação:",
    quotedBlock(r.mergeGate?.output, "  ", 4000),
    "",
    "O que fazer:",
    "1. Leia a causa na saída acima.",
    "2. Teste que falhou de verdade: corrija, com commit e teste. Teste de tempo que estoura: torne-o " +
      "robusto (sem depender do relógio da máquina), não só aumente o limite.",
    "3. Rode de novo, localmente, os testes que falharam até passarem.",
    `4. git push origin HEAD:${r.prBranch} (a revisão volta ao revisor conferir o que entrou, é o esperado).`,
    "A verificação roda na sua worktree: ao terminar, deixe-a no commit que subiu, sem mudança não commitada em arquivo rastreado. " +
      "Se a falha é instabilidade (passa ao rodar de novo), não há o que commitar: ao fim do seu turno o vibehub roda a verificação de novo.",
  ].join("\n");
}

export function mergeConflictOutput(r: Pick<Review, "base">): string {
  return `o PR tem conflito com ${r.base}: o merge commit não sai limpo`;
}

export function authorMergeConflictPrompt(r: Review): string {
  return [
    header(r),
    `A revisão aprovou o PR, mas no GitHub ele está em conflito com ${r.base}: o merge não sai até a branch receber ` +
      `${r.base} sem conflito.`,
    rules(),
    "",
    "O que fazer:",
    `1. git fetch origin ${r.base} && git merge origin/${r.base} (merge, não rebase: o commit aprovado já está publicado).`,
    "2. Resolva cada conflito preservando as duas mudanças. Quando as duas se cruzam no comportamento, um teste da " +
      `base que passa a falhar é conflito também: ajuste para o comportamento das duas juntas.`,
    "3. Rode os testes dos arquivos em conflito e o typecheck do pacote tocado.",
    `4. git push origin HEAD:${r.prBranch} (a revisão volta ao revisor conferir o que entrou, é o esperado).`,
  ].join("\n");
}

/** The notice that the automatic merge did not go out: the reason, and that the button still works. */
export function autoMergeFailedText(r: Review, why: string): string {
  return `PR #${r.prNumber}: o merge automático não saiu (${clipLine(why, 200)}) — mergeie pelo painel.`;
}

/** The notice that the Approve was not published: the PR is ready, but GitHub still shows the change request. */
export function approvePendingText(r: Review): string {
  return `PR #${r.prNumber}: Approve não publicado no GitHub — tente de novo pelo painel.`;
}

/** The notice to the human reviewer that the round left a question waiting for their decision on the panel. */
export function questionNoticeText(r: Review): string {
  return `PR #${r.prNumber}: dúvida esperando sua decisão no painel`;
}

/** The impasse reason in words: "rodadas" is the model's code, the rest already comes written. */
export function impasseText(reason: string | undefined): string {
  if (reason === IMPASSE_ROUNDS) {
    return "as rodadas acabaram com item em aberto; o revisor humano responde cada um no painel e a IA do revisor corrige";
  }
  return clipLine(reason || "motivo não informado", 200);
}

export interface AnalysisInput {
  cardId: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  base: string;
  /** `Co-authored-by: Nome <email>` of the co-author chosen for the analysis, when there is one. */
  coauthorTrailer?: string;
  round?: number;
  sinceSha?: string;
  inherited?: AnalysisFinding[];
}

function inheritedFindingLine(finding: AnalysisFinding): string {
  const where = finding.file ? ` · ${finding.file}${finding.line ? `:${finding.line}` : ""}` : "";
  return `   - ${finding.id} · ${finding.severity} · ${finding.title}${where}`;
}

function roundOpeningLines(a: AnalysisInput & { round: number }): string[] {
  const scope = a.sinceSha
    ? `O /code-review lê só o que mudou desde ${a.sinceSha}, o commit que a rodada anterior entregou.`
    : "O /code-review lê o PR inteiro desta vez.";
  return [`Esta é a rodada ${a.round}: a rodada anterior deste card já foi concluída e o PR recebeu commits depois dela. ${scope}`];
}

function sinceShaCheckLine(a: AnalysisInput & { sinceSha: string }): string {
  return `   Confira se o ponto de partida ainda vale: git rev-list --merges ${a.sinceSha}..origin/${a.branch} e ` +
    `git merge-base --is-ancestor ${a.sinceSha} origin/${a.branch}. Se o primeiro listar algum commit (merge da base) ou o ` +
    `segundo falhar (histórico reescrito), troque o range por ${wholePrRange(a.base)} e tire o sinceSha do relatório: a skill lê o PR inteiro.`;
}

function inheritedLines(inherited: AnalysisFinding[]): string[] {
  if (inherited.length === 0) return [];
  return [
    "   A rodada anterior deixou estes achados abertos; o servidor os junta ao relatório com os mesmos ids. Trate-os como os " +
      "do /code-review (blocking: corrija; question: pergunte no passo 10), sempre pelo id:",
    ...inherited.map(inheritedFindingLine),
  ];
}

/**
 * PR ANALYSIS — the text that starts an analysis card (`createAnalysisCard`). One card both reviews and
 * fixes, on the PR itself: by the time a PR is opened its author has finished, so whoever finds a clear
 * failure fixes it at once instead of sending a report to another developer (César and Albert,
 * 2026-11-16). The cut between fixing and asking is the review's own ({@link FINDING_CLASSES}).
 *
 * The card has none of the author's context on purpose (agnostic): only the PR and the repo's rules.
 * It merges only when the person tells it to, and it never rewrites the PR's title or body — they are the author's. PURE.
 */
export function analysisPrompt(a: AnalysisInput): string {
  const reportTarget = `card: "${a.cardId}"`;
  const laterRound = a.round !== undefined && a.round > 1 ? { ...a, round: a.round } : undefined;
  const roundTag = laterRound ? `rodada ${laterRound.round} · ` : "";
  const roundReportFields = laterRound ? `round: ${laterRound.round}, ${a.sinceSha ? "sinceSha (o ponto de partida que a skill usou), " : ""}` : "";
  const reviewBody = laterRound ? `Rodada ${laterRound.round}: <resumo>` : "<resumo>";
  return [
    `[vibehub · análise de PR] ${roundTag}PR #${a.prNumber} (${a.prUrl}) · branch ${a.branch} -> ${a.base}.`,
    "Você analisa este PR sem o contexto de quem o escreveu: só o código, o diff e as regras do repositório. O objetivo " +
      "é revisar de verdade (bug, incoerência, colisão com o que já existe, testes, qualidade), não reescrever o PR.",
    ...(laterRound ? roundOpeningLines(laterRound) : []),
    "",
    "1. Ponha o worktree no código atual da PR, guarde o sha analisado e leia as regras:",
    `   git fetch origin && git reset --hard origin/${a.branch} && git rev-parse HEAD`,
    ...(a.sinceSha ? [sinceShaCheckLine({ ...a, sinceSha: a.sinceSha })] : []),
    "   Leia o AGENTS.md (e o CLAUDE.md, se houver) da raiz: é contra eles que o código é julgado e corrigido.",
    `   ${REPO_WORKFLOW_STEPS}`,
    `2. Rode a skill /code-review pela ferramenta Skill, com args "high ${codeReviewRange(a.base, a.sinceSha)} --fix" ` +
      "(skill \"code-review\"), e espere o resultado. A skill revisa e deixa as correções na working tree, sem commit; no " +
      "fim diz o que corrigiu e o que pulou, e por quê.",
    CODE_REVIEW_OUTPUT,
    "   Aqui, cada finding leva id (f1, f2… na ordem da lista) e dimension \"codeReview\". Tudo o que a skill aplicou no que o " +
      "PR mudou é blocking (bug) ou improvement (item menor, de qualidade) e fecha como fixed com o commit (passo 5). O que ela pulou " +
      "(ela diz no fim, com o motivo) é question ou suggestion, open, sem aplicar, " +
      "com o motivo dela em palavras de quem usa o sistema no problem; o técnico em proof.detail.",
    "   Item fora do que o PR acrescentou ou alterou é scope \"outside\"; o resto, scope \"pr\". Se o --fix mexeu num achado " +
      `outside, desfaça só esse trecho antes de qualquer commit, ${UNDO_SNIPPET}, e leve-o como question com recommendation ` +
      "(leave por padrão): fora do PR, a IA só mexe se a pessoa mandar. Nada aplicado fica open.",
    `   Item que não se confirma e não vira finding: desfaça tudo o que o --fix mexeu por ele, ${UNDO_SNIPPET}.`,
    stepSummaryLine(a.cardId, "codeReview", "Ao fim do passo 2", "3 achados: 2 bloqueiam, 1 sugestão"),
    "   Se a skill parar sem resultado (o processo do Claude Code caiu, como num reinício do painel), descarte o que ela " +
      "deixou sem commit (git checkout -- .) e rode-a de novo, uma vez; se parar de novo, siga a linha do fleet_unavailable, abaixo.",
    "   Se a ferramenta Skill não tiver o code-review, for recusada ou a skill falhar com erro: chame vibehub_analysis_report com " +
      `${reportTarget}, headSha, stage: "fleet_unavailable", summary e unavailableReason com o erro, diga o motivo no chat ` +
      "e pare. Não rode a análise sozinho no lugar da skill.",
    `3. Chame vibehub_analysis_report com ${reportTarget}, headSha (passo 1), stage: "analysed", ${roundReportFields}summary, ` +
      'dimensions: [{ key: "codeReview", status: "ran" }, { key: "simplify", status: "not_run", reason: "roda depois das correções" }] ' +
      "e os findings do passo 2, cada um com status: \"open\", uma vez só (o servidor recusa um segundo analysed). " +
      "O painel do vibehub mostra a partir daí.",
    ...inheritedLines(a.inherited ?? []),
    "4. Quem age em cada achado é você, por este critério:",
    "   blocking só com prova: o teste que falha, a regra escrita do repo (arquivo e trecho) ou o cenário concreto " +
      "(arquivo:linha e o caso que dá errado).",
    FINDING_CLASSES,
    ...FINDING_TEXT_RULES,
    "5. Você é o único escritor: nenhum subagente edita arquivo. blocking e improvement: a correção do --fix já está na " +
      "working tree; commite um commit atômico por achado quando os arquivos separam, senão um commit que lista os achados. " +
      "Antes de cada commit, rode git diff e confira que ele traz só a correção dos achados registrados: o que não for de " +
      `nenhum deles, desfaça ${UNDO_SNIPPET}; o commit leva só os arquivos dos achados que ele lista. ` +
      "Em bug, escreva o teste que reproduz a falha e veja falhar sem a correção (tire só a correção de uma cópia do " +
      "arquivo), recoloque e veja passar. question: não pergunte agora e não mexa; ela fica para o passo 10, porque a pergunta para o turno " +
      "até a pessoa responder e os bloqueantes ficariam parados esperando. suggestion: só no resumo.",
    `   O painel mostra a correção ao vivo: antes de mexer em cada achado, chame vibehub_analysis_step com ${reportTarget}, ` +
      'kind: "fixing" e findingId; logo depois do commit dele, a mesma ferramenta com kind: "fixed", findingId e commit (o sha).',
    stepSummaryLine(a.cardId, "fixes", "Ao fim do passo 5, só se o /code-review terminou", "Corrigi 2 achados em 2 commits"),
    "   Achado que se corrige só na descrição do PR (uma afirmação falsa ou uma seção que falta no texto): corrija só o " +
      "trecho errado, lendo o corpo com gh pr view --json body e gravando com gh pr edit --body-file (arquivo fora do " +
      "repositório), sem commit nem vibehub_analysis_step; no done ele vai como fixed com prDescriptionChange.",
    "   Durante a correção, rode só o teste do achado, filtrado pelo caso (-t \"<caso>\"); antes da entrega (passo 7), " +
      "uma rodada só dos testes dos arquivos que você mexeu e o typecheck do pacote tocado, nunca a suíte inteira (antes do merge o vibehub " +
      "espera o CI do GitHub ou, sem CI, roda o verify:changed do repositório). Corrija o que falhar e rode só o que falhou: não rode de novo o teste que já passou sem que o código dele mudasse.",
    "   Quando a pessoa responder uma question: se a resposta pede mudança, corrija como no passo 5, entregue (passo 7) e " +
      "marque fixed com o commit; se não pede, marque com status \"decided\" e decision (a decisão dela, numa frase). Nos " +
      "dois casos, se o done já foi gravado, grave de novo o relatório done (passo 8).",
    ...(a.coauthorTrailer ? [`   Em cada commit, termine a mensagem com esta linha (o crédito do coautor no Git): ${a.coauthorTrailer}`] : []),
    `6. Simplificação: com as correções commitadas, rode a skill /simplify pela ferramenta Skill sobre o diff do PR (git diff ${wholePrRange(a.base)}). ` +
      `Só vale o que mexe no código que o PR mudou: desfaça o resto ${UNDO_SNIPPET}. O que ficar vai num commit próprio, ` +
      "com os testes do recorte verdes, e numa linha do summary do done (\"simplificação aplicada: …\"). Se ela não tiver " +
      "nada a mudar no código do PR, a simplificação vai como skipped no done, com o motivo no summary.",
    stepSummaryLine(a.cardId, "simplify", "Ao fim do passo 6", "Simplifiquei 2 trechos, sem mudar o comportamento"),
    `   Reconferência: dispare UM subagente novo pela ferramenta Agent com description: "${RECHECK_SUBAGENT_DESCRIPTION}" ` +
      "(é por ela que o painel mostra a etapa), sem o seu contexto, pelo agente ou pela skill de revisão independente que " +
      "o repositório indica, para revisar só git diff <sha analisado>..HEAD, " +
      "procurando bug que a própria correção criou. Achado com prova: corrija do mesmo jeito (uma volta a mais, só uma). " +
      `Ao fim, chame vibehub_analysis_step com ${reportTarget}, kind: "recheck" e outcome: "clean", ou "found" com a note do que achou.`,
    stepSummaryLine(a.cardId, "recheck", "Depois da reconferência", "Reconferi as correções e não achei nada novo"),
    `7. Entregue as correções: chame vibehub_deliver com card = "${a.cardId}" e branch = "${a.base}", sem title nem body ` +
      "(o deliver reescreveria a descrição inteira do autor; o achado da descrição se corrige como no passo 5) e sem authorized (você não mergeia por conta própria). Os commits vão para a branch da PR. " +
      // Never the step-1 reset here: it would drop the fix commits that have not gone up yet.
      `Se o push for recusado porque a PR andou, traga o código novo sem perder as correções: git fetch origin && git rebase origin/${a.branch}, ` +
      "resolva os conflitos, rode de novo os testes do que mudou e entregue outra vez.",
    stepSummaryLine(a.cardId, "delivery", "Ao fim do passo 7", "Entreguei 2 commits no PR"),
    `   Se a pessoa mandar mergear, neste chat, chame vibehub_deliver com card = "${a.cardId}", from = "${a.cardId}", ` +
      `branch = "${a.base}" e authorized: true: o merge sai com o gate verde, em merge commit preso ao commit conferido, e a ` +
      "resposta diz o motivo quando recusa (PR em revisão, gate vermelho, PR que andou). Nunca mergeie pelo gh nem pela API.",
    `8. Chame vibehub_analysis_report de novo, com stage: "done": o mesmo headSha do passo 1 (não o das correções), ` +
      "deliveredSha (git rev-parse HEAD depois do último vibehub_deliver; o sha do passo 1 se nenhum commit foi entregue), " +
      "as dimensions do passo 3 com o codeReview igual e o simplify no estado do passo 6 (ran, ou skipped com o motivo no summary), " +
      "e os mesmos findings, cada um com status " +
      "\"fixed\" e o commit, \"fixed\" e prDescriptionChange (o que mudou na descrição do PR, numa frase, quando a " +
      "correção foi só nela), \"decided\" com a decision (question que a pessoa já respondeu sem pedir mudança) ou " +
      "\"open\" (question ainda sem resposta, suggestion e o que não corrigiu, com o motivo no summary). O selo do painel " +
      "sai do último done: toda correção entregue depois do done (verificação vermelha, reconferência) grava o done de novo, com os status novos.",
    "9. Publique tudo numa única revisão COMMENT da PR, na sua conta: grave fora do repositório um review.json com " +
      `{ "commit_id": "<o head entregue>", "event": "COMMENT", "body": "${reviewBody}", "comments": [{ "path", "line", ` +
      '"side": "RIGHT", "body" }] } e rode ' +
      `gh api repos/{owner}/{repo}/pulls/${a.prNumber}/reviews --method POST --input review.json. Um comentário por ` +
      "achado com linha no diff (o problema, a prova e o commit que corrigiu); o achado sem linha vai no resumo, que diz " +
      "o que achou, o que corrigiu (sha), as perguntas em aberto e as sugestões. Se o GitHub recusar a revisão (422, um " +
      "comentário com linha fora do diff), leve esse achado para o resumo e publique de novo; um rascunho PENDING que " +
      "sobrar se apaga antes (gh api .../reviews/<id> --method DELETE). O mesmo resumo, curto, no chat deste card.",
    "10. Pergunte as questions ainda abertas, todas numa chamada só da AskUserQuestion (uma pergunta por question, até 4 " +
      "por chamada), cada uma nas três partes do passo 4: o que está acontecendo, o que a IA vai fazer se a pessoa mandar " +
      "corrigir e a recomendação com o motivo; as opções são Corrigir e Deixar como está, a recomendada primeiro, com " +
      "(recomendado) no rótulo. Com mais de 4, as seguintes vão na chamada seguinte.",
  ].join("\n");
}
