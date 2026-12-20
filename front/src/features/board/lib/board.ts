import type { CardColumn, DeclaredState } from "@/api/types";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { t } from "@/i18n";

/**
 * The kanban's pure logic — grouping, ordering, the status dot and the deep link. No React, no
 * network: given the same board, these always answer the same thing, which is why they carry the
 * rules the UI must not get wrong.
 *
 * The mirrored columns (`waiting`, `working`) are written by the SERVER from what the Claude hooks
 * report inside the runner. `backlog`, `paused` and `done` only ever move because a human moved
 * them, and finishing a card is always manual. Nothing here ever infers a column from a status:
 * the front-end renders the board the server describes.
 */

/**
 * Last time anything happened on the card's CONVERSATION, as close as the stamps we have allow:
 * the last hook report (`statusAt`), the first open, the moment it was parked or went cold
 * (`pausedAt`/`hibernatedAt` — the session died right after the last exchange, so they are the
 * best stand-in once the dot's stamp is cleared), and creation itself, so a card that was just
 * written down counts as touched NOW rather than never.
 */
export function lastActivity(card: BoardCard): number {
  return Math.max(
    card.statusAt ?? 0,
    card.openedAt ?? 0,
    card.pausedAt ?? 0,
    card.hibernatedAt ?? 0,
    card.createdAt ?? 0,
  );
}

/** Free position at the END of a column — dropping a card into a column puts it last. */
export function nextPosition(cards: BoardCard[], column: CardColumn): number {
  const inColumn = cards.filter((c) => c.column === column);
  if (inColumn.length === 0) return 0;
  return Math.max(...inColumn.map((c) => c.position ?? 0)) + 1;
}

/**
 * Sidebar order of the projects: by `position`, falling back to creation for a project written
 * before the field existed. The single source of order — the board and the terminal view share it.
 */
export function sortProjects(projects: BoardProject[]): BoardProject[] {
  return [...projects].sort((a, b) => {
    const ap = Number.isFinite(a.position) ? (a.position as number) : Number.POSITIVE_INFINITY;
    const bp = Number.isFinite(b.position) ? (b.position as number) : Number.POSITIVE_INFINITY;
    return ap - bp || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  });
}

/**
 * Moves a project to `toIndex` and renumbers 0..n-1, so the optimistic list matches what the
 * server will send back. Does not mutate the input (it is a query cache).
 */
export function moveProjectLocal(projects: BoardProject[], id: string, toIndex: number): BoardProject[] {
  const ordered = sortProjects(projects);
  const from = ordered.findIndex((p) => p.id === id);
  if (from === -1) return projects;
  const [moved] = ordered.splice(from, 1);
  if (!moved) return projects;
  const at = Math.max(0, Math.min(Math.trunc(toIndex), ordered.length));
  ordered.splice(at, 0, moved);
  return ordered.map((p, i) => ({ ...p, position: i }));
}

/**
 * Where a card stands, in ONE word — the icon every place in the app draws for it (sidebar, recent
 * list, kanban tile, terminal header). It folds together the four signals that used to be read
 * separately and disagreed with each other: the runner hook (`status`), the agent's own report
 * (`declaredState`), the column the user filed it under, and whether a session is behind it at all.
 *
 *  - `working`    — the hook says Claude is in a turn right now. The only state that moves.
 *                   Except when that turn is STOPPED on the person (`awaitingDecisionAt`: a question
 *                   or permission card of the native chat is open) — then it is `needs_me`.
 *                   The same once the turn is OVER and its last words are a question to the person
 *                   (`pendingQuestionAt`, the chat's "Decisões pendentes" tray) — even on a cold session.
 *  - `done`       — filed under Done by the user.
 *  - `paused`     — parked by the user; the session is gone.
 *  - `hibernated` — the session went cold on its own.
 *  - `needs_me` / `blocked` / `ready` — the agent's own word, once its turn is over.
 *  - `your_turn`  — the turn ended and the agent said nothing about it: neutral, not an alarm.
 *  - `idle`       — a live session that has not reported anything yet (just opened/restarted).
 *
 * Amber/red are reserved for the two states that really ask something of you.
 */
export type CardStateKind =
  | "working"
  | "done"
  | "paused"
  | "hibernated"
  | "needs_me"
  | "blocked"
  | "ready"
  | "your_turn"
  | "idle";

export interface CardState {
  kind: CardStateKind;
  /** Label in the active language — tooltip and accessible name. */
  label: string;
  /** The one-line summary the agent reported, when the state came from it. */
  summary?: string;
  inCall?: true;
}

const DECLARED_KIND: Partial<Record<DeclaredState, CardStateKind>> = {
  needs_me: "needs_me",
  blocked: "blocked",
  ready: "ready",
};

/**
 * The state of a card, or null for one that was never opened (a backlog note has no state to show).
 * Order matters: a hibernated session first (nothing is running behind it), then a running turn —
 * a pending pause keeps working until the turn ends — then the user's own filing (done/paused),
 * then the agent's report, then the raw hook.
 * PURE (given the language).
 */
export function cardState(
  card: Pick<
    BoardCard,
    | "status"
    | "hibernatedAt"
    | "pausedAt"
    | "column"
    | "openedAt"
    | "declaredState"
    | "declaredSummary"
    | "awaitingDecisionAt"
    | "pendingQuestionAt"
    | "voiceCallAt"
  >,
): CardState | null {
  const inCall = Boolean(card.voiceCallAt);
  const make = (kind: CardStateKind, summary?: string): CardState => {
    const kindLabel = t(`status.${kind}`);
    return {
      kind,
      label: inCall ? t("status.inCall", { state: kindLabel }) : kindLabel,
      ...(summary ? { summary } : {}),
      ...(inCall ? { inCall: true as const } : {}),
    };
  };
  // The conversation STOPPED on a question to the person — what the chat's pending-decisions tray
  // lists. It waits on them whether or not a process is still warm behind it; only their own filing
  // (done, paused) outranks it. The neutral "your turn" circle there read as "nothing to decide"
  // (production, 2026-10-27).
  const hasOpenQuestion = !!card.pendingQuestionAt || !!card.awaitingDecisionAt;
  const asks = hasOpenQuestion && card.status !== "working" && card.column !== "done" && !card.pausedAt;
  // No process behind it: a spinner over a dead session would be a lie, whatever the last hook said.
  if (card.hibernatedAt) return make(asks ? "needs_me" : "hibernated");
  // The turn is technically open, but it is blocked on the person (a question/permission card of
  // the native chat): a spinner here read as "Claude is on it" and nobody went to decide.
  if (card.status === "working") return make(card.awaitingDecisionAt ? "needs_me" : "working");
  if (card.column === "done") return make("done");
  if (card.pausedAt) return make("paused");
  const declared = card.declaredState ? DECLARED_KIND[card.declaredState] : undefined;
  // The agent's own "blocked"/"needs me" says the same thing with its summary — that one stays.
  if (asks && declared !== "blocked" && declared !== "needs_me") return make("needs_me");
  if (declared) return make(declared, card.declaredSummary?.trim() || undefined);
  if (card.status === "waiting") return make("your_turn");
  if (card.openedAt) return make("idle");
  return null;
}

/** Tooltip text: the label, and the agent's summary under it when there is one. */
export function cardStateTitle(state: CardState): string {
  return state.summary ? `${state.label}\n${state.summary}` : state.label;
}

/**
 * Selected-row accent: a hairline down the left edge and a whisper of tint. Used by the selected
 * project, the card that is open and the recent list, so "this is the one" always looks the same.
 */
export const SELECTED_ROW =
  "relative bg-primary/[0.06] before:absolute before:inset-y-1 before:left-0 before:z-10 before:w-[3px] before:rounded-r-full before:bg-primary/70 before:content-['']";

/* ------------------------------------------------------------- deep links */

/**
 * Where the board is pointing.
 *
 * NO project is a destination, not an accident: it is the aggregated board across every project.
 * That is what makes the sidebar's second click meaningful — clicking the selected project again
 * deselects it and you are looking at every agent at once, which is the question you actually have
 * ("who needs me"), not "which of my projects has someone who needs me".
 */
export interface BoardLocation {
  projectId: string | null;
  cardId: string | null;
}

export const PROJECT_PARAM = "project";
export const CARD_PARAM = "card";
/**
 * `?review=1` rides along a card link to say "open it with the PR review's panel". It is a request,
 * not part of the location: the card view reads it ONCE and takes it off the URL (see
 * `wantsReviewPanel` / `withoutReviewFlag`), so the panel can still be closed afterwards.
 */
export const REVIEW_PARAM = "review";

/**
 * Reads the location out of the URL's query string. It lives in the URL — not in component state —
 * so a refresh, a second tab or a pasted link all land in exactly the same place, including inside
 * a card's terminal.
 */
export function readLocation(params: URLSearchParams): BoardLocation {
  const projectId = params.get(PROJECT_PARAM)?.trim() || null;
  const cardId = params.get(CARD_PARAM)?.trim() || null;
  // A card without a project is not addressable: the terminal view needs both.
  if (!projectId) return { projectId: null, cardId: null };
  return { projectId, cardId };
}

/** The query string for a location. Empty values are dropped rather than written as blanks. */
export function writeLocation(location: BoardLocation): URLSearchParams {
  const params = new URLSearchParams();
  if (location.projectId) params.set(PROJECT_PARAM, location.projectId);
  if (location.projectId && location.cardId) params.set(CARD_PARAM, location.cardId);
  return params;
}

/** True when the two locations point at the same thing — used to avoid pointless history entries. */
export function sameLocation(a: BoardLocation, b: BoardLocation): boolean {
  return a.projectId === b.projectId && a.cardId === b.cardId;
}

/**
 * The href of a location, relative to the current path.
 *
 * Every card on the board and every card row in the sidebar is a REAL link built from this, so the
 * browser's own habits keep working: middle-click and Cmd/Ctrl/Shift-click open the card in another
 * tab, hovering shows where it goes, and "copy link address" produces something that can be pasted.
 * A plain left click is still intercepted (see `isNewTabClick`) and handled by the router.
 */
export function locationHref(location: BoardLocation): string {
  const query = writeLocation(location).toString();
  return query ? `?${query}` : "?";
}

/** Shorthand for the two ids a card link always carries; `review` also asks for the review's panel. */
export function cardHref(projectId: string, cardId: string, options: { review?: boolean } = {}): string {
  const query = writeLocation({ projectId, cardId });
  if (options.review) query.set(REVIEW_PARAM, "1");
  return `?${query.toString()}`;
}

/** Does the URL ask for the review panel of THIS card? (A card without a project is not addressable.) */
export function wantsReviewPanel(params: URLSearchParams, cardId: string): boolean {
  const { projectId, cardId: named } = readLocation(params);
  return Boolean(projectId) && named === cardId && params.get(REVIEW_PARAM) === "1";
}

/** The same query with the review flag taken off — a copy, the router's own params are not touched. */
export function withoutReviewFlag(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete(REVIEW_PARAM);
  return next;
}

/**
 * The href of a project (no card). Same shape as `cardHref`, so a project row is a REAL link:
 * middle-click and Cmd/Ctrl/Shift-click open it in another tab, and a plain click is intercepted.
 */
export function projectHref(projectId: string): string {
  return locationHref({ projectId, cardId: null });
}
