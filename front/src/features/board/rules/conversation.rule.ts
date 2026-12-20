import type { CardColumn } from "@/api/types";
import type { BoardCard } from "@/features/board/api";
import type { CardStateKind } from "@/features/board/lib/board";

export type ConversationTone = "awaiting_user" | "working" | "idle";

export interface ConversationFilter {
  search: string;
  hideDone: boolean;
}

export interface ConversationContext {
  purgeLabel?: string;
  agentSummary?: string;
  projectName?: string;
  branch?: string;
}

const COMBINING_MARKS = /[\u0300-\u036f]/g;

export const conversationRule = {
  reduceStateToTone(stateKind: CardStateKind | null): ConversationTone {
    switch (stateKind) {
      case "working":
        return "working";
      case "needs_me":
      case "blocked":
      case "ready":
      case "your_turn":
        return "awaiting_user";
      case "done":
      case "paused":
      case "hibernated":
      case "idle":
      case null:
        return "idle";
    }
  },

  readStateLabelKey(stateKind: CardStateKind | null, column: CardColumn): string {
    if (stateKind === "working") return "conversations.state.working";
    if (stateKind === "blocked") return "conversations.state.blocked";
    if (stateKind === "ready") return "conversations.state.ready";
    if (stateKind === "needs_me" || stateKind === "your_turn") return "conversations.state.awaitingUser";
    if (column === "done") return "conversations.state.done";
    switch (stateKind) {
      case "done":
        return "conversations.state.done";
      case "paused":
        return "conversations.state.paused";
      case "hibernated":
        return "conversations.state.hibernated";
      case "idle":
        return "conversations.state.open";
      case null:
        return "conversations.state.notStarted";
    }
  },

  readLastMessageAt(card: BoardCard): number {
    if (card.lastMessageAt !== undefined) return card.lastMessageAt;
    const lastSignOfSpeech = Math.max(card.humanActiveAt ?? 0, card.statusAt ?? 0);
    return lastSignOfSpeech > 0 ? lastSignOfSpeech : card.createdAt;
  },

  isPausePending(card: Pick<BoardCard, "column" | "openedAt" | "pausedAt">): boolean {
    return card.column === "paused" && Boolean(card.openedAt) && !card.pausedAt;
  },

  isRestartPending(card: Pick<BoardCard, "column" | "openedAt" | "pausedAt" | "restartPendingAt">): boolean {
    return Boolean(card.restartPendingAt) && !card.pausedAt && !conversationRule.isPausePending(card);
  },

  chooseContextLine(context: ConversationContext): string | undefined {
    if (context.purgeLabel) return context.purgeLabel;
    if (context.agentSummary) return context.agentSummary;
    if (context.projectName) return context.projectName;
    return context.branch;
  },

  normalizeSearchText(text: string): string {
    return text.normalize("NFD").replace(COMBINING_MARKS, "").trim().toLocaleLowerCase();
  },

  listConversations(cards: BoardCard[], filter: ConversationFilter): BoardCard[] {
    const searchedText = conversationRule.normalizeSearchText(filter.search);
    const visibleCards = cards.filter(
      (card) =>
        !(filter.hideDone && card.column === "done") &&
        conversationRule.normalizeSearchText(card.title).includes(searchedText),
    );
    const stampedCards = visibleCards.map((card) => ({ card, lastMessageAt: conversationRule.readLastMessageAt(card) }));
    const newestFirst = [...stampedCards].sort(
      (first, second) =>
        second.lastMessageAt - first.lastMessageAt ||
        first.card.createdAt - second.card.createdAt ||
        first.card.id.localeCompare(second.card.id),
    );
    return newestFirst.map((stamped) => stamped.card);
  },
};
