import { describe, expect, it } from "vitest";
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
  it.each<[CardStateKind | null, string]>([
    ["working", "working"],
    ["needs_me", "awaiting_user"],
    ["blocked", "awaiting_user"],
    ["ready", "awaiting_user"],
    ["your_turn", "awaiting_user"],
    ["done", "idle"],
    ["paused", "idle"],
    ["hibernated", "idle"],
    ["idle", "idle"],
    [null, "idle"],
  ])("o estado %s do card vira a cor %s", (stateKind, tone) => {
    expect(conversationRule.reduceStateToTone(stateKind)).toBe(tone);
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
  const everything = { search: "", hideDone: false };

  it("ordena pela última fala, a mais recente primeiro, misturando card novo e antigo", () => {
    expect(conversationRule.listConversations(cards, everything).map((card) => card.id)).toEqual(["newer", "done", "legacy", "older"]);
  });

  it("mantém a ordem estável entre cards com a mesma última fala", () => {
    const first = createCard({ id: "a", lastMessageAt: 4_000, createdAt: 1 });
    const second = createCard({ id: "b", lastMessageAt: 4_000, createdAt: 2 });
    expect(conversationRule.listConversations([second, first], everything).map((card) => card.id)).toEqual(["a", "b"]);
    expect(conversationRule.listConversations([first, second], everything).map((card) => card.id)).toEqual(["a", "b"]);
  });

  it("oculta os concluídos quando o filtro está ligado", () => {
    expect(conversationRule.listConversations(cards, { search: "", hideDone: true }).map((card) => card.id)).toEqual(["newer", "legacy", "older"]);
  });

  it("busca pelo título sem diferenciar maiúsculas nem acentos", () => {
    const accented = createCard({ id: "accented", title: "Conciliação bancária", lastMessageAt: 1 });
    const found = conversationRule.listConversations([...cards, accented], { search: "  CONCILIACAO ", hideDone: false });
    expect(found.map((card) => card.id)).toEqual(["accented"]);
  });

  it("não altera a lista recebida, que é o cache da consulta", () => {
    const received = [older, newer];
    conversationRule.listConversations(received, everything);
    expect(received.map((card) => card.id)).toEqual(["older", "newer"]);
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

describe("conversationRule.chooseContextLine", () => {
  const everything = { purgeLabel: "Excluído em 3 h", agentSummary: "PR aberto", projectName: "Loja", branch: "card/checkout" };

  it.each([
    ["o aviso de exclusão do card concluído vem antes de tudo", everything, "Excluído em 3 h"],
    ["o resumo do agente vem antes do projeto", { ...everything, purgeLabel: undefined }, "PR aberto"],
    ["o nome do projeto aparece quando a lista mistura projetos", { projectName: "Loja", branch: "card/checkout" }, "Loja"],
    ["a branch aparece dentro de um projeto só", { branch: "card/checkout" }, "card/checkout"],
    ["sem nada a dizer, a linha não existe", {}, undefined],
  ])("%s", (_label, context, expected) => {
    expect(conversationRule.chooseContextLine(context)).toBe(expected);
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
