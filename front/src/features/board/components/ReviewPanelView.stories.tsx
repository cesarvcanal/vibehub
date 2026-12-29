import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ReviewPanelView, type ReviewPanelViewProps } from "@/features/board/components/ReviewPanelView";
import type { AnalysisConversation, Finding, Review, ReviewEvent, ReviewFleetRun, ReviewWorking } from "@/api/types";
import type { ReviewActions } from "@/features/board/lib/review";
import { FeedBody } from "@/features/board/components/WorkflowPanel";
import type { FeedLine } from "@/features/board/lib/workflowPanel";

/**
 * The PR review's panel in every state it can be in, from fixtures — and one story ("Ao vivo") that
 * plays a whole review through, the way the panel moves when the server answers each 3 s.
 */

const MIN = 60_000;
const T0 = Date.now() - 90 * MIN;
const at = (minutes: number) => T0 + minutes * MIN;

const PEOPLE: Record<string, string> = { "u-albert": "albert", "u-mussa": "mussa" };
const nameOf = (id: string | undefined) => (id ? PEOPLE[id] ?? id : "—");

const NOBODY: ReviewWorking = { author: false, reviewer: false };
const NO_ACTIONS: ReviewActions = { decide: false, retry: false, cancel: false, merge: false, request: false, rerun: "hidden" };

const f = (o: Partial<Finding> & Pick<Finding, "id" | "title">): Finding => ({
  severity: "suggestion", status: "open", introducedInRound: 1, ...o,
});

/** The closed list of the round-1 review of PR #211 (the composer's upload rework). */
const FINDINGS: Finding[] = [
  f({
    id: "f1", severity: "blocking", title: "Chips em erro nunca saem do stash e reenviam a cada F5",
    file: "front/src/features/board/components/TerminalComposer.tsx", line: 514,
    proof: { kind: "scenario", ref: "TerminalComposer.tsx:514", detail: "upload falha, F5, o chip volta e reenvia" },
    problem: "Um anexo que falhou no envio volta toda vez que a página recarrega e é reenviado sozinho: a pessoa vê o mesmo erro a cada F5 e o card recebe o arquivo repetido.",
    fix: "Ao gravar o stash, deixar de fora os chips com status 'erro'; no restore, descartar chip em erro que ainda esteja lá (dado antigo).",
  }),
  f({
    id: "f2", severity: "blocking", title: "Stash em sessionStorage (chave única, ~5M chars) não comporta prints grandes",
    file: "front/src/features/board/components/TerminalComposer.tsx", line: 427,
    proof: { kind: "failing_test", ref: "TerminalComposer.test.tsx:88" },
    problem: "Um print grande estoura o limite do sessionStorage (cerca de 5 milhões de caracteres numa chave só): o stash inteiro falha e os outros anexos somem junto.",
    fix: "Guardar no stash só o id de cada upload já enviado ao runner (não o conteúdo) e ler o arquivo do runner no restore.",
  }),
  f({
    id: "f3", title: "<img> do runner sem onError: 404 mostra ícone quebrado", file: "front/src/features/board/components/TerminalComposer.tsx", line: 1679,
    problem: "Quando o print anexado some do runner (card reiniciado, arquivo limpo), a miniatura vira o ícone de imagem quebrada e a pessoa não sabe se o anexo vai junto ou não.",
    fix: "Pôr onError no <img> do chip: trocar a miniatura pelo ícone de arquivo com o nome e marcar o chip como 'anexo indisponível', sem reenviar.",
  }),
  f({ id: "f4", title: "Remount com upload retomado em voo reenvia o mesmo arquivo" }),
  f({
    id: "f5", title: "Nome do helper `pump` não diz o que faz",
    problem: "Quem lê o composer precisa abrir a função para entender que ela drena a fila de uploads; o nome não ajuda na próxima manutenção.",
    fix: "Renomear `pump` para `drainUploadQueue` e ajustar as três chamadas no mesmo arquivo.",
  }),
  f({
    id: "f6", severity: "question", title: "Trocar de card no meio do upload deveria cancelar o envio?",
    problem: "Hoje o upload continua em segundo plano e o anexo cai no card de origem. Quem troca de card pode achar que o envio sumiu.",
    answerOptions: [
      "Continuar o envio e avisar no card de origem quando terminar",
      "Cancelar o envio ao trocar de card, com um aviso antes",
    ],
  }),
];

const line = (o: Omit<ReviewEvent, "at"> & { min: number }): ReviewEvent => {
  const { min, ...rest } = o;
  return { at: at(min), ...rest };
};

const ROUND1: ReviewEvent[] = [
  line({ min: 0, round: 1, who: "system", text: "Revisão iniciada: o revisor confere o PR #211 e corrige o que achar." }),
  line({
    min: 12, round: 1, who: "reviewer",
    text: "Dois bloqueantes no stash do composer: chip em erro que volta a cada F5 e o limite do sessionStorage. Quatro sugestões e uma dúvida pro humano.",
    items: [
      { id: "f1", status: "open", isNew: true }, { id: "f2", status: "open", isNew: true }, { id: "f3", status: "open", isNew: true },
      { id: "f4", status: "open", isNew: true }, { id: "f5", status: "open", isNew: true }, { id: "f6", status: "open", isNew: true },
    ],
  }),
  line({ min: 12, round: 1, who: "system", text: "2 bloqueante(s) em aberto: a lista vai ao autor. 1 dúvida(s) esperam o revisor humano." }),
  line({ min: 15, round: 1, who: "human", by: "albert", text: "Decisão humana em f6: retira.", items: [{ id: "f6", status: "dropped" }] }),
  line({
    min: 31, round: 1, who: "author", text: "2 corrigido(s), 0 contestado(s); head 9c1e2a4.",
    items: [
      { id: "f1", status: "fixed", commit: "9c1e2a4", reply: "Chip em erro sai do stash na hora; teste novo cobre o F5." },
      { id: "f2", status: "fixed", commit: "9c1e2a4", reply: "Arquivos ficam no store do módulo; o sessionStorage guarda só os ids." },
    ],
  }),
  line({ min: 31, round: 2, who: "system", text: "Rodada 2: o revisor confere só o diff." }),
];

const ROUND2: ReviewEvent[] = [
  line({
    min: 44, round: 2, who: "reviewer", text: "Os dois bloqueantes foram corrigidos de verdade; conferi no diff e os testes passam.",
    items: [
      { id: "f1", status: "fixed", reply: "Conferido: o chip em erro some do stash." },
      { id: "f2", status: "fixed", reply: "Conferido: só ids no sessionStorage." },
    ],
  }),
  line({ min: 44, round: 2, who: "system", text: "Sem bloqueante em aberto: pronto para o merge humano." }),
];

const fixed = (ids: string[], list: Finding[]) =>
  list.map((x) => (ids.includes(x.id) ? { ...x, status: "fixed" as const, commit: "9c1e2a4" } : x));

function review(o: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 211, phase: "reviewing", round: 1, cardId: "c1", projectId: "p1",
    prUrl: "https://github.com/cesarvcanal/vibehub/pull/211", prBranch: "card/ajuste-layout-240c", base: "main",
    reviewerUserId: "u-albert", authorUserId: "u-mussa", coauthorUserId: "u-albert", mergerUserId: "u-mussa",
    reviewerCardId: "rc1", findings: [], log: [], createdAt: T0, updatedAt: T0, ...o,
  };
}

const READY = review({
  phase: "ready", round: 2, lastSubmitRound: 2, reviewedSha: "a".repeat(40),
  findings: fixed(["f1", "f2"], FINDINGS).map((x) => (x.id === "f6" ? { ...x, status: "dropped" as const, humanDecision: "drop" as const } : x)),
  log: [...ROUND1, ...ROUND2],
});

const base: ReviewPanelViewProps = {
  review: review({ log: ROUND1.slice(0, 1) }),
  working: NOBODY,
  nameOf,
  actions: NO_ACTIONS,
  busy: false,
  mergeBusy: false,
  notice: null,
  onMerge: () => {},
  onRetry: () => {},
  onRerun: () => {},
  onCancel: () => {},
  onDecide: () => {},
  onDecideSuggestions: (_choice, done) => done(),
  onClose: () => {},
  steps: [],
  stepTimeline: () => null,
};

const meta = {
  title: "Revisão de PR/Painel",
  component: ReviewPanelView,
  args: base,
  // The panel is the column at the right of the card: its real width and the height of a screen.
  decorators: [(Story) => <div className="flex h-[820px] w-full max-w-[40rem]"><Story /></div>],
} satisfies Meta<typeof ReviewPanelView>;
export default meta;
type Story = StoryObj<typeof meta>;

export const RevisorLendo: Story = {
  name: "1. A IA do revisor revisa e corrige",
  args: { working: { author: false, reviewer: true } },
};

export const BugsCorrigidosEUmaPergunta: Story = {
  name: "1b. Bugs corrigidos pela IA, só o duvidoso vira pergunta",
  args: {
    review: review({
      phase: "reviewing", round: 1, lastSubmitRound: 1,
      findings: fixed(["f1", "f2"], FINDINGS.filter((finding) => finding.severity !== "suggestion")),
    }),
    initialTab: "findings",
    actions: { ...NO_ACTIONS, decide: true, cancel: true },
  },
};

const AGENT_STEPS: FeedLine[] = [
  { kind: "tool", tool: "Read", target: "back/src/services/maestro/deliverCard.ts" },
  { kind: "thought", ms: 12_000 },
  { kind: "tool", tool: "Grep", target: "blocking" },
  { kind: "text", text: "A linha 72 já recusa com blocking aberto; confiro se o segundo clique passa antes dela." },
  { kind: "thinking", ms: 4_000 },
];

const CONTEXT_SUMMARY = [
  "- O botão Mergear da análise passa a mergear quando a pessoa autoriza, preso ao commit conferido.",
  "- `deliverCard` recusa o merge com bloqueante aberto antes de chamar o GitHub.",
  "- A revisão em rodadas enxerga o merge feito direto no GitHub e fecha sozinha.",
].join("\n");

export const RodadaInteiraNaAbaAgentes: Story = {
  name: "Rodada inteira: agentes, revisor e autor (aba Agentes)",
  args: {
    review: review({
      phase: "reviewing", round: 2, lastSubmitRound: 1, findings: FINDINGS, log: ROUND1,
      fleet: [{
        round: 1,
        runs: [{
          runId: "wf_r1", name: "vibehub-pr-analysis", phases: ["Contexto", "Revisão", "Verificação", "Julgamento"],
          total: 4, done: 4, at: at(11), finished: true, outcome: "completed",
          agents: [
            { id: "b01f", label: "contexto", phase: "Contexto", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "done", endedAt: at(3),
              result: JSON.stringify({ summary: CONTEXT_SUMMARY }) },
            { id: "b02f", label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: at(7),
              result: '{"findings":[{"title":"Chips em erro nunca saem do stash e reenviam a cada F5"}]}' },
            { id: "b03f", label: "verificação: correctness · Chips em erro nunca saem do stash e reenviam a cada F5", phase: "Verificação",
              model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: at(9),
              result: JSON.stringify({ confirmed: true, evidence: "- `TerminalComposer.tsx:514` grava o chip em erro no stash.\n- Depois do F5 o restore o reenvia." }) },
            { id: "b04f", label: "juiz", phase: "Julgamento", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "done", endedAt: at(11),
              result: '{"findings":[{"title":"Chips em erro nunca saem do stash e reenviam a cada F5"}]}' },
          ],
        }],
      }],
    }),
    working: { author: false, reviewer: true },
  },
};

export const FrotaDeAgentesTrabalhando: Story = {
  name: "Frota de agentes trabalhando (aba Agentes)",
  args: {
    initialTab: "agents",
    agentDetail: () => (
      <div className="mt-1 rounded border border-border/60 bg-background/70 px-2 py-1.5 text-[11px] text-muted-foreground">
        <FeedBody status="read" lines={AGENT_STEPS} />
      </div>
    ),
    working: { author: false, reviewer: true },
    fleet: [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Contexto", "Revisão", "Verificação", "Julgamento"],
      total: 7, done: 5, at: Date.now(), finished: false,
      agents: [
        { id: "a01f", label: "contexto", phase: "Contexto", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "done", endedAt: 1,
          result: JSON.stringify({ summary: CONTEXT_SUMMARY }) },
        { id: "a02f", label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: 2,
          result: '{"findings":[{"title":"deliverCard.ts:88 deixa o merge passar com bloqueio aberto"},{"title":"corrida entre dois cliques no merge"}]}' },
        { id: "a03f", label: "revisão: repoRules", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: 3,
          result: '{"findings":[{"title":"comentário novo em back/src/services/review/prompts.ts:641 narra o que a linha faz"}]}' },
        { id: "a04f", label: "verificação: correctness · deliverCard.ts:88 deixa o merge passar com bloqueio aberto", phase: "Verificação", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5",
          status: "done", endedAt: 4, result: '{"confirmed":false,"evidence":"deliverCard.ts:72 já recusa com blocking aberto, antes da linha 88."}' },
        { id: "a05f", label: "verificação: repoRules · comentário novo em back/src/services/review/prompts.ts:641 narra o que a linha faz", phase: "Verificação",
          model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: 5, result: '{"confirmed":true,"evidence":"A linha narra o fluxo, fora das exceções da §3."}' },
        { id: "a06f", label: "verificação: correctness · corrida entre dois cliques no merge", phase: "Verificação", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "running" },
        { id: "a07f", label: "juiz", phase: "Julgamento", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "running" },
      ],
    }],
  },
};

const SPEAKING_FLEET: ReviewFleetRun = {
  runId: "wf_fala1", name: "vibehub-pr-analysis", phases: ["Contexto", "Revisão", "Verificação", "Julgamento"],
  total: 5, done: 3, at: Date.now(), finished: false,
  agents: [
    { id: "c01f", label: "contexto", phase: "Contexto", model: "claude-haiku-4-5", modelLabel: "Haiku 4.5", status: "done", endedAt: at(2),
      result: JSON.stringify({ summary: CONTEXT_SUMMARY }) },
    { id: "c02f", label: "revisão: security", phase: "Revisão", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "done", endedAt: at(6),
      result: '{"findings":[]}' },
    { id: "c03f", label: "revisão: correctness", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: at(7),
      result: '{"findings":[{"title":"Falas no mesmo milissegundo geram id duplicado e uma bolha some"}]}' },
    { id: "c04f", label: "verificação: correctness · Falas no mesmo milissegundo geram id duplicado e uma bolha some", phase: "Verificação",
      model: "claude-haiku-4-5", modelLabel: "Haiku 4.5", status: "running" },
    { id: "c05f", label: "juiz", phase: "Julgamento", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "running" },
  ],
};

const SPEAKING_CONVERSATION: AnalysisConversation = {
  runId: "wf_fala1", finished: false, agents: [],
  items: [
    { agentId: "c01f", at: at(1), kind: "text", text: "O PR troca a aba Agentes da revisão por um chat com uma bolha por fala. São 9 arquivos, 3 no back." },
    { agentId: "c01f", at: at(2), kind: "text", text: JSON.stringify({ summary: CONTEXT_SUMMARY }) },
    { agentId: "c03f", at: at(3), kind: "text", text: "Acho que a ordem das mensagens pode embaralhar: duas falas no mesmo milissegundo ficam com o mesmo id." },
    { agentId: "c02f", at: at(4), kind: "text", text: "A rota nova recebe o `runId` pela URL e ele vai parar no caminho de um arquivo dentro do container. Vou conferir se é validado antes." },
    { agentId: "c03f", at: at(5), kind: "text", text: "Confirmei no teste: com duas falas no mesmo instante, o React acusa chave duplicada e uma das bolhas some." },
    { agentId: "c02f", at: at(6), kind: "text", text: "Validado: passa por `assertWorkflowId` antes de chegar ao shell. Daqui não sai achado." },
    { agentId: "c02f", at: at(6), kind: "text", text: '{"findings":[]}' },
    { agentId: "c03f", at: at(7), kind: "text", text: '{"findings":[{"title":"Falas no mesmo milissegundo geram id duplicado e uma bolha some"}]}' },
  ],
};

export const FalasDosAgentesChegando: Story = {
  name: "Falas dos agentes chegando uma a uma (aba Agentes)",
  args: {
    initialTab: "agents",
    working: { author: false, reviewer: true },
    fleet: [SPEAKING_FLEET],
    conversations: new Map([["wf_fala1", { conversation: SPEAKING_CONVERSATION, lastReadFailed: false }]]),
  },
};

export const FalasDosAgentesSemLeitura: Story = {
  name: "Falas dos agentes que não puderam ser lidas (aba Agentes)",
  args: {
    initialTab: "agents",
    working: { author: false, reviewer: true },
    fleet: [SPEAKING_FLEET],
    conversations: new Map([["wf_fala1", { conversation: null, lastReadFailed: true }]]),
  },
};

export const FrotaInterrompidaPeloLimiteDeUso: Story = {
  name: "Frota interrompida pelo limite de uso (aba Agentes)",
  args: {
    initialTab: "agents",
    fleet: [{
      runId: "wf_lim01", name: "vibehub-pr-analysis", phases: ["Contexto", "Revisão", "Verificação", "Julgamento"],
      total: 4, done: 2, at: Date.now(), finished: true, outcome: "failed",
      agents: [
        { id: "a11f", label: "contexto", phase: "Contexto", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "done", endedAt: 1,
          result: '{"summary":"O PR mantém a chamada de voz viva durante o deploy."}' },
        { id: "a12f", label: "revisão: tests", phase: "Revisão", model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "done", endedAt: 2,
          result: '{"findings":[{"title":"Teste de queda afirma logo após startCall, sem esperar o efeito"}]}' },
        { id: "a13f", label: "verificação: tests · Teste de queda afirma logo após startCall, sem esperar o efeito", phase: "Verificação",
          model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5", status: "stopped", error: "You've hit your session limit · resets 1:10am (UTC)" },
        { id: "a14f", label: "juiz", phase: "Julgamento", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "stopped", error: "You've hit your session limit · resets 1:10am (UTC)" },
      ],
    }],
  },
};

export const DuvidaEsperandoDecisao: Story = {
  name: "2. Dúvida esperando a decisão do revisor humano",
  args: {
    review: review({ phase: "reviewing", round: 1, lastSubmitRound: 1, findings: FINDINGS, log: ROUND1.slice(0, 3) }),
    actions: { ...NO_ACTIONS, decide: true, cancel: true },
  },
};

export const AutorCorrigindo: Story = {
  name: "3. Autor corrigindo a lista",
  args: {
    review: review({
      phase: "fixing", round: 1, lastSubmitRound: 1,
      findings: FINDINGS.map((x) => (x.id === "f6" ? { ...x, status: "dropped" as const, humanDecision: "drop" as const } : x)),
      log: ROUND1.slice(0, 4),
    }),
    working: { author: true, reviewer: false },
  },
};

export const RevisorConferindoRodada2: Story = {
  name: "4. Revisor conferindo o que mudou (rodada 2)",
  args: {
    review: review({ phase: "reviewing", round: 2, lastSubmitRound: 1, findings: READY.findings, log: ROUND1 }),
    working: { author: false, reviewer: true },
  },
};

export const ProntoPraMerge: Story = {
  name: "5. Pronto pra merge (visto por quem mergeia)",
  args: { review: READY, actions: { ...NO_ACTIONS, merge: true, cancel: true, request: true } },
};

export const SugestoesDoLoginNoPainel: Story = {
  name: "5a. Sugestões com o que a IA vai fazer, a recomendação e o selo de fora do PR",
  args: {
    review: review({
      phase: "ready", round: 1, lastSubmitRound: 1,
      findings: [
        f({
          id: "s-login-1", scope: "pr", title: "Validação do e-mail no login repete a do cadastro",
          problem: "A tela de login confere o formato do e-mail com uma expressão própria, igual à que o cadastro já usa. " +
            "Se uma das duas mudar, o login e o cadastro passam a aceitar e-mails diferentes.",
          fix: "Trocar a expressão do login pela validação que o cadastro já exporta, sem mudar o que a tela mostra.",
          recommendation: { choice: "leave", reason: "Custo limitado: são duas linhas iguais, uma repetição pequena que a regra do projeto tolera." },
        }),
        f({
          id: "s-login-2", scope: "outside", title: "Tentativas de login sem limite no endpoint antigo",
          problem: "O endpoint antigo de login, que este PR não mexe, aceita tentativas de senha sem limite. " +
            "Quem descobrir um e-mail válido pode tentar senhas à vontade.",
          fix: "Aplicar ao endpoint antigo o mesmo limite de 5 tentativas por minuto que o login novo já usa.",
          recommendation: { choice: "fix", reason: "É uma brecha de segurança real e a correção reaproveita o limite que já existe." },
        }),
      ],
      log: ROUND1,
    }),
    actions: { ...NO_ACTIONS, merge: true, cancel: true, request: true },
    initialTab: "findings",
  },
};

export const ProntoEmConflitoComABase: Story = {
  name: "5b. Pronto, mas o PR entrou em conflito com a base",
  args: {
    review: {
      ...READY,
      mergeGate: { sha: "a".repeat(40), state: "failed", output: "o PR tem conflito com dev: o merge commit não sai limpo", at: 1, failures: 1, conflict: true },
    },
    actions: { ...NO_ACTIONS, merge: true, cancel: true, request: true },
  },
};

export const ConflitoQueAIaNaoResolveu: Story = {
  name: "5c. Pronto, mas o conflito com a base seguiu depois das ordens à IA do autor",
  args: {
    review: {
      ...READY,
      mergeGate: {
        sha: "a".repeat(40), state: "failed", output: "o PR tem conflito com dev: o merge commit não sai limpo", at: 1, failures: 4, conflict: true, exhausted: true,
      },
    },
    actions: { ...NO_ACTIONS, merge: true, retry: true, cancel: true, request: true },
  },
};

export const ProntoSemVerifyScript: Story = {
  name: "5d. Pronto, mas o repo não tem o script verify:changed",
  args: {
    review: {
      ...READY,
      mergeGate: {
        sha: "a".repeat(40), state: "failed", at: 1, failures: 1, exhausted: true, noVerifyScript: true,
        output: "o repositório não tem o script verify:changed: adicione o script verify:changed ao package.json da raiz.",
      },
    },
    actions: { ...NO_ACTIONS, merge: true, retry: true, cancel: true, request: true },
  },
};

export const IaTrabalhandoDepoisDoPronto: Story = {
  name: "6. Pronto, mas a IA do autor está trabalhando no PR",
  args: { review: READY, working: { author: true, reviewer: false }, actions: { ...NO_ACTIONS, merge: true, cancel: true } },
};

export const SugestoesComOAutor: Story = {
  name: "6b. Sugestões já mandadas ao autor: selo no lugar da escolha",
  args: {
    review: {
      ...READY,
      findings: READY.findings.map((x) => (x.id === "f3" || x.id === "f5" ? { ...x, requested: { by: "mussa", at: at(60) } } : x)),
      log: [
        ...READY.log,
        line({ min: 60, round: 2, who: "human", by: "mussa", text: "Pediu ao autor aplicar as sugestões f3, f5.", items: [{ id: "f3", status: "open" }, { id: "f5", status: "open" }] }),
      ],
    },
    working: { author: true, reviewer: false },
    actions: { ...NO_ACTIONS, merge: true, cancel: true, request: true },
  },
};

const REOPENED_LOG = [
  ...READY.log,
  line({
    min: 70, round: 3, who: "system",
    text: "O autor empurrou depois do pronto (head 4f7d0b2): push depois do pronto; o PR não está mais no commit aprovado (aaaaaaa). Rodada 3 de 3: o revisor confere o que entrou.",
  }),
];

export const PrContinuou: Story = {
  name: "7. O PR continuou: a revisão voltou pro revisor",
  args: {
    review: { ...READY, phase: "reviewing", round: 3, lastSubmitRound: 2, prHeadSha: "4f7d0b2".padEnd(40, "0"), log: REOPENED_LOG },
    working: { author: false, reviewer: true },
  },
};

export const SugestoesAplicadas: Story = {
  name: "8. Sugestões aplicadas e conferidas",
  args: {
    review: {
      ...READY, round: 3, lastSubmitRound: 3,
      findings: fixed(["f1", "f2", "f3", "f4"], READY.findings).map((x) =>
        x.id === "f5" ? { ...x, status: "wontfix" as const, authorReply: "o nome segue o padrão do arquivo" } : x),
      log: [
        ...REOPENED_LOG,
        line({
          min: 78, round: 3, who: "author", text: "Sugestões respondidas: 2 corrigido(s), 0 contestado(s), 1 não vai(ão) aplicar; head 4f7d0b2.",
          items: [
            { id: "f3", status: "fixed", commit: "4f7d0b2", reply: "Fallback pro nome do arquivo." },
            { id: "f4", status: "fixed", commit: "4f7d0b2", reply: "Reaproveita o upload em voo." },
            { id: "f5", status: "wontfix", reply: "O nome segue o padrão do arquivo." },
          ],
        }),
        line({
          min: 82, round: 3, who: "reviewer", text: "Conferi: duas sugestões aplicadas de verdade; a terceira fica como está.",
          items: [
            { id: "f3", status: "fixed", reply: "onError cai no nome do arquivo." },
            { id: "f4", status: "fixed", reply: "Upload em voo é reaproveitado no remount." },
          ],
        }),
        line({ min: 82, round: 3, who: "system", text: "Sem bloqueante em aberto: pronto para o merge humano." }),
      ],
    },
    actions: { ...NO_ACTIONS, merge: true, cancel: true },
  },
};

export const Impasse: Story = {
  name: "9. Impasse (3 rodadas com item travado)",
  args: {
    review: review({
      phase: "impasse", round: 3, lastSubmitRound: 3, impasseReason: "rodadas",
      findings: FINDINGS.map((x) => (x.id === "f2" ? { ...x, status: "contested" as const, authorReply: "o limite é do navegador, não do código" } : x)),
      log: ROUND1,
    }),
    actions: { decide: true, retry: false, cancel: true, merge: false, request: true, rerun: "open" },
  },
};

const LONG_IMPASSE_SHA = "7b0cb738b2f1c9e04a6d5f3e8b1c2a9d7e6f5a4b";
const LONG_IMPASSE_FINDINGS: Finding[] = [
  ...Array.from({ length: 6 }, (_, index): Finding => ({
    id: `f${64 + index}`, severity: "blocking", status: "open", introducedInRound: 3, introducedAtSha: LONG_IMPASSE_SHA,
    title: `O pedido reservado que falhou nunca expira e trava o botão Enviar (${index + 1})`,
    file: "src/orders/reserve.ts", line: 120 + index, proof: { kind: "scenario", ref: "src/orders/reserve.ts:120" },
  })),
  ...Array.from({ length: 2 }, (_, index): Finding => ({
    id: `f${74 + index}`, severity: "question", status: "open", introducedInRound: 3, introducedAtSha: LONG_IMPASSE_SHA,
    title: "A migração também recusa o cadastro de um cliente inativo?",
  })),
  {
    id: "f21", severity: "improvement", status: "open", introducedInRound: 1, authorReply: "lookup único", reviewerReply: "ainda são três",
    title: "A fila de pedidos consulta as três tabelas uma a uma", file: "src/orders/queue.ts", line: 44,
  },
  { id: "f51", severity: "suggestion", status: "fixed", introducedInRound: 3, authorReply: "feito", title: "O registro da tentativa dentro do catch pode trocar o erro" },
  { id: "f1", severity: "blocking", status: "fixed", introducedInRound: 1, title: "Cliente que já tem login fica pendente" },
];

export const ImpasseLongo: Story = {
  name: "9b. Impasse longo: o resumo diz o que cada número conta",
  args: {
    initialTab: "findings",
    review: review({
      phase: "impasse", round: 3, lastSubmitRound: 3, impasseReason: "rodadas", findings: LONG_IMPASSE_FINDINGS,
      log: [
        { at: at(1), round: 1, who: "reviewer", text: "r1", items: [{ id: "f1", status: "open", isNew: true }, { id: "f21", status: "open", isNew: true }] },
        { at: at(2), round: 1, who: "author", text: "a1", items: [{ id: "f1", status: "fixed" }, { id: "f21", status: "fixed" }] },
        { at: at(3), round: 3, who: "reviewer", text: "r3", items: [{ id: "f1", status: "fixed" }, { id: "f21", status: "open" }, { id: "f51", status: "open", isNew: true }] },
        { at: at(4), round: 3, who: "author", text: "a3", items: [{ id: "f51", status: "fixed" }] },
        {
          at: at(5), round: 3, who: "reviewer", text: "r3b",
          items: LONG_IMPASSE_FINDINGS.filter((finding) => finding.introducedAtSha).map((finding) => ({ id: finding.id, status: finding.status, isNew: true })),
        },
      ],
    }),
    actions: { decide: true, retry: false, cancel: true, merge: false, request: true, rerun: "open" },
  },
};

export const Mergeado: Story = {
  name: "10. Mergeado",
  args: {
    review: {
      ...READY, phase: "merged",
      log: [...READY.log, line({ min: 88, round: 2, who: "human", by: "mussa", text: "Mergeado em main por mussa (head aaaaaaa)." })],
    },
  },
};

/**
 * A whole review played through: each step is what a 3 s read of the server would bring — the
 * reviewer typing, its round landing, the author typing, the push after ready, the reviewer
 * checking the suggestions. Loops.
 */
const TIMELINE: { review: Review; working: ReviewWorking }[] = [
  { review: review({ log: ROUND1.slice(0, 1) }), working: { author: false, reviewer: true } },
  { review: review({ phase: "reviewing", lastSubmitRound: 1, findings: FINDINGS, log: ROUND1.slice(0, 3) }), working: NOBODY },
  { review: review({ phase: "fixing", lastSubmitRound: 1, findings: FINDINGS, log: ROUND1.slice(0, 4) }), working: { author: true, reviewer: false } },
  { review: review({ phase: "reviewing", round: 2, lastSubmitRound: 1, findings: READY.findings, log: ROUND1 }), working: { author: false, reviewer: true } },
  { review: READY, working: NOBODY },
  { review: READY, working: { author: true, reviewer: false } },
  { review: { ...READY, phase: "reviewing", round: 3, lastSubmitRound: 2, log: REOPENED_LOG }, working: { author: false, reviewer: true } },
  {
    review: SugestoesAplicadas.args!.review!,
    working: NOBODY,
  },
];

function LivePanel(props: ReviewPanelViewProps) {
  const [step, setStep] = React.useState(0);
  React.useEffect(() => {
    const timer = window.setInterval(() => setStep((s) => (s + 1) % TIMELINE.length), 3_000);
    return () => window.clearInterval(timer);
  }, []);
  const now = TIMELINE[step]!;
  return <ReviewPanelView {...props} review={now.review} working={now.working} actions={{ ...NO_ACTIONS, merge: true, cancel: true }} />;
}

export const AoVivo: Story = {
  name: "0. Ao vivo (a revisão inteira, um passo a cada 3 s)",
  render: (args) => <LivePanel {...args} />,
};
