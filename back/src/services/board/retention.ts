import * as registry from "./registry.js";
import type { Card } from "./registry.js";
import { purgeCard } from "./purge.js";
import { lastActivityAt as lastSessionActivityAt } from "./workspace.js";
import { logger } from "../../utils/logger.js";

/**
 * THE DONE-CARD RETENTION — a card does not live in `done` forever.
 *
 * The problem it closes: `done` is the column nobody cleans. Cards pile up there by the dozen,
 * each one still holding, in the runner, a worktree, a `card/<slug>` branch, a Claude Code
 * transcript, a browser profile, a GitHub token and the images attached to it, plus its
 * conversation under the data dir. The board becomes unreadable (128 cards in `done` the day this
 * dropped from 180 days to one) and the runner's disk grows with a worktree per finished card.
 *
 * So after {@link DONE_RETENTION_DAYS} of TOTAL SILENCE in `done` the card is PURGED — the same
 * purge as the delete button (services/board/purge.ts), not a hide: processes killed, card off the
 * board, bytes erased on both sides.
 *
 * What makes this safe enough to run unattended:
 *  - **Only `done`.** Every other column is invisible to the sweep, however old the card is.
 *    A card reaches `done` because a person moved it — or because a maestro agent did
 *    (`vibehub_move_cards`, mcp/cardMove.ts) — never on its own.
 *  - **Silence, not just the move.** The clock is the card's LAST SIGN OF LIFE
 *    ({@link lastActivityAt}) — the move to done, a rename, a status the hooks reported, a human
 *    typing in the terminal, an open or a maestro instruction. Touch a finished card and it gets
 *    another day.
 *  - **One day.** `done` means delivered: the work is on GitHub (pushed, PR'd, merged) and the
 *    card is only holding the runner's copy of it. A day is enough to notice a card was moved to
 *    `done` by mistake — and every done card shows a countdown, so nobody is surprised.
 *  - **A cap per pass** ({@link DONE_SWEEP_MAX}), oldest first, and what was left over is LOGGED:
 *    a backlog is trimmed over a few HOURS (20 per hourly pass) instead of in one silent burst.
 *  - **Re-judged per card:** the list is read once per pass, but each card is re-read right
 *    before its purge, so one rescued mid-pass (the countdown invites exactly that) survives.
 *  - **An off switch:** retention `0` disables the sweep entirely.
 */

/** How long a card may sit in `done`, untouched, before it is purged. */
export const DONE_RETENTION_DAYS = 1;

/**
 * How often the sweep runs. HOURLY, because the retention is a day: a daily pass would let a card
 * live up to two, and the countdown on the card would lie by up to a day.
 */
export const DONE_SWEEP_INTERVAL_MS = 60 * 60_000;

/** Ceiling on one pass — a backlog of finished cards is collected over a few days, not at once. */
export const DONE_SWEEP_MAX = 20;

const DAY_MS = 24 * 60 * 60_000;

/** The stamps that prove somebody still cares about a card. */
type ActivityStamps = Pick<
  Card,
  "doneAt" | "updatedAt" | "statusAt" | "humanActiveAt" | "openedAt" | "activityAt"
>;

/**
 * The card's LAST SIGN OF LIFE (epoch ms): the newest of the stamps anything writes on it. A card
 * finished before `doneAt` existed falls back to `updatedAt`, which is what the move to `done`
 * wrote back then. PURE.
 *
 * Built ON TOP of the idle sweep's clock ({@link lastSessionActivityAt}), never beside it: this
 * one used to keep its own list and missed `activityAt` — the only stamp a reopen or a maestro/
 * ChatGPT instruction moves on a done card (`openedAt` never re-stamps; with no hook reaching the
 * back and nobody typing, nothing else moves) — so a card back in use was purged a day after
 * being finished (#265). It is a SUPERSET on purpose, not the same function: `doneAt` and
 * `updatedAt` (a rename, the move to done) mean "somebody cares about this card", which is what
 * guards a deletion; for hibernation they mean nothing, since a board edit does not warm a session.
 */
export function lastActivityAt(card: ActivityStamps): number {
  return Math.max(card.doneAt ?? 0, card.updatedAt ?? 0, lastSessionActivityAt(card));
}

/**
 * The cards the sweep is allowed to delete: in `done`, and silent for at least `retentionDays`.
 * OLDEST FIRST, so a capped pass always takes the worst offenders. `retentionDays <= 0` is the off
 * switch and returns nothing. PURE — the whole safety of the feature is in here, which is why it
 * does no I/O and is tested directly.
 */
export function expiredDoneCards(
  cards: readonly Card[],
  opts: { now?: number; retentionDays?: number } = {},
): Card[] {
  const retentionDays = opts.retentionDays ?? DONE_RETENTION_DAYS;
  if (!(retentionDays > 0)) return [];
  const now = opts.now ?? Date.now();
  const cutoff = now - retentionDays * DAY_MS;
  return cards
    .filter((card) => !registry.cardRegistry.isCentralCard(card))
    .filter((card) => card.column === "done" && lastActivityAt(card) <= cutoff)
    .sort((a, b) => lastActivityAt(a) - lastActivityAt(b));
}

/** What one retention pass did. */
export interface DoneRetentionSummary {
  /** Cards that were past the retention this pass (before the cap). */
  expired: number;
  /** Cards actually purged. */
  purged: number;
  /** Of those, how many left something behind (runner down) — the orphan sweep collects it. */
  incomplete: number;
  /** Expired cards the cap left for the next pass. */
  truncated: number;
}

/** A pass in progress. The sweep is hourly and a pass on a slow runner can outlast the hour. */
let sweeping = false;

/**
 * ONE RETENTION PASS. Reads the board, purges the cards that have been done for too long, and
 * reports what it did. Never throws: a board that cannot be read, or a runner that is down, costs
 * at most one pass (the next one is an hour away).
 *
 * Sequential on purpose, like `purgeRemovedCards`: each purge is a handful of docker execs and
 * twenty of them must not hit the runner at the same time. For the same reason a pass that starts
 * while another is still running does NOTHING — two passes would purge the same card twice.
 *
 * The list is read once, but a pass can take many minutes, and the countdown on the card is exactly
 * what makes somebody rescue it during one ("any moment now"). So every card is RE-READ and
 * re-judged right before its purge: moved out of `done`, touched, or already gone = left alone.
 */
export async function sweepDoneCards(
  opts: { now?: number; retentionDays?: number; max?: number } = {},
): Promise<DoneRetentionSummary> {
  const summary: DoneRetentionSummary = { expired: 0, purged: 0, incomplete: 0, truncated: 0 };
  if (sweeping) return summary;
  sweeping = true;
  try {
    return await sweepPass(opts, summary);
  } finally {
    sweeping = false;
  }
}

async function sweepPass(
  opts: { now?: number; retentionDays?: number; max?: number },
  summary: DoneRetentionSummary,
): Promise<DoneRetentionSummary> {
  const max = opts.max ?? DONE_SWEEP_MAX;
  let expired: Card[];
  try {
    expired = expiredDoneCards(await registry.listAllCards(), opts);
  } catch (err) {
    logger.warn({ detail: (err as Error).message }, "done-card retention skipped — the board could not be read");
    return summary;
  }
  summary.expired = expired.length;
  summary.truncated = Math.max(0, expired.length - max);
  if (expired.length === 0) return summary;

  for (const card of expired.slice(0, max)) {
    try {
      const current = await registry.getCard(card.id);
      if (!current || expiredDoneCards([current], opts).length === 0) continue; // rescued mid-pass
      const report = await purgeCard(card.id, "retention");
      if (!report) continue; // already gone (a delete that raced this pass)
      summary.purged += 1;
      if (report.incomplete.length > 0) summary.incomplete += 1;
    } catch (err) {
      // purgeCard is written never to throw; if it ever does, the rest of the pass still runs.
      logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "a done card could not be purged");
    }
  }

  logger.info(
    {
      audit: true,
      action: "card.retention_sweep",
      retentionDays: opts.retentionDays ?? DONE_RETENTION_DAYS,
      ...summary,
    },
    "done cards past the retention were purged (board, conversation, worktree and branch)",
  );
  return summary;
}
