import { readdir, rm, stat } from "node:fs/promises";
import { hostExecutor, shQuote, assertSafeRemotePath } from "../../runtime/host.js";
import { config, dataPath } from "../../config/env.js";
import { statusUrl } from "../../runtime/runner.js";
import * as registry from "./registry.js";
import type { Card, Project } from "./registry.js";
import {
  cardWorkPaths,
  purgeCardWorkspace,
  killCardSessionOrThrow,
  CARD_BRANCH_PREFIX,
} from "./workspace.js";
import { TMUX_SERVER_COMM, killCardProcessLines } from "./cardProcess.script.js";
import { cardsWithPending, purgeCardQueue } from "./outbox.js";
import { removeHistory, SDK_HISTORY_DIR } from "../sdk/history.js";
import { removeQuestionDrafts, SDK_QUESTION_DRAFTS_DIR } from "../sdk/questionDrafts.js";
import { clearInflightMarker, SDK_INFLIGHT_DIR } from "../sdk/inflight.js";
import { removeCardCatalog, SDK_CATALOG_DIR } from "../sdk/catalog.js";
import { removeLastContext, SDK_CONTEXT_DIR } from "../sdk/lastContext.js";
import { removeProvenance, PROVENANCE_DIR } from "../chat/provenance.js";
import { stopCardBrowser } from "../browser/browser.js";
import { markBrowserDown } from "../browser/activity.js";
import { dropPendingCaptures } from "../credentials/capture.js";
import { stopAllCardPreviews } from "../preview/lifecycle.js";
import { claudeProjectsDirName } from "../import/import.js";
import { cardBrowserPorts, BROWSER_DATA_DIR } from "../browser/ports.js";
import { CLAUDE_PROFILES_DIR, DEFAULT_CLAUDE_DIR, DEFAULT_CLAUDE_JSON } from "../accounts/profiles.js";
import { logger } from "../../utils/logger.js";
import { isAtomicWriteTmp } from "../../store/atomicWrite.js";
import { forgetCardActor } from "./actor.js";
import { CARD_ID_RE } from "./cardId.js";
import { CARD_TMP_ROOT } from "./cardTmp.js";
import { closeReviewsOfRemovedCard } from "../review/orchestrator.js";
import { listReviewsForCards } from "../review/store.js";
import { workStepStore } from "../review/workStep.store.js";
import { workStepTrackerService } from "../review/workStepTracker.service.js";
import { purgeMarkService } from "./purgeMark.service.js";
import { cardEventService } from "../events/cardEvents.js";
import { definitionRequestService } from "../central/definitionRequest.service.js";
import { centralPanelService } from "../central/centralPanel.service.js";

/**
 * CARD PURGE — deleting a card ERASES the card, not the tile that showed it.
 *
 * The bug this file exists to close: "Excluir card" removed the card from `board.json` and tore
 * down its worktree, and everything ELSE the card had accumulated stayed on the server —
 *
 *  - the whole conversation, twice over: the native chat's `sdk-history/<id>.ndjson` on the panel's
 *    data dir AND the Claude Code TRANSCRIPTS (`<profile>/projects/<cwd>/<session>.jsonl`) inside
 *    the runner, which also made a NEW card born on the same worktree path resume the deleted
 *    card's conversation;
 *  - who sent each message (`provenance/<id>.ndjson`), the interrupted-turn marker, the "/" menu
 *    the card's driver announced (`sdk-catalog/<id>.json`), and whatever the user had typed and not
 *    yet delivered (the outbox queue);
 *  - the card's Chromium profile — cookies and logged-in sessions — plus the browser itself, still
 *    RUNNING on a port a later card could be handed;
 *  - its GitHub token file, a live credential;
 *  - its preview servers, still listening, still reachable at `/preview/<port>/`;
 *  - its branch and commits in the clone.
 *
 * So the delete is a PURGE with an order that has a reason:
 *
 *  1. **Kill first.** Sessions (both tmux ones, tree-killed), the SDK driver, the preview servers,
 *     the browser and its capture listener. Nothing must be writing while we delete.
 *  2. **Drop the card from the board.** Every writer in vibehub resolves the card before it writes
 *     (an upload, a message, a status hook), so a card that is off the board cannot gain new
 *     content mid-purge — this is what makes "delete while an upload is in flight" safe.
 *  3. **Erase the files**, runner side and data-dir side, and REPORT each step.
 */

/** One thing the purge tried to erase. */
export interface PurgeStep {
  name: string;
  ok: boolean;
  /** Why it failed, or what it did ("3 messages", "2 sessions"). */
  detail?: string;
}

export interface PurgeReport {
  cardId: string;
  /** The card's slug, for the log and the audit trail. */
  card: string;
  steps: PurgeStep[];
  /** Names of the steps that did NOT complete. Empty = the card is gone, entirely. */
  incomplete: string[];
}

/** Runs one purge step, recording success or the reason it failed. Never throws. */
async function step(steps: PurgeStep[], name: string, work: () => Promise<string | void>): Promise<void> {
  try {
    const detail = await work();
    steps.push({ name, ok: true, ...(detail ? { detail } : {}) });
  } catch (err) {
    steps.push({ name, ok: false, detail: (err as Error).message });
  }
}

/**
 * PURGES a card and everything that belonged to it. Unknown id -> null (the caller decides the 404).
 *
 * A runner failure never throws: the card comes off the board even when the runner is unreachable, and what could
 * not be erased is named in the report (and swept later). The caller is expected to surface
 * `incomplete` rather than claim a clean deletion.
 */
export async function purgeCard(cardId: string, by?: string): Promise<PurgeReport | null> {
  return await cardPurgeService.purgeCardAfter(cardId, (card) => registry.cardRegistry.assertNotCentralCard(card, "deleted"), by);
}

export const cardPurgeService = {
  async purgeCentral(centralId: string, by?: string): Promise<PurgeReport | null> {
    return await cardPurgeService.purgeCardAfter(centralId, (card) => {
      if (!registry.cardRegistry.isCentralCard(card)) throw new Error("not a project central");
    }, by);
  },

  async purgeCardAfter(cardId: string, assertMayBePurged: (card: Card) => void, by?: string): Promise<PurgeReport | null> {
    const card = await registry.getCard(cardId);
    if (!card) return null;
    assertMayBePurged(card);
    const unmarkBeingPurged = purgeMarkService.markBeingPurged(card.id);
    try {
      return await purgeMarkedCard(card, by);
    } finally {
      unmarkBeingPurged();
    }
  },
};

async function purgeMarkedCard(card: Card, by?: string): Promise<PurgeReport> {
  const steps: PurgeStep[] = [];

  // 1. KILL — nothing may be writing into the card while it is being erased.
  await stopEverything(card, steps, by);

  // 2. OFF THE BOARD — from here no request can add anything to this card (every writer resolves
  // the card first), so the deletions below cannot race new content into existence.
  await step(steps, "board", async () => {
    await registry.removeCard(card.id);
    forgetCardActor(card.id);
  });

  // The card is off the board, its slot held there until its browser is known to be down.
  await releaseSlotIfBrowserStopped(card, steps);

  // Its PR reviews: an active one is cancelled now that no relay can reach the card.
  let reviewerCards: string[] = [];
  await step(steps, "reviews", async () => {
    reviewerCards = await closeReviewsOfRemovedCard(card.id, by);
  });

  // 3. ERASE.
  await eraseEverything(card, steps, by);

  // 4. Its REVIEWER cards go with it: hidden from the board, nobody else would ever delete them.
  if (reviewerCards.length > 0) await purgeReviewerCards(reviewerCards, steps, by);

  return finishReport(card, steps, by);
}

/**
 * The reviewer cards of a purged author card, each through the same full purge. One that survived in
 * part fails this step by name (the orphan sweep collects what it left); one already gone is fine.
 */
async function purgeReviewerCards(ids: readonly string[], steps: PurgeStep[], by?: string): Promise<void> {
  await step(steps, "reviewer-cards", async () => {
    let purged = 0;
    const partial: string[] = [];
    for (const id of ids) {
      const report = await purgeCard(id, by);
      if (!report) continue;
      purged += 1;
      if (report.incomplete.length > 0) partial.push(`${report.card} (${report.incomplete.join(", ")})`);
    }
    if (partial.length > 0) throw new Error(`reviewer card(s) purged in part: ${partial.join("; ")}`);
    return purged ? `${purged} reviewer card(s) purged` : undefined;
  });
}

/**
 * Frees the deleted card's browser slot for new cards — only when the browser step went through. A
 * browser that could not be stopped is still running on that display/CDP port, logged in; the slot
 * stays held (registry: BoardDoc.browserSlotHolds) so the next card is never handed it.
 */
async function releaseSlotIfBrowserStopped(card: Card, steps: PurgeStep[]): Promise<void> {
  if (!steps.some((s) => s.name === "browser" && s.ok)) return;
  await step(steps, "browser-slot", async () => {
    await registry.releaseBrowserSlot(card.id);
  });
}

/** Step 1 for both entry points: every process that could still write into the card. */
async function stopEverything(card: Card, steps: PurgeStep[], by?: string): Promise<void> {
  await step(steps, "sessions", async () => {
    await killCardSessionOrThrow(card, { includeShell: true });
  });
  await step(steps, "previews", async () => {
    const killed = await stopAllCardPreviews(card.id);
    return killed.length ? `${killed.length} preview session(s)` : undefined;
  });
  await step(steps, "browser", async () => {
    // The browser first (stopping it also stops the capture listener), then whatever it had
    // pending: a captured login is a PLAINTEXT password held in memory for this card.
    await stopCardBrowser(config.runner.container, card.id, by);
    markBrowserDown(card.id);
    const dropped = dropPendingCaptures(card.id);
    return dropped ? `${dropped} pending capture(s) dropped` : undefined;
  });
}

/** Step 3 for both entry points: the card's bytes, runner side and data-dir side. */
async function eraseEverything(card: Card, steps: PurgeStep[], by?: string, project?: Project): Promise<void> {
  await step(steps, "runner", async () => {
    const freedBytes = await purgeCardWorkspace(card, { project, by });
    return freedBytes === undefined ? undefined : `${Math.round(freedBytes / 1024 / 1024)} MB freed`;
  });
  await step(steps, "chat-history", async () => {
    await removeHistory(card.id);
  });
  await step(steps, "provenance", async () => {
    await removeProvenance(card.id);
  });
  await step(steps, "question-drafts", async () => {
    await removeQuestionDrafts(card.id);
  });
  await step(steps, "inflight", async () => {
    await clearInflightMarker(card.id);
  });
  await step(steps, "catalog", async () => {
    await removeCardCatalog(card.id);
  });
  await step(steps, "context", async () => {
    await removeLastContext(card.id);
  });
  await step(steps, "work-steps", async () => {
    workStepTrackerService.forgetCard(card.id);
    const ownReviewIds = (await listReviewsForCards([card.id])).map((review) => review.id);
    const deleted = await workStepStore.deleteForCard(card.id, ownReviewIds);
    return deleted ? `${deleted} work step(s)` : undefined;
  });
  await step(steps, "outbox", async () => {
    const dropped = await purgeCardQueue(card.id);
    return dropped ? `${dropped} queued message(s) dropped` : undefined;
  });
  await step(steps, "definition-requests", async () => {
    const deleted = await definitionRequestService.deleteRequestsOfPurgedCard(card);
    return deleted ? `${deleted} definition request(s) deleted` : undefined;
  });
  if (!registry.cardRegistry.isCentralCard(card)) return;
  await step(steps, "events", async () => {
    const deleted = await cardEventService.deleteEventsOfCard(card.id);
    return deleted ? `${deleted} event(s) deleted` : undefined;
  });
  await step(steps, "central-panel", async () => {
    const deleted = await centralPanelService.deletePanelOfCentral(card.id);
    return deleted ? `${deleted} pendency and task record(s) deleted` : undefined;
  });
}

/** Builds the report and says, in the audit log, exactly how complete the deletion was. */
function finishReport(card: Card, steps: PurgeStep[], by?: string): PurgeReport {
  const incomplete = steps.filter((s) => !s.ok).map((s) => s.name);
  if (incomplete.length === 0) {
    logger.info(
      { audit: true, action: "card.delete", card: card.worktreeSlug, project: card.projectId, by },
      "card purged: conversation, uploads, files, credentials and processes are gone",
    );
  } else {
    logger.warn(
      {
        audit: true, action: "card.delete.incomplete", card: card.worktreeSlug, project: card.projectId, by,
        incomplete, steps: steps.filter((s) => !s.ok),
      },
      "card removed from the board but part of its data survived — the orphan sweep will collect it",
    );
  }
  return { cardId: card.id, card: card.worktreeSlug, steps, incomplete };
}

/* ------------------------------------------------------------------ the orphan sweep */

/** How old an artifact must be before the sweep may consider it an orphan. */
export const SWEEP_GRACE_MS = 60 * 60_000;

/** Ceiling on one pass. Retroactive garbage is collected over a few passes instead of all at once. */
export const SWEEP_MAX = 200;

/** Heredoc delimiters of the sweep scripts — reserved words, never derived from input. */
const LIST_DELIM = "VIBEHUB_ORPHAN_LIST";
const SWEEP_DELIM = "VIBEHUB_ORPHAN_SWEEP";
const CLAUDE_JSON_DELIM = "VIBEHUB_ORPHAN_CLAUDE_JSON";

const FILE_ORPHAN_KINDS = ["upload", "browser", "gh", "git", "transcript", "worktree", "tmp", "task-output"] as const;

export type FileOrphanKind = (typeof FILE_ORPHAN_KINDS)[number];

export type OrphanKind = FileOrphanKind | "process";

function isFileOrphanKind(kind: string): kind is FileOrphanKind {
  return (FILE_ORPHAN_KINDS as readonly string[]).includes(kind);
}

export type OrphanEntry =
  | { kind: FileOrphanKind; path: string; mtimeMs: number }
  | { kind: "process"; cardId: string; startedAtMs: number };

/** What a live card owns, in the shapes the sweep compares against. */
export interface LiveCardArtifacts {
  /** Card ids (uploads directories, gh-token files). */
  ids: Set<string>;
  /** `card-<8>` browser profile directory names. */
  browserDirs: Set<string>;
  /** Worktree slugs (the last segment of a card's cwd). */
  slugs: Set<string>;
  /** Claude Code `projects/<name>` directory names of every live card's cwd. */
  transcriptDirs: Set<string>;
  /** The cwd of every live card, as `.claude.json` keys its `projects` map. */
  cwds: Set<string>;
}

/** Reads the board and derives everything a live card owns. */
export async function liveCardArtifacts(): Promise<LiveCardArtifacts> {
  const cards = await registry.listAllCards();
  const projects = await registry.listProjects();
  const byId = new Map(projects.map((p) => [p.id, p]));
  const live: LiveCardArtifacts = {
    ids: new Set(),
    browserDirs: new Set(),
    slugs: new Set(),
    transcriptDirs: new Set(),
    cwds: new Set(),
  };
  for (const card of cards) {
    live.ids.add(card.id);
    live.slugs.add(card.worktreeSlug);
    live.browserDirs.add(cardBrowserPorts(card.id).userDataDir.split("/").pop() ?? "");
    const project = byId.get(card.projectId);
    if (!project) continue;
    try {
      const { cwd } = cardWorkPaths(project, card);
      live.transcriptDirs.add(claudeProjectsDirName(cwd));
      live.cwds.add(cwd);
    } catch {
      // A card whose paths cannot be derived owns nothing the sweep can name — and a listing entry
      // it might have matched is left alone anyway (the sweep only deletes what it can attribute).
    }
  }
  return live;
}

const PROCESS_ENVIRON_SEPARATOR = "VIBEHUB_ORPHAN_ENVIRONS";

const OLDEST_PROCESS_PER_CARD_AND_OWNER_AWK = String.raw`$0 == separator { environs = 1; next }
!environs { processId = $1; elapsedSeconds = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); if (processId != 1 && $0 != server) startedAt[processId] = now - elapsedSeconds; next }
match($0, /^\/proc\/[0-9]+\/environ:VIBEHUB_(CARD_ID|STATUS_URL)=/) { split($0, pathParts, "/"); processId = pathParts[3]; variable = substr($0, 1, RLENGTH); value = substr($0, RLENGTH + 1); if (variable ~ /CARD_ID=$/) cardIdOf[processId] = value; else ownerUrlOf[processId] = value }
END { for (processId in cardIdOf) { if (!(processId in startedAt)) continue; cardAndOwner = cardIdOf[processId] "\t" ownerUrlOf[processId]; if (!(cardAndOwner in oldest) || startedAt[processId] < oldest[cardAndOwner]) oldest[cardAndOwner] = startedAt[processId] } for (cardAndOwner in oldest) printf "%s\t%d\n", cardAndOwner, oldest[cardAndOwner] }`;

function listSweepableCardProcessLines(ownStatusUrl: string): string[] {
  return [
    "NOW=$(date +%s)",
    "TAB=$(printf '\\t')",
    `{ ps -eo pid=,etimes=,comm= 2>/dev/null; echo ${PROCESS_ENVIRON_SEPARATOR}; grep -Hasz -e '^VIBEHUB_CARD_ID=' -e '^VIBEHUB_STATUS_URL=' /proc/[0-9]*/environ | tr '\\0' '\\n'; } | ` +
      `awk -v now="$NOW" -v server=${shQuote(TMUX_SERVER_COMM)} -v separator=${PROCESS_ENVIRON_SEPARATOR} '${OLDEST_PROCESS_PER_CARD_AND_OWNER_AWK}' | ` +
      `while IFS="$TAB" read -r CARD_ID OWNER_URL STARTED_AT; do ` +
      `case "$OWNER_URL" in ${shQuote(ownStatusUrl)}) ;; ` +
      `http://127.0.0.1:*|http://localhost:*) OWNER_PORT=\${OWNER_URL#http://*:}; OWNER_PORT=\${OWNER_PORT%%/*}; ` +
      `case "$OWNER_PORT" in ''|*[!0-9]*) continue ;; esac; ` +
      `(exec 3<>"/dev/tcp/127.0.0.1/$OWNER_PORT") 2>/dev/null && continue ;; ` +
      "*) continue ;; esac; " +
      `printf 'process\\t%s\\t%s\\n' "$CARD_ID" "$STARTED_AT"; done || true`,
  ];
}

export function buildOrphanListScript(containerName: string, ownStatusUrl: string): string {
  const find = (kind: OrphanKind, roots: string, extra: string): string =>
    `find ${roots} -mindepth 1 -maxdepth 1 ${extra} -printf '${kind}\\t%p\\t%T@\\n' 2>/dev/null || true`;
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${LIST_DELIM}'`,
    find("upload", "/work/.uploads", "-type d"),
    find("browser", BROWSER_DATA_DIR, "-type d"),
    find("gh", "/root/.vibehub/gh", "-type f -name '*.token'"),
    // The card's git include: the name and e-mail of whoever worked it (github/runnerIdentity.ts).
    find("git", "/root/.vibehub/git", "-type f -name '*.gitconfig'"),
    find("transcript", `${DEFAULT_CLAUDE_DIR}/projects ${CLAUDE_PROFILES_DIR}/*/projects`, "-type d"),
    find("worktree", "/work/*-worktrees /work/scratch", "-type d"),
    find("tmp", CARD_TMP_ROOT, "-type d"),
    find("task-output", "/tmp/claude-[0-9]*", "-type d"),
    ...listSweepableCardProcessLines(ownStatusUrl),
    "true",
    LIST_DELIM,
  ].join("\n");
}

export function parseOrphanListing(stdout: string): OrphanEntry[] {
  const out: OrphanEntry[] = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const parts = line.trim().split("\t");
    if (parts.length < 3) continue;
    const [kind, target, epochSeconds] = parts as [string, string, string];
    const seconds = Number.parseFloat(epochSeconds);
    if (!Number.isFinite(seconds)) continue;
    const epochMs = Math.round(seconds * 1000);
    if (kind === "process") out.push({ kind, cardId: target, startedAtMs: epochMs });
    else if (isFileOrphanKind(kind) && target.startsWith("/")) out.push({ kind, path: target, mtimeMs: epochMs });
  }
  return out;
}

/** Worktree slugs, as the registry mints them. */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A browser profile directory: `card-` plus the head of an id. */
const BROWSER_DIR_RE = /^card-[0-9a-zA-Z]{1,8}$/;
/**
 * A transcript directory that belongs to a CARD's cwd: the sanitized form of
 * `/work/<repo>-worktrees/<slug>` or `/work/scratch/<slug>`. Anything else in `projects/` is
 * another cwd's conversation (the login terminal, a directory someone used by hand) and is never
 * touched by the sweep.
 */
const CARD_TRANSCRIPT_DIR_RE = /^-work-(?:.+-worktrees|scratch)-[0-9a-zA-Z-]+$/;

/**
 * Does a live card own this transcript directory? Its own cwd's, or one of a SUBDIRECTORY of its
 * worktree (`cd back && claude` in the card's shell names the transcript `<cwd-dir>-back`). The
 * prefix can also match a different, dead card whose slug extends a live one — that only KEEPS an
 * orphan, the safe side to err on.
 */
function ownedTranscriptDir(name: string, liveDirs: ReadonlySet<string>): boolean {
  if (liveDirs.has(name)) return true;
  for (const dir of liveDirs) if (name.startsWith(`${dir}-`)) return true;
  return false;
}

export interface OrphanPlan {
  /** What this pass will erase. */
  purge: OrphanEntry[];
  /** Artifacts inside the grace window (too young to judge). */
  young: number;
  /** Orphans left for the next pass because of the cap. */
  truncated: number;
}

/**
 * Decides what is an orphan. Keeps anything that a live card owns, anything whose name is not a
 * card artifact's, and anything younger than the grace window. PURE — the whole safety of the sweep
 * is in this function, which is why it does no I/O and is tested directly.
 */
export function planOrphanPurge(
  entries: readonly OrphanEntry[],
  live: LiveCardArtifacts,
  opts: { now?: number; graceMs?: number; max?: number } = {},
): OrphanPlan {
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? SWEEP_GRACE_MS;
  const max = opts.max ?? SWEEP_MAX;
  const orphans: OrphanEntry[] = [];
  let young = 0;
  for (const entry of entries) {
    const name = entry.kind === "process" ? "" : (entry.path.split("/").pop() ?? "");
    let orphan = false;
    switch (entry.kind) {
      case "upload":
      case "tmp":
        orphan = CARD_ID_RE.test(name) && !live.ids.has(name);
        break;
      case "browser":
        orphan = BROWSER_DIR_RE.test(name) && !live.browserDirs.has(name);
        break;
      case "gh": {
        const id = name.endsWith(".token") ? name.slice(0, -".token".length) : "";
        orphan = CARD_ID_RE.test(id) && !live.ids.has(id);
        break;
      }
      case "git": {
        const id = name.endsWith(".gitconfig") ? name.slice(0, -".gitconfig".length) : "";
        orphan = CARD_ID_RE.test(id) && !live.ids.has(id);
        break;
      }
      case "transcript":
      case "task-output":
        orphan = CARD_TRANSCRIPT_DIR_RE.test(name) && !ownedTranscriptDir(name, live.transcriptDirs);
        break;
      case "worktree":
        orphan = SLUG_RE.test(name) && !live.slugs.has(name);
        break;
      case "process":
        orphan = CARD_ID_RE.test(entry.cardId) && !live.ids.has(entry.cardId);
        break;
    }
    if (!orphan) continue;
    const sinceMs = entry.kind === "process" ? entry.startedAtMs : entry.mtimeMs;
    if (now - sinceMs < graceMs) {
      young += 1;
      continue;
    }
    orphans.push(entry);
  }
  return { purge: orphans.slice(0, max), young, truncated: Math.max(0, orphans.length - max) };
}

/**
 * The delete script for a plan. Same discipline as the card purge: no `set -e` inside the
 * container, every line tolerant, paths validated and shell-quoted. A worktree orphan also gets its
 * clone's registration pruned and its `card/<slug>` branch dropped — the worktree directory alone
 * was never the whole thing. PURE.
 */
export function buildOrphanPurgeScript(containerName: string, entries: readonly OrphanEntry[]): string {
  const orphanProcessCardIds = new Set(entries.flatMap((entry) => (entry.kind === "process" ? [entry.cardId] : [])));
  const inner: string[] = killCardProcessLines([...orphanProcessCardIds]);
  const fileEntries = entries.flatMap((entry) => (entry.kind === "process" ? [] : [entry]));
  for (const entry of fileEntries) {
    assertSafeRemotePath(entry.path);
    if (entry.kind === "transcript") {
      const profile = entry.path.replace(/\/projects\/[^/]+$/, "");
      assertSafeRemotePath(profile);
      inner.push(
        `for F in ${shQuote(entry.path)}/*.jsonl; do [ -f "$F" ] || continue; S=$(basename "$F" .jsonl); ` +
          `rm -rf ${shQuote(`${profile}/todos`)}/"$S"* 2>/dev/null || true; done`,
        `rm -rf ${shQuote(entry.path)} 2>/dev/null || true`,
      );
      continue;
    }
    if (entry.kind === "worktree") {
      const slug = entry.path.split("/").pop() ?? "";
      const parent = entry.path.slice(0, entry.path.length - slug.length - 1);
      const repoDir = parent.endsWith("-worktrees") ? parent.slice(0, -"-worktrees".length) : "";
      if (repoDir) {
        assertSafeRemotePath(repoDir);
        inner.push(
          `git -C ${shQuote(repoDir)} worktree remove --force ${shQuote(entry.path)} 2>/dev/null || true`,
          `git -C ${shQuote(repoDir)} worktree prune 2>/dev/null || true`,
          // Always the `card/` namespace, derived from the directory's own name — the sweep can no
          // more reach `dev`/`prod` than the card purge can (see CARD_BRANCH_PREFIX).
          `git -C ${shQuote(repoDir)} branch -D ${shQuote(`${CARD_BRANCH_PREFIX}${slug}`)} 2>/dev/null || true`,
        );
      }
      inner.push(`rm -rf ${shQuote(entry.path)} 2>/dev/null || true`);
      continue;
    }
    inner.push(`rm -rf ${shQuote(entry.path)} 2>/dev/null || true`);
  }
  inner.push("true");
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${SWEEP_DELIM}'`,
    ...inner,
    SWEEP_DELIM,
  ].join("\n");
}

/**
 * The node program that drops, from one `.claude.json`, the `projects[<cwd>]` entries (the prompt
 * history typed in that directory) of card cwds that are PROVABLY dead: card-shaped
 * (`/work/<repo>-worktrees/<slug>` or `/work/scratch/<slug>`), not the cwd of any live card
 * (argv[2], a JSON array) and with no directory on disk. The worktree sweep cannot reach these: by
 * the time a stale entry is noticed its directory is usually long gone, so nothing lists it.
 * Prints how many went; a missing or unreadable file is 0 and is never rewritten. One line, DOUBLE
 * quotes only, atomic write — same discipline as the card purge's own program.
 */
export const CLAUDE_JSON_SWEEP_JS = [
  'const fs=require("fs"),f=process.argv[1];let live;try{live=new Set(JSON.parse(process.argv[2]))}catch(e){console.log(0);process.exit(0)}',
  'let c;try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){console.log(0);process.exit(0)}',
  "const p=c&&c.projects;if(!p||typeof p!==\"object\"){console.log(0);process.exit(0)}",
  "const shape=/^\\/work\\/(?:[^/]+-worktrees|scratch)\\/[a-z0-9][a-z0-9-]{0,63}$/;let n=0;",
  "for(const k of Object.keys(p)){if(shape.test(k)&&!live.has(k)&&!fs.existsSync(k)){delete p[k];n++}}",
  'if(n){const t=f+".vibehub-sweep-tmp";fs.writeFileSync(t,JSON.stringify(c,null,2),{mode:0o600});fs.renameSync(t,f)}',
  "console.log(n)",
].join("");

/**
 * Runs {@link CLAUDE_JSON_SWEEP_JS} on every `.claude.json` in the runner: each account profile's
 * and the default account's, which lives in $HOME. The live cwds travel as one shell-quoted JSON
 * argument — they are derived from validated board values. PURE.
 */
export function buildClaudeJsonSweepScript(containerName: string, liveCwds: Iterable<string>): string {
  const live = shQuote(JSON.stringify([...liveCwds]));
  const js = shQuote(CLAUDE_JSON_SWEEP_JS);
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${CLAUDE_JSON_DELIM}'`,
    `for F in ${DEFAULT_CLAUDE_JSON} ${DEFAULT_CLAUDE_DIR}/.claude.json ${CLAUDE_PROFILES_DIR}/*/.claude.json; do`,
    '  [ -f "$F" ] || continue',
    `  node -e ${js} "$F" ${live} 2>/dev/null || true`,
    "done",
    "true",
    CLAUDE_JSON_DELIM,
  ].join("\n");
}

/** What one sweep pass did. */
export interface SweepSummary {
  /** Files under the data dir (chat history, provenance, in-flight markers, "/" catalogs) that were deleted. */
  dataFiles: number;
  /** Outbox queues of cards that no longer exist. */
  outboxQueues: number;
  /** Artifacts deleted inside the runner. */
  runnerArtifacts: number;
  /** Orphans the cap left for the next pass. */
  truncated: number;
  /** `.claude.json` prompt histories of dead card cwds dropped this pass. */
  promptHistories: number;
  /** Browser slots of deleted cards released this pass, their Chromium finally stopped. */
  browserSlots: number;
  /** true = the runner half did not run (host down). The data-dir half still did. */
  runnerFailed: boolean;
}

/** The per-card files under the data dir, by directory and file suffix. */
const DATA_DIRS: ReadonlyArray<{ dir: string; suffix: string }> = [
  { dir: SDK_HISTORY_DIR, suffix: ".ndjson" },
  { dir: PROVENANCE_DIR, suffix: ".ndjson" },
  { dir: SDK_INFLIGHT_DIR, suffix: ".json" },
  { dir: SDK_CATALOG_DIR, suffix: ".json" },
  { dir: SDK_CONTEXT_DIR, suffix: ".json" },
  { dir: SDK_QUESTION_DRAFTS_DIR, suffix: ".json" },
];

/**
 * Deletes the data-dir files of cards that no longer exist, and — in the same listing of each
 * directory, the data dir's root included — the tmps of atomic writes a SIGKILL interrupted (the
 * deploy kills the old back mid-write now and then): every write takes milliseconds, so one older
 * than the grace window is never in progress — only garbage, often holding a whole conversation.
 * Live cards' tmps go too. Returns how many files went.
 */
async function sweepDataDir(live: LiveCardArtifacts, now: number, graceMs: number): Promise<number> {
  let removed = 0;
  for (const { dir, suffix } of [{ dir: "", suffix: null }, ...DATA_DIRS]) {
    let names: string[];
    try {
      names = await readdir(dataPath(dir));
    } catch {
      continue; // the directory does not exist yet: nothing to sweep
    }
    for (const name of names) {
      const file = dataPath(dir, name);
      if (isAtomicWriteTmp(name)) {
        try {
          if (now - (await stat(file)).mtimeMs < graceMs) continue;
          await rm(file, { force: true });
          removed += 1;
        } catch (err) {
          logger.warn({ file, detail: (err as Error).message }, "could not sweep a leftover write tmp");
        }
        continue;
      }
      // The root holds no per-card files: only its leftover tmps are swept.
      if (suffix === null || !name.endsWith(suffix)) continue;
      const cardId = name.slice(0, -suffix.length);
      if (!CARD_ID_RE.test(cardId) || live.ids.has(cardId)) continue;
      try {
        const info = await stat(file);
        if (now - info.mtimeMs < graceMs) continue;
        await rm(file, { force: true });
        removed += 1;
      } catch (err) {
        logger.warn({ file, detail: (err as Error).message }, "could not sweep an orphan card file");
      }
    }
  }
  return removed;
}

/**
 * ONE SWEEP PASS. Best-effort in both halves and independent between them: a runner that is down
 * still lets the data dir be cleaned. Never throws.
 */
export async function sweepOrphanCardData(
  opts: { now?: number; graceMs?: number; max?: number } = {},
): Promise<SweepSummary> {
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? SWEEP_GRACE_MS;
  const summary: SweepSummary = {
    dataFiles: 0, outboxQueues: 0, runnerArtifacts: 0, truncated: 0, promptHistories: 0, browserSlots: 0,
    runnerFailed: false,
  };
  let live: LiveCardArtifacts;
  try {
    live = await liveCardArtifacts();
  } catch (err) {
    // The board could not be read: EVERY artifact would look like an orphan. Do nothing at all.
    logger.warn({ detail: (err as Error).message }, "orphan sweep skipped — the board could not be read");
    return summary;
  }

  summary.dataFiles = await sweepDataDir(live, now, graceMs);

  // The outbox: queued text of cards that no longer exist.
  try {
    for (const cardId of await cardsWithPending()) {
      if (live.ids.has(cardId)) continue;
      const dropped = await purgeCardQueue(cardId);
      if (dropped > 0) summary.outboxQueues += 1;
    }
  } catch (err) {
    logger.warn({ detail: (err as Error).message }, "could not sweep orphan outbox queues");
  }

  // The runner half.
  try {
    const { stdout } = await hostExecutor().runScript(buildOrphanListScript(config.runner.container, statusUrl()), {
      timeoutMs: 120_000,
    });
    const plan = planOrphanPurge(parseOrphanListing(stdout), live, { now, graceMs, max: opts.max });
    summary.truncated = plan.truncated;
    if (plan.purge.length > 0) {
      await hostExecutor().runScript(buildOrphanPurgeScript(config.runner.container, plan.purge), {
        timeoutMs: 300_000,
      });
      summary.runnerArtifacts = plan.purge.length;
    }
    const { stdout: dropped } = await hostExecutor().runScript(
      buildClaudeJsonSweepScript(config.runner.container, live.cwds),
      { timeoutMs: 60_000 },
    );
    summary.promptHistories = String(dropped ?? "")
      .split("\n")
      .reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0), 0);
  } catch (err) {
    summary.runnerFailed = true;
    logger.warn({ detail: (err as Error).message }, "the orphan sweep did not reach the runner this pass");
  }

  summary.browserSlots = await retryBrowserSlotHolds();

  const total =
    summary.dataFiles + summary.outboxQueues + summary.runnerArtifacts + summary.promptHistories + summary.browserSlots;
  if (total > 0 || summary.truncated > 0) {
    logger.info(
      { audit: true, action: "card.orphan_sweep", ...summary },
      "orphan card data swept (artifacts of cards that no longer exist)",
    );
  }
  return summary;
}

/**
 * The second chance of {@link releaseSlotIfBrowserStopped}: a purge that ran with the runner down
 * left the deleted card's slot held and, possibly, its logged-in Chromium running there. Without
 * this nothing would ever stop that browser or give the slot back, and holds piling up over months
 * would exhaust the slot space — back to the hashed-slot collisions the holds exist to prevent.
 * Each hold is stopped on its HELD slot (the registry reports holds to the port table on load) and
 * released only once the stop went through. Returns how many were released; never throws.
 */
async function retryBrowserSlotHolds(): Promise<number> {
  let released = 0;
  let holds: registry.BrowserSlotHold[];
  try {
    holds = await registry.listBrowserSlotHolds();
  } catch (err) {
    logger.warn({ detail: (err as Error).message }, "could not read the held browser slots");
    return 0;
  }
  for (const hold of holds) {
    try {
      await stopCardBrowser(config.runner.container, hold.cardId);
      await registry.releaseBrowserSlot(hold.cardId);
      released += 1;
    } catch (err) {
      logger.warn(
        { card: hold.cardId, slot: hold.slot, detail: (err as Error).message },
        "the browser of a deleted card is still not confirmed down — its slot stays held",
      );
    }
  }
  return released;
}

/**
 * PURGES every card of a project that was just deleted. The project's cards come off the board in
 * the same mutation as the project itself (`removeProject`), so this is handed BOTH the cards it
 * must erase and the project record they no longer belong to — without that record their paths in
 * the runner cannot be derived. Otherwise deleting a PROJECT would be the way around the card
 * purge, leaving every conversation, upload and running session of its cards on the server.
 *
 * Sequential on purpose: each card is a handful of docker execs, and a project with thirty cards
 * must not fire ninety of them at the runner at once.
 */
export async function purgeRemovedCards(
  cards: readonly Card[],
  project: Project | undefined,
  by?: string,
): Promise<PurgeReport[]> {
  const reports: PurgeReport[] = [];
  for (const card of cards) {
    const steps: PurgeStep[] = [];
    await stopEverything(card, steps, by);
    await releaseSlotIfBrowserStopped(card, steps);
    // Its PR reviews are cancelled; its reviewer cards are in the same project, so in `cards` too.
    await step(steps, "reviews", async () => {
      await closeReviewsOfRemovedCard(card.id, by);
    });
    await eraseEverything(card, steps, by, project);
    reports.push(finishReport(card, steps, by));
  }
  return reports;
}
