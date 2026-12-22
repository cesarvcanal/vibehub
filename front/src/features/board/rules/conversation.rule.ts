import type { CardColumn, ReviewSummary } from "@/api/types";
import type { BoardCard } from "@/features/board/api";
import { cardState, type CardStateKind } from "@/features/board/lib/board";
import { cardWaitPhase } from "@/features/board/lib/cardWait";
import { awaitingDecision, reviewIsOpen, reviewIsWorking, reviewWaitsOnPerson, visiblePrs } from "@/features/board/lib/review";
import { donePurgeAt, purgeCountdown } from "@/features/board/lib/doneRetention";
import type { Translate } from "@/i18n";

export type ConversationTone = "in_call" | "awaiting_user" | "working" | "dormant" | "finished" | "idle";

export type ConversationFolderKind = "dormant" | "finished";

export interface ConversationGroups {
  active: BoardCard[];
  dormant: BoardCard[];
  finished: BoardCard[];
}

export interface ConversationMarker {
  tone: ConversationTone;
  labelKey: string;
}

export interface ConversationPurgeDeadline {
  purgeAt: number;
  label: string;
}

const COMBINING_MARKS = /[\u0300-\u036f]/g;

const PURGE_UNIT_KEY = {
  minutes: "card.purgeMinutes",
  hours: "card.purgeHours",
  days: "card.purgeDays",
} as const;

export const conversationRule = {
  reduceStateToTone(stateKind: CardStateKind | null, column: CardColumn): ConversationTone {
    if (stateKind === "working") return "working";
    if (stateKind === "needs_me" || stateKind === "blocked" || stateKind === "ready" || stateKind === "your_turn") {
      return "awaiting_user";
    }
    if (column === "done") return "finished";
    switch (stateKind) {
      case "done":
        return "finished";
      case "paused":
      case "hibernated":
        return "dormant";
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

  readPurgeDeadline(
    card: BoardCard,
    doneRetentionDays: number | undefined,
    now: number,
    translate: Translate,
  ): ConversationPurgeDeadline | null {
    const state = cardState(card);
    const isAtRest = conversationRule.reduceStateToTone(state ? state.kind : null, card.column) === "finished";
    const purgeAt = isAtRest ? donePurgeAt(card, doneRetentionDays) : null;
    if (purgeAt === null) return null;
    const timeUntilPurge = purgeCountdown(purgeAt, now);
    const label =
      timeUntilPurge.unit === "now"
        ? translate("card.purgeSoon")
        : translate("card.purgeIn", { time: translate(PURGE_UNIT_KEY[timeUntilPurge.unit], { n: timeUntilPurge.value }) });
    return { purgeAt, label };
  },

  normalizeSearchText(text: string): string {
    return text.normalize("NFD").replace(COMBINING_MARKS, "").trim().toLocaleLowerCase();
  },

  requiresPersonAction(card: BoardCard): boolean {
    const waitFailed = card.waitingFor !== undefined && cardWaitPhase(card.waitingFor, card) === "failed";
    return waitFailed || conversationRule.listFollowedReviews(card).some(reviewWaitsOnPerson);
  },

  listFollowedReviews(card: BoardCard): ReviewSummary[] {
    return [...(card.review ? [card.review] : []), ...(card.reviews ?? [])];
  },

  isReviewRunning(review: ReviewSummary): boolean {
    const isAiRound = reviewIsWorking(review.phase) && !awaitingDecision(review);
    const isMergeGateMoving = review.phase === "ready" && review.mergeGateState !== undefined && !reviewWaitsOnPerson(review);
    return isAiRound || isMergeGateMoving;
  },

  areOpenReviewsRunning(card: BoardCard): boolean {
    const openReviews = conversationRule.listFollowedReviews(card).filter((review) => reviewIsOpen(review.phase));
    return openReviews.length > 0 && openReviews.every(conversationRule.isReviewRunning);
  },

  readReviewWithoutPrBlock(card: BoardCard): ReviewSummary | null {
    const review = card.review;
    if (!review || review.phase === "cancelled") return null;
    return visiblePrs(card).some((pr) => pr.number === review.prNumber) ? null : review;
  },

  readMarker(card: BoardCard): ConversationMarker {
    const state = cardState(card);
    if (state?.inCall) return { tone: "in_call", labelKey: "conversations.state.inCall" };
    const stateKind = state ? state.kind : null;
    const tone = conversationRule.reduceStateToTone(stateKind, card.column);
    const isFiled = tone === "dormant" || tone === "finished";
    if (isFiled && conversationRule.requiresPersonAction(card)) {
      return { tone: "awaiting_user", labelKey: "conversations.state.awaitingUser" };
    }
    const isTurnHandedBack = stateKind === "your_turn" || stateKind === "idle";
    if (isTurnHandedBack && conversationRule.areOpenReviewsRunning(card) && !conversationRule.requiresPersonAction(card)) {
      return { tone: "working", labelKey: "conversations.state.working" };
    }
    return { tone, labelKey: conversationRule.readStateLabelKey(stateKind, card.column) };
  },

  readFolder(card: BoardCard): ConversationFolderKind | null {
    const { tone } = conversationRule.readMarker(card);
    return tone === "dormant" || tone === "finished" ? tone : null;
  },

  groupConversations(cards: BoardCard[]): ConversationGroups {
    const folderByCardId = new Map(cards.map((card) => [card.id, conversationRule.readFolder(card)]));
    return {
      active: cards.filter((card) => folderByCardId.get(card.id) === null),
      dormant: cards.filter((card) => folderByCardId.get(card.id) === "dormant"),
      finished: cards.filter((card) => folderByCardId.get(card.id) === "finished"),
    };
  },

  listConversations(cards: BoardCard[], search: string): BoardCard[] {
    const searchedText = conversationRule.normalizeSearchText(search);
    const matchingCards = cards.filter((card) => conversationRule.normalizeSearchText(card.title).includes(searchedText));
    const stampedCards = matchingCards.map((card) => ({ card, lastMessageAt: conversationRule.readLastMessageAt(card) }));
    const newestFirst = [...stampedCards].sort(
      (first, second) =>
        second.lastMessageAt - first.lastMessageAt ||
        first.card.createdAt - second.card.createdAt ||
        first.card.id.localeCompare(second.card.id),
    );
    return newestFirst.map((stamped) => stamped.card);
  },
};
