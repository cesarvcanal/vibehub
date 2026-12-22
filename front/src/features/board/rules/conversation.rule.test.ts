import { describe, expect, it } from "vitest";
import type { CardColumn, ReviewSummary } from "@/api/types";
import type { BoardCard } from "@/features/board/api";
import type { CardStateKind } from "@/features/board/lib/board";
import { conversationRule } from "@/features/board/rules/conversation.rule";

function createCard(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "card-1",
    projectId: "project-1",
    title: "Checkout",
    column: "waiting",
    position: 0,
    tmuxSession: "card-card1",
    worktreeSlug: "checkout-card",
    createdAt: 1_000,
    ...overrides,
  };
}

describe("conversationRule.reduceStateToTone", () => {
  it.each<[CardStateKind | null, CardColumn, string]>([
    ["working", "working", "working"],
    ["needs_me", "waiting", "awaiting_user"],
    ["blocked", "waiting", "awaiting_user"],
    ["ready", "waiting", "awaiting_user"],
    ["your_turn", "waiting", "awaiting_user"],
    ["hibernated", "waiting", "dormant"],
    ["paused", "paused", "dormant"],
    ["done", "done", "finished"],
    ["idle", "waiting", "idle"],
    [null, "backlog", "idle"],
  ])("o estado %s do card na coluna %s vira o tom %s", (stateKind, column, tone) => {
    expect(conversationRule.reduceStateToTone(stateKind, column)).toBe(tone);
  });

  it("a conversa concluída que hibernou segue com o tom de concluída, igual ao rótulo dela", () => {
    expect(conversationRule.reduceStateToTone("hibernated", "done")).toBe("finished");
  });

  it.each<[CardStateKind, string]>([
    ["working", "working"],
    ["needs_me", "awaiting_user"],
  ])("a conversa concluída no estado %s mostra o tom %s, do que ainda acontece nela", (stateKind, tone) => {
    expect(conversationRule.reduceStateToTone(stateKind, "done")).toBe(tone);
  });
});

describe("conversationRule.readLastMessageAt", () => {
  it("usa o instante da última fala quando o card tem", () => {
    const card = createCard({ lastMessageAt: 5_000, statusAt: 9_000, humanActiveAt: 9_500 });
    expect(conversationRule.readLastMessageAt(card)).toBe(5_000);
  });

  it.each<[string, Partial<BoardCard>, number]>([
    ["a última digitação de uma pessoa", { humanActiveAt: 7_000, statusAt: 6_000 }, 7_000],
    ["o último aviso de status", { humanActiveAt: 3_000, statusAt: 6_000 }, 6_000],
    ["a criação, no card que ninguém abriu", {}, 1_000],
  ])("no card sem última fala gravada, cai para %s", (_label, stamps, expected) => {
    expect(conversationRule.readLastMessageAt(createCard(stamps))).toBe(expected);
  });

  it.each<[string, Partial<BoardCard>]>([
    ["a hibernação por ociosidade", { hibernatedAt: 90_000 }],
    ["a pausa", { pausedAt: 90_000 }],
    ["a abertura do card", { openedAt: 90_000 }],
  ])("no card sem última fala gravada, %s não conta como fala e a conversa fica na data de criação", (_label, stamps) => {
    expect(conversationRule.readLastMessageAt(createCard(stamps))).toBe(1_000);
  });

  it("no card antigo hibernado, a última digitação continua valendo mais que a hibernação", () => {
    const card = createCard({ humanActiveAt: 7_000, hibernatedAt: 90_000, openedAt: 2_000 });
    expect(conversationRule.readLastMessageAt(card)).toBe(7_000);
  });

  it("não deixa o sinal de vida do servidor (abrir o card) mover a conversa na ordem", () => {
    const card = createCard({ statusAt: 6_000, activityAt: 99_000 });
    expect(conversationRule.readLastMessageAt(card)).toBe(6_000);
  });
});

describe("conversationRule.listConversations", () => {
  const older = createCard({ id: "older", title: "Ajustar frete", lastMessageAt: 2_000 });
  const newer = createCard({ id: "newer", title: "Checkout novo", lastMessageAt: 9_000 });
  const legacy = createCard({ id: "legacy", title: "Card antigo", statusAt: 5_000 });
  const done = createCard({ id: "done", title: "Entregue", column: "done", lastMessageAt: 7_000 });
  const cards = [older, legacy, done, newer];

  it("ordena pela última fala, a mais recente primeiro, misturando card novo e antigo", () => {
    expect(conversationRule.listConversations(cards, "").map((card) => card.id)).toEqual(["newer", "done", "legacy", "older"]);
  });

  it("mantém a ordem estável entre cards com a mesma última fala", () => {
    const first = createCard({ id: "a", lastMessageAt: 4_000, createdAt: 1 });
    const second = createCard({ id: "b", lastMessageAt: 4_000, createdAt: 2 });
    expect(conversationRule.listConversations([second, first], "").map((card) => card.id)).toEqual(["a", "b"]);
    expect(conversationRule.listConversations([first, second], "").map((card) => card.id)).toEqual(["a", "b"]);
  });

  it("busca pelo título sem diferenciar maiúsculas nem acentos", () => {
    const accented = createCard({ id: "accented", title: "Conciliação bancária", lastMessageAt: 1 });
    const found = conversationRule.listConversations([...cards, accented], "  CONCILIACAO ");
    expect(found.map((card) => card.id)).toEqual(["accented"]);
  });

  it("a busca acha a conversa hibernada e a concluída, que ficam em pasta", () => {
    const asleep = createCard({ id: "asleep", title: "Frete dormindo", openedAt: 2_000, hibernatedAt: 3_000, lastMessageAt: 1 });
    const found = conversationRule.listConversations([...cards, asleep], "e");
    expect(found.map((card) => card.id)).toEqual(expect.arrayContaining(["asleep", "done"]));
  });

  it("não altera a lista recebida, que é o cache da consulta", () => {
    const received = [older, newer];
    conversationRule.listConversations(received, "");
    expect(received.map((card) => card.id)).toEqual(["older", "newer"]);
  });
});

describe("conversationRule.readFolder", () => {
  it.each<[string, Partial<BoardCard>, string | null]>([
    ["hibernada", { openedAt: 2_000, hibernatedAt: 3_000 }, "dormant"],
    ["pausada", { column: "paused", openedAt: 2_000, pausedAt: 3_000 }, "dormant"],
    ["concluída", { column: "done", openedAt: 2_000 }, "finished"],
    ["concluída e hibernada", { column: "done", openedAt: 2_000, hibernatedAt: 3_000 }, "finished"],
    ["trabalhando", { column: "working", openedAt: 2_000, status: "working" }, null],
    ["aguardando o usuário", { openedAt: 2_000, status: "waiting" }, null],
    ["bloqueada", { openedAt: 2_000, status: "waiting", declaredState: "blocked" }, null],
    ["pronta", { openedAt: 2_000, status: "waiting", declaredState: "ready" }, null],
    ["aberta e parada", { openedAt: 2_000 }, null],
    ["nunca iniciada", {}, null],
    ["hibernada com pergunta aberta ao usuário", { openedAt: 2_000, hibernatedAt: 3_000, pendingQuestionAt: 2_500 }, null],
    ["concluída que voltou a trabalhar", { column: "done", openedAt: 2_000, status: "working" }, null],
  ])("a conversa %s fica na pasta %s", (_label, stamps, folder) => {
    expect(conversationRule.readFolder(createCard(stamps))).toBe(folder);
  });
});

const FAILED_WAIT = { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1", readyAt: 2, failure: { at: 3, reason: "runner fora do ar" } };
const RUNNING_WAIT = { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1" };
const HIBERNATED = { openedAt: 2_000, hibernatedAt: 3_000 } as const;

function createReview(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
  return { id: "r1", prNumber: 227, phase: "ready", round: 1, ...overrides };
}

describe("conversationRule.requiresPersonAction", () => {
  it.each<[string, Partial<BoardCard>]>([
    ["com a espera por outra conversa que falhou", { waitingFor: FAILED_WAIT }],
    ["com revisão de PR esperando a decisão de uma pessoa", { review: createReview({ phase: "reviewing", pendingQuestions: 1 }) }],
    ["com revisão de PR em impasse", { review: createReview({ phase: "impasse" }) }],
    ["com a verificação do merge reprovada", { review: createReview({ mergeGateState: "failed" }) }],
    ["com o conflito do merge que a IA não resolveu", { review: createReview({ mergeGateState: "conflictFailed" }) }],
    ["com o PR pronto num repositório sem verificação do merge", { review: createReview({ mergeGateState: "noVerifyScript" }) }],
    ["com um dos vários PRs em impasse", { review: createReview(), reviews: [createReview(), createReview({ id: "r2", prNumber: 228, phase: "impasse" })] }],
  ])("a conversa %s pede a ação de uma pessoa", (_label, signals) => {
    expect(conversationRule.requiresPersonAction(createCard({ ...HIBERNATED, ...signals }))).toBe(true);
  });

  it.each<[string, Partial<BoardCard>]>([
    ["sem aviso nenhum", {}],
    ["que ainda espera outra conversa", { waitingFor: RUNNING_WAIT }],
    ["com revisão de PR em rodada das IAs", { review: createReview({ phase: "fixing", round: 2 }) }],
    ["com o PR pronto para merge", { review: createReview() }],
    ["com a verificação do merge rodando", { review: createReview({ mergeGateState: "running" }) }],
    ["com a verificação reprovada que a IA do autor está corrigindo", { review: createReview({ mergeGateState: "fixing" }) }],
    ["com o conflito do merge que a IA do autor está resolvendo", { review: createReview({ mergeGateState: "conflict" }) }],
    ["com a verificação reprovada e a IA do autor trabalhando no PR", { review: createReview({ mergeGateState: "failed", authorWorking: true }) }],
    ["com o PR já mergeado", { review: createReview({ phase: "merged" }) }],
    ["com a revisão cancelada", { review: createReview({ phase: "cancelled", mergeGateState: "failed" }) }],
  ])("a conversa %s não pede a ação de ninguém", (_label, signals) => {
    expect(conversationRule.requiresPersonAction(createCard({ ...HIBERNATED, ...signals }))).toBe(false);
  });
});

describe("conversationRule.readMarker", () => {
  it.each<[string, Partial<BoardCard>]>([
    ["hibernada", HIBERNATED],
    ["pausada", { column: "paused", openedAt: 2_000, pausedAt: 3_000 }],
    ["concluída", { column: "done", openedAt: 2_000 }],
  ])("a conversa %s com aviso que pede ação sai da pasta e ganha o marcador de aguardando você", (_label, stamps) => {
    const card = createCard({ ...stamps, waitingFor: FAILED_WAIT });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "awaiting_user", labelKey: "conversations.state.awaitingUser" });
    expect(conversationRule.readFolder(card)).toBeNull();
  });

  it("a conversa hibernada com aviso que não pede ação continua na pasta, com o marcador de hibernada", () => {
    const card = createCard({ ...HIBERNATED, waitingFor: RUNNING_WAIT, review: createReview({ phase: "fixing" }) });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "dormant", labelKey: "conversations.state.hibernated" });
    expect(conversationRule.readFolder(card)).toBe("dormant");
  });

  it.each<[string, Partial<BoardCard>]>([
    ["com a revisão de PR na vez do revisor", { review: createReview({ phase: "reviewing" }) }],
    ["com a revisão de PR na vez da correção", { review: createReview({ phase: "fixing", round: 2 }) }],
    ["com a verificação do merge rodando", { review: createReview({ mergeGateState: "running" }) }],
    ["com a verificação reprovada que a IA do autor está corrigindo", { review: createReview({ mergeGateState: "fixing" }) }],
    ["com o conflito do merge que a IA do autor está resolvendo", { review: createReview({ mergeGateState: "conflict" }) }],
    ["com um PR em revisão e outro já mergeado", { review: createReview({ phase: "merged" }), reviews: [createReview({ phase: "merged" }), createReview({ id: "r2", prNumber: 228, phase: "reviewing" })] }],
    ["com a verificação reprovada e a IA do autor trabalhando no PR", { review: createReview({ mergeGateState: "failed", authorWorking: true }) }],
  ])("a conversa que devolveu a vez %s ganha o marcador de trabalhando", (_label, signals) => {
    const card = createCard({ openedAt: 2_000, status: "waiting", ...signals });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "working", labelKey: "conversations.state.working" });
  });

  it("a conversa aberta e parada com a revisão de PR rodando ganha o marcador de trabalhando", () => {
    const card = createCard({ openedAt: 2_000, review: createReview({ phase: "reviewing" }) });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "working", labelKey: "conversations.state.working" });
  });

  it.each<[string, Partial<BoardCard>]>([
    ["a revisão de PR esperando a decisão de uma pessoa", { review: createReview({ phase: "reviewing", pendingQuestions: 1 }) }],
    ["a revisão de PR em impasse", { review: createReview({ phase: "impasse" }) }],
    ["o PR pronto para merge", { review: createReview() }],
    ["a revisão de PR rodando e a espera por outra conversa que falhou", { waitingFor: FAILED_WAIT, review: createReview({ phase: "reviewing" }) }],
    ["um PR em revisão e outro pronto para merge", { review: createReview(), reviews: [createReview(), createReview({ id: "r2", prNumber: 228, phase: "reviewing" })] }],
    ["a verificação do merge reprovada", { review: createReview({ mergeGateState: "failed" }) }],
    ["o PR pronto num repositório sem verificação do merge", { review: createReview({ mergeGateState: "noVerifyScript" }) }],
    ["um PR em revisão e outro em impasse", { review: createReview({ phase: "reviewing" }), reviews: [createReview({ phase: "reviewing" }), createReview({ id: "r2", prNumber: 228, phase: "impasse" })] }],
    ["a revisão de PR rodando e uma pergunta aberta ao usuário", { pendingQuestionAt: 2_500, review: createReview({ phase: "reviewing" }) }],
    ["a revisão de PR rodando e o agente declarando que precisa do usuário", { declaredState: "needs_me", review: createReview({ phase: "reviewing" }) }],
    ["a revisão de PR rodando e o agente declarando que está bloqueado", { declaredState: "blocked", review: createReview({ phase: "fixing" }) }],
  ])("a conversa que devolveu a vez com %s continua aguardando você", (_label, signals) => {
    const card = createCard({ openedAt: 2_000, status: "waiting", ...signals });
    expect(conversationRule.readMarker(card).tone).toBe("awaiting_user");
  });

  it.each<[string, Partial<BoardCard>]>([
    ["com a IA trabalhando", { column: "working", status: "working" }],
    ["com a IA devolvendo a vez", { status: "waiting" }],
    ["com uma pergunta aberta ao usuário", { status: "waiting", pendingQuestionAt: 2_500 }],
    ["aberta e parada", {}],
  ])("a conversa em chamada de voz %s ganha o marcador de chamada a chamada toda", (_label, signals) => {
    const card = createCard({ openedAt: 2_000, voiceCallAt: 2_100, ...signals });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "in_call", labelKey: "conversations.state.inCall" });
  });

  it("a conversa em chamada de voz fica entre as ativas, fora das pastas", () => {
    const card = createCard({ openedAt: 2_000, status: "waiting", voiceCallAt: 2_100 });
    expect(conversationRule.readFolder(card)).toBeNull();
  });

  it("a conversa que está trabalhando mantém o marcador de trabalhando mesmo com aviso que pede ação", () => {
    const card = createCard({ column: "working", openedAt: 2_000, status: "working", review: createReview({ mergeGateState: "failed" }) });
    expect(conversationRule.readMarker(card)).toEqual({ tone: "working", labelKey: "conversations.state.working" });
  });
});

describe("conversationRule.groupConversations", () => {
  const busy = createCard({ id: "busy", column: "working", openedAt: 2_000, status: "working" });
  const asleep = createCard({ id: "asleep", openedAt: 2_000, hibernatedAt: 3_000 });
  const paused = createCard({ id: "paused", column: "paused", openedAt: 2_000, pausedAt: 3_000 });
  const done = createCard({ id: "done", column: "done", openedAt: 2_000 });

  it("separa as ativas das duas pastas, mantendo em cada grupo a ordem recebida", () => {
    const groups = conversationRule.groupConversations([paused, done, busy, asleep]);
    expect(groups.active.map((card) => card.id)).toEqual(["busy"]);
    expect(groups.dormant.map((card) => card.id)).toEqual(["paused", "asleep"]);
    expect(groups.finished.map((card) => card.id)).toEqual(["done"]);
  });

  it("sem conversa hibernada nem concluída, as pastas ficam vazias", () => {
    const groups = conversationRule.groupConversations([busy]);
    expect(groups.dormant).toEqual([]);
    expect(groups.finished).toEqual([]);
  });
});

describe("conversationRule.readStateLabelKey", () => {
  it.each<[CardStateKind | null, string]>([
    ["working", "conversations.state.working"],
    ["needs_me", "conversations.state.awaitingUser"],
    ["your_turn", "conversations.state.awaitingUser"],
    ["blocked", "conversations.state.blocked"],
    ["ready", "conversations.state.ready"],
    ["done", "conversations.state.done"],
    ["paused", "conversations.state.paused"],
    ["hibernated", "conversations.state.hibernated"],
    ["idle", "conversations.state.open"],
    [null, "conversations.state.notStarted"],
  ])("o estado %s de um card em andamento usa o rótulo %s", (stateKind, labelKey) => {
    expect(conversationRule.readStateLabelKey(stateKind, "waiting")).toBe(labelKey);
  });

  it.each<CardStateKind | null>(["hibernated", "idle", "paused", "done", null])(
    "o card concluído parado no estado %s continua dizendo concluída",
    (stateKind) => {
      expect(conversationRule.readStateLabelKey(stateKind, "done")).toBe("conversations.state.done");
    },
  );

  it.each<[CardStateKind, string]>([
    ["working", "conversations.state.working"],
    ["needs_me", "conversations.state.awaitingUser"],
  ])("o card concluído que voltou ao estado %s diz o estado vivo, %s", (stateKind, labelKey) => {
    expect(conversationRule.readStateLabelKey(stateKind, "done")).toBe(labelKey);
  });
});

describe("conversationRule.isPausePending", () => {
  it("o card movido para pausado com a sessão ainda viva está pausando", () => {
    expect(conversationRule.isPausePending(createCard({ column: "paused", openedAt: 2_000 }))).toBe(true);
  });

  it.each<[string, Partial<BoardCard>]>([
    ["já pausado de fato", { column: "paused", openedAt: 2_000, pausedAt: 3_000 }],
    ["pausado sem nunca ter sido aberto", { column: "paused" }],
    ["em andamento", { column: "working", openedAt: 2_000 }],
  ])("o card %s não está pausando", (_label, stamps) => {
    expect(conversationRule.isPausePending(createCard(stamps))).toBe(false);
  });
});

describe("conversationRule.isRestartPending", () => {
  it("o card marcado para reiniciar no fim do turno está atualizando", () => {
    expect(conversationRule.isRestartPending(createCard({ column: "working", openedAt: 2_000, restartPendingAt: 4_000 }))).toBe(true);
  });

  it.each<[string, Partial<BoardCard>]>([
    ["sem reinício marcado", { column: "working", openedAt: 2_000 }],
    ["com reinício marcado mas já pausado", { column: "paused", openedAt: 2_000, pausedAt: 3_000, restartPendingAt: 4_000 }],
    ["com reinício marcado mas pausando, porque a pausa vence", { column: "paused", openedAt: 2_000, restartPendingAt: 4_000 }],
  ])("o card %s não está atualizando", (_label, stamps) => {
    expect(conversationRule.isRestartPending(createCard(stamps))).toBe(false);
  });
});
