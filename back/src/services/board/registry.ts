import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { allocateBrowserSlot, cardBrowserSlot, isBrowserSlotPort, rememberBrowserSlot, SLOT_SPACE } from "../browser/ports.js";
import { UUID_RE } from "./cardId.js";
import { cardOwnerService } from "./cardOwner.service.js";
import { findUser, listUsers } from "../../auth/users.js";
import { PROVENANCE_DIR } from "../chat/provenance.js";
import { backupChainOf, nextBackupAccount, type ExhaustedAccount } from "../accounts/backupChain.js";
import { DEFAULT_ACCOUNT_SLUG } from "../accounts/profiles.js";
import { markWaitsReady, parseCardWait, type CardWait, type WaitFailure } from "./cardWait.js";

/**
 * BOARD REGISTRY — the projects and cards of the kanban of Claude Code terminals.
 *
 * Every card is a unit of work with its own terminal: a dedicated tmux session (`card-<first 8 of
 * the id>`) inside the runner container, and its own git worktree (`card/<worktreeSlug>` branched
 * off the base branch).
 *
 * THE MIRROR RULE (the central behaviour of the product):
 *  - `working` and `waiting` MIRROR the status reported by the Claude Code hooks: a `working`
 *    report moves the card to `working`, a `waiting` report moves it to `waiting` — but ONLY when
 *    the card already sits in one of those two columns.
 *  - `backlog`, `paused` and `done` are STICKY: a hook status NEVER moves a card out of them.
 *    Finishing is always manual (PATCH column="done"); pausing is always manual (pauseCard).
 *  - Opening the terminal of a card in `backlog` OR `paused` moves it to `waiting` (work resumes:
 *    a freshly attached terminal is waiting for the user to type). A card in `done` stays in `done`.
 *  - Visual order of the board (the front-end is the only thing that orders it):
 *    Backlog -> Waiting -> Working -> Paused -> Done. `paused` means "started but dormant"
 *    ("I'll come back to it"), which is a different thing from `backlog` (never started).
 *
 * Persistence: one JSON document, `board.json`, holding `{ config, accounts, projects, cards, mcps }`.
 * Reads and writes go through {@link JsonStore}, which gives atomic writes, mode 600, and a single
 * serialized mutation queue — mandatory here, because status hooks fire constantly and concurrently
 * with the board's own edits, and an unserialized read-modify-write would silently undo them.
 */

// ---------------------------------------------------------------------------
// Columns and status
// ---------------------------------------------------------------------------

export type BoardColumn = "backlog" | "waiting" | "working" | "paused" | "done";
export const BOARD_COLUMNS: readonly BoardColumn[] = ["backlog", "waiting", "working", "paused", "done"] as const;

/** Status reported by the Claude Code hooks running inside the runner. */
export type CardStatus = "working" | "waiting";

export type MessageAuthor = "user" | "agent";

/**
 * DECLARED STATE — what the agent inside a card SAYS about its own work, reported through the
 * `vibehub_report` MCP tool. It is ORTHOGONAL to `status`/`column`: those mirror raw terminal
 * activity (the dot: is Claude typing right now?), while this is the agent's own judgement of where
 * the task stands, for a maestro (or a human) to act on:
 *  - `working`   — still on it, no attention needed.
 *  - `ready`     — the work is done and ready to be delivered/reviewed.
 *  - `needs_me`  — stuck on a decision only the user can make; asking for input.
 *  - `blocked`   — cannot proceed (a failing dependency, a missing credential, an external outage).
 * It NEVER moves a card between columns — see the mirror rule; reporting state only writes these two
 * fields.
 */
export type DeclaredState = "working" | "ready" | "needs_me" | "blocked";
export const DECLARED_STATES: readonly DeclaredState[] = ["working", "ready", "needs_me", "blocked"] as const;
const DECLARED_STATE_SET: ReadonlySet<string> = new Set(DECLARED_STATES);

/** A whitelisted declared state. THROWS otherwise. PURE. */
export function assertDeclaredState(state: string): DeclaredState {
  const v = String(state ?? "").trim();
  if (!DECLARED_STATE_SET.has(v)) {
    throw new Error(`invalid state (expected one of ${DECLARED_STATES.join(", ")}): '${state}'`);
  }
  return v as DeclaredState;
}

/** A one-line summary is trimmed and capped — it rides into a tooltip and an MCP listing, not a log. */
export const DECLARED_SUMMARY_MAX = 200;

/** Normalizes a declared summary to a single trimmed line, capped. PURE. */
export function normalizeSummary(summary: string | null | undefined): string {
  return String(summary ?? "").replace(/\s+/g, " ").trim().slice(0, DECLARED_SUMMARY_MAX);
}

/* ------------------------------------------------------------------ previews */

/**
 * A PREVIEW the card's agent registered (`vibehub_preview`): a TCP port inside the runner that the
 * user can open through the `/preview/<port>/` proxy. Registering is the agent handing the user a
 * LINK — the chip on the card bar and the first section of the Preview menu render from this list.
 */
export interface CardPreview {
  port: number;
  /** What the agent called it ("front", "storybook"). Absent = the port speaks for itself. */
  label?: string;
  /**
   * Start command of the server ("npm run dev -- --port 5173"), as the agent announced it. It is
   * what gives the preview a LIFE OF ITS OWN: with it, vibehub can relaunch the server in the
   * preview's dedicated tmux session (`preview-<card8>-<port>`, OUTSIDE the card pane's process
   * tree) after a pause/restart killed the original. Absent = an old/manual preview that only the
   * card's agent can bring back.
   */
  command?: string;
  /** Where `command` runs. Absent = the card's own worktree cwd. */
  cwd?: string;
  createdAt: number;
}

/** Preview labels ride into a chip; one trimmed line, capped. */
export const PREVIEW_LABEL_MAX = 60;

/** Normalizes a preview label: one trimmed line, capped, empty -> undefined. PURE. */
export function normalizePreviewLabel(label: string | null | undefined): string | undefined {
  const v = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, PREVIEW_LABEL_MAX);
  return v || undefined;
}

/** A usable TCP port for a preview. THROWS otherwise — it becomes part of a URL and a proxy target. PURE. */
export function assertPreviewPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid preview port (expected 1-65535): '${String(port)}'`);
  }
  return port;
}

/** A preview start command is one shell line, capped — it becomes `bash -lc <command>` in the runner. */
export const PREVIEW_COMMAND_MAX = 400;

/**
 * Normalizes a preview start command: trimmed, single line, capped. THROWS on control characters or
 * an over-long command rather than truncating — a truncated command would relaunch the wrong thing.
 * Empty -> undefined (the preview simply has no relaunch). The command is the agent's own shell (it
 * already runs arbitrary commands in the runner); this only keeps it storable and quotable. PURE.
 */
export function normalizePreviewCommand(command: string | null | undefined): string | undefined {
  const v = String(command ?? "").trim();
  if (!v) return undefined;
  if (/[\r\n\0]/.test(v)) throw new Error("invalid preview command: it must be a single line");
  if (v.length > PREVIEW_COMMAND_MAX) {
    throw new Error(`invalid preview command: longer than ${PREVIEW_COMMAND_MAX} characters`);
  }
  return v;
}

/**
 * A sane cwd for the preview command: absolute, no '..', shell-safe charset (the same rules as
 * runtime/host's assertSafeRemotePath — duplicated here because the registry validates SHAPES and
 * must not depend on the runtime layer). Empty -> undefined (fall back to the card's cwd). PURE.
 */
export function normalizePreviewCwd(cwd: string | null | undefined): string | undefined {
  const v = String(cwd ?? "").trim();
  if (!v) return undefined;
  if (!v.startsWith("/") || v.includes("..") || !/^[A-Za-z0-9/_.-]+$/.test(v)) {
    throw new Error(`invalid preview cwd (expected an absolute, plain path): '${cwd}'`);
  }
  return v;
}

/**
 * HUMAN-ACTIVE WINDOW — a card counts as "a human is at this terminal right now" for this long after
 * the last keystroke a person typed into it (stamped as `humanActiveAt`).
 */
export const HUMAN_ACTIVE_WINDOW_MS = 5 * 60_000;
export const HUMAN_ACTIVE_THROTTLE_MS = 5_000;

export function isHumanActive(
  card: Pick<Card, "humanActiveAt" | "awaitingDecisionAt" | "pendingQuestionAt">,
  now: number = Date.now(),
  answeringAskedAt?: number,
): boolean {
  if (!card.humanActiveAt || now - card.humanActiveAt >= HUMAN_ACTIVE_WINDOW_MS) return false;
  const lastAskedAt = Math.max(card.awaitingDecisionAt ?? 0, card.pendingQuestionAt ?? 0, answeringAskedAt ?? 0);
  return lastAskedAt < card.humanActiveAt + HUMAN_ACTIVE_THROTTLE_MS;
}

/**
 * REASON a session restart is PENDING on a card: the shared brain or the MCP servers were edited, or
 * the card's own model/account was switched (`config`), or a deploy changed what a session is born
 * with (`deploy`, see sessionSpec.ts), while the card was `working`. It is only a
 * LABEL (so the UI can tell them apart in a badge); the restart mechanics are identical either way.
 * See `restartPendingAt` on the card and `shouldRestartOnStatus`.
 */
export type RestartReason = "brain" | "mcp" | "plugin" | "config" | "deploy";

/**
 * Claude models a card may pin: FAMILY aliases, not versioned ids. When set, the session starts with
 * `claude --model <alias>` and the CLI resolves the alias to the newest release it knows — a new Opus
 * reaches every pinned card by bumping the CLI/SDK, with no list to edit here. Unset = whatever the
 * account defaults to (no flag at all). These values end up on a shell command line, so they are never
 * taken raw: they are checked against this whitelist first.
 */
export const CLAUDE_MODELS = ["fable", "opus", "sonnet", "haiku"] as const;
export type ClaudeModelId = (typeof CLAUDE_MODELS)[number];

/**
 * The model a NEW card is pinned to when its creator names none. Without a pin the session starts
 * with no `--model` and the CLI boots on its own default (Fable), while the operator expects Opus.
 * Creation only: an existing unpinned card, or `model: null` sent on purpose, keeps the account default.
 */
export const DEFAULT_CARD_MODEL: ClaudeModelId = "opus";
const CLAUDE_MODEL_IDS: ReadonlySet<string> = new Set(CLAUDE_MODELS);

/** A versioned id an older vibehub pinned (`claude-opus-5`, `claude-haiku-4-5`): family + digits only. */
const VERSIONED_MODEL_RE = new RegExp(`^claude-(${CLAUDE_MODELS.join("|")})(-\\d+)+$`);

/**
 * The alias a pin stands for: the alias itself, or the family of a versioned id pinned before the
 * aliases (a board.json written by an older vibehub, a PATCH from a tab on the previous front).
 * Undefined for anything else — this is the guard that keeps raw input off a command line. PURE.
 */
export function modelPin(id: string | null | undefined): ClaudeModelId | undefined {
  const v = typeof id === "string" ? id.trim() : "";
  if (CLAUDE_MODEL_IDS.has(v)) return v as ClaudeModelId;
  return VERSIONED_MODEL_RE.exec(v)?.[1] as ClaudeModelId | undefined;
}

/** Returns the whitelisted alias a model stands for (see {@link modelPin}). THROWS otherwise. PURE. */
export function assertModel(id: string): ClaudeModelId {
  const pin = modelPin(id);
  if (!pin) throw new Error(`invalid model (expected one of ${CLAUDE_MODELS.join(", ")}): '${id}'`);
  return pin;
}

/**
 * Reasoning levels a card may pin — what `claude --effort` takes. Unset = the account's own level.
 * Same whitelist rule as the model: the value reaches a command line.
 */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];
const CLAUDE_EFFORT_IDS: ReadonlySet<string> = new Set(CLAUDE_EFFORTS);

/** True when `level` is one of the whitelisted effort levels. PURE. */
export function isValidEffort(level: string | null | undefined): level is ClaudeEffort {
  return typeof level === "string" && CLAUDE_EFFORT_IDS.has(level);
}

/** Returns a whitelisted effort level. THROWS otherwise. PURE. */
export function assertEffort(level: string): ClaudeEffort {
  const v = String(level ?? "").trim();
  if (!isValidEffort(v)) throw new Error(`invalid effort (expected one of ${CLAUDE_EFFORTS.join(", ")}): '${level}'`);
  return v;
}

// ---------------------------------------------------------------------------
// Document shape
// ---------------------------------------------------------------------------

/**
 * A Claude account on the runner: an isolated profile through `CLAUDE_CONFIG_DIR` (the native Claude
 * Code mechanism — credentials, settings and state live per directory), physically at
 * `~/.claude-profiles/<slug>`. The "default" account is the runner's plain `~/.claude`, and it is
 * represented by the ABSENCE of a slug on the card/project — it never has a record in this list.
 */
export interface Account {
  /** Derived from the name ([a-z0-9-]{2,30}, unique). It is a directory name, so never raw input. */
  slug: string;
  name: string;
  createdAt: number;
  backupAccountSlug?: string;
}

export interface AccountLoan {
  originalCardAccountSlug?: string;
  originalEffectiveAccount: string;
  renewsAt?: number;
  exhausted: ExhaustedAccount[];
}

export interface Project {
  id: string;
  name: string;
  /** "owner/repo". Absent = a project with no repository (a scratch project). */
  repoFullName?: string;
  /** https clone URL (validated). Absent while repoFullName is present = derive it. */
  cloneUrl?: string;
  /** Base branch the card worktrees branch off (defaults to "dev"). */
  baseBranch: string;
  /** Default Claude account for this project's cards. Absent = the runner's default account. */
  defaultAccountSlug?: string;
  /**
   * GitHub CONNECTION (account) this project's repository belongs to — see {@link GithubConnection}.
   * Absent = the first connection in the list, which is what an install with a single account has.
   * Validated against the existing connections on create/update: a dangling id would make every
   * clone of this project fail with a credential that does not exist.
   */
  githubConnectionId?: string;
  /**
   * Position of the project in the sidebar (0..n-1, normalized). Projects written by older versions
   * may not carry the field — `listProjects` falls back to `createdAt` and normalizes on first load.
   */
  position: number;
  createdAt: number;
  deciderUserId?: string;
}

/**
 * A pull request the card delivered, one per BASE branch: what the PR review starts from. Written by
 * `deliver` through {@link recordCardPr}; never by an HTTP body.
 */
export interface CardPr {
  number: number;
  url: string;
  /** The branch the PR targets (`dev`, `prod`, ...). The key: a card has at most one PR per base. */
  base: string;
  /** The PR's head: the card's own branch at the time of the delivery. */
  branch: string;
  /** When this base first got a PR from the card (epoch ms); a repeated delivery keeps it. */
  openedAt: number;
  /**
   * When the PR was MERGED (epoch ms), set by `deliver` through {@link markCardPrMerged} on either
   * merge path. Absent = not known to be merged (open, or closed without a merge — which is not
   * tracked). It belongs to THIS PR: a new number in the same base slot starts without it.
   */
  mergedAt?: number;
  /**
   * An open PR somebody else opened, ATTACHED to this card to be reviewed from here
   * (`vibehub_attach_prs`, {@link attachCardPrs}) — not delivered by it. Keyed by its number: it never
   * takes the one-per-base slot of the PR the card delivers. Absent = delivered by the card.
   */
  attached?: true;
  /** GitHub login of who opened the PR (attached PRs): what the review dialog suggests as the author. */
  author?: string;
  /** The PR's title on GitHub (attached PRs). */
  title?: string;
}

export type IdleCleanupState = "running" | "cleaned" | "dependencies_removed";

export interface Card {
  id: string;
  projectId: string;
  title: string;
  column: BoardColumn;
  /** Position inside the column (0..n-1, normalized on every move). */
  position: number;
  /** Base branch of the worktree (inherited from the project AT CREATION — later project edits do not touch it). */
  base: string;
  /** tmux session inside the runner: "card-" + the first 8 chars of the id. DERIVED — never user input. */
  tmuxSession: string;
  /** Worktree slug: kebab of the title + "-" + the first 4 chars of the id. DERIVED — never reaches a shell raw. */
  worktreeSlug: string;
  /** Last status reported by the hooks (the dot): working = green, waiting = amber, null = no dot. */
  status?: CardStatus | null;
  statusAt?: number;
  lastMessageAt?: number;
  lastMessageFrom?: MessageAuthor;
  /** Claude account for THIS card. Absent = inherit the project's (absent there = default account). */
  accountSlug?: string;
  accountLoan?: AccountLoan;
  /** Claude model for THIS card (one of CLAUDE_MODELS). Absent = the account default (no flag). */
  model?: string;
  /**
   * WHEN the pin above last changed (epoch ms). The session reader needs it: the pin and the
   * transcript can disagree (`/model` typed inside the terminal), and the NEWER of the two is the
   * one that is true. Absent = a pin older than this field, which never beats the transcript.
   */
  modelAt?: number;
  /** Reasoning level for THIS card (one of CLAUDE_EFFORTS). Absent = the account's own (no flag). */
  effort?: string;
  /** WHEN the effort pin last changed (set OR cleared), epoch ms — same contest as `modelAt`. */
  effortAt?: number;
  /**
   * When the card's terminal was opened for the FIRST time (worktree and session already exist in
   * the runner). Present = the front-end may attach the websocket immediately (attach-or-create) and
   * fire the open request in parallel; absent = first open, so it waits for the clone/worktree.
   */
  openedAt?: number;
  /**
   * Workspace PRE-PROVISIONED in the background at card creation (clone/worktree/tmux session already
   * exist) WITHOUT the card ever being opened: the column does not change and `openedAt` stays empty.
   * The front-end treats it like `openedAt` only to decide on instant attach; for ordering and pausing
   * the card is still "not started". Stamped once, never re-stamped.
   */
  preparedAt?: number;
  /**
   * PAUSED card: the tmux session (and the Claude process) was killed in the runner on request —
   * zero consumption while parked. It sits in `paused` (sticky) with no dot. Resuming = opening the
   * card (applyOpenTerminal clears this): the attach recreates the session with `claude -c`, in the
   * same conversation.
   */
  pausedAt?: number | null;
  /**
   * HIBERNATED card: the tmux session was killed because the card sat IDLE for too long (the idle
   * sweep, or the manual "hibernate") and NOTHING else changed — same column, same position on the
   * board. That is the whole point of it: pausing FILES a card away under `paused`, hibernating
   * leaves it exactly where you left it and only says "this one has gone cold". No dot while it is
   * hibernated (the front end draws a grey one from this stamp). Waking it up is just opening the
   * card — `applyOpenTerminal` clears the stamp and the attach recreates the session with
   * `claude -c`, same conversation. Any status the hooks report clears it too: activity means it is
   * alive again, whoever started it.
   */
  hibernatedAt?: number | null;
  idleCleanup?: IdleCleanupState;
  /**
   * PENDING brain/MCP update: when the brain or the MCP servers are saved while Claude is WORKING on
   * this card, we do not restart right away (that would interrupt the task in flight) — we stamp the
   * moment here and the status hook restarts the session once the card goes idle
   * (shouldRestartOnStatus). The restart is what makes Claude re-read the brain and the MCPs, which
   * are only read at startup, while `claude -c` resumes the same conversation.
   * Null/absent = nothing pending. It mirrors the PENDING pause (`pausedAt`), but a PAUSE BEATS it.
   */
  restartPendingAt?: number | null;
  /**
   * WHO is working this card — the person whose git identity its commits and pushes use. Stamped by
   * opening it, attaching its terminal, or sending it a prompt; `view` access NEVER stamps, because
   * somebody who cannot work the card must not become the author of its commits.
   *
   * Absent = nobody has been recorded (every card before this field existed), and the identity falls
   * back to the project's connection and the install's `settings.git` — the behaviour of always.
   */
  actorUserId?: string;
  /** When the actor above was recorded (epoch ms). */
  actorAt?: number;
  /**
   * EVERYONE who ever gave this card an order, in the order they first did — the actors it had.
   * It is what lets the agent act as one of them again on request (board/actor.ts actAsParticipant):
   * Albert asks for the work, Mussa says "push it as Albert", and the push goes out as Albert without
   * Albert having to come back. Somebody who never ordered anything here is not on it, so their
   * account can never be borrowed. Absent = only the current actor (cards before this field).
   */
  participantUserIds?: string[];
  ownerUserId?: string | null;
  /** Where the pending restart came from — a label for the badge only: "brain" | "mcp" | "config". */
  restartReason?: RestartReason;
  /**
   * IMPORTED Claude session (migrating from another environment): the uuid of a conversation whose
   * transcript already lives in the runner profile. Present = the session starts with
   * `claude --resume <id>` (falling back to `-c`, then to a bare `claude`). Validated as a uuid,
   * because it becomes an argv entry.
   */
  resumeSessionId?: string;
  /**
   * NATIVE CHAT (beta) — this card opts into the Agent-SDK driver: with the global `sdkDriver`
   * setting ON, the card's chat pane talks to `/api/cards/:id/sdk` (structured events, permission
   * buttons) instead of reading the tmux transcript. PER CARD on purpose: the global flag arms the
   * feature, this field picks the guinea-pig cards, and everything else stays on the TUI path.
   * Absent/false = the current behaviour, untouched.
   */
  sdkChat?: boolean;
  /** Worktree branch when it is NOT the derived `card/<worktreeSlug>` (assertBranchName). */
  branch?: string;
  /**
   * LOCKED TO ITS BASE — the card may only ever deliver back to the branch it was born from.
   *
   * A card already works on its own branch in its own worktree, cut from `base`. What this field
   * takes away is the EXIT: `deliver` (services/maestro/deliver.ts) ignores whatever target it was
   * asked for and uses `base`, and it NEVER merges — the flow ends at an open pull request with the
   * gate run, for somebody else to review. It is the hotfix shape, made the only shape this card
   * has: branch off, push, open the PR, stop.
   *
   * Why on the CARD and not on the person: the same dev may be trusted to ship one thing and not
   * another, and the owner's own card is sometimes worth locking too ("this one goes through
   * review"). Setting it is the owner's (it is outside MEMBER_CARD_FIELDS in routes/board.ts), so a
   * `work` share cannot unlock the card it was given.
   *
   * This is the BOARD's half of the lock. The runner's terminal is still a shell with git in it, so
   * a card that must not reach `prod` by hand also needs the repository to say so (a GitHub ruleset
   * on the protected branches). See docs/API.md, "Locked cards".
   *
   * Stored as `true` or ABSENT — never `false`.
   */
  locked?: boolean;
  /**
   * The pull requests this card delivered, one per base branch (see {@link CardPr}). Absent = the card
   * never opened one (or predates the field). Written by `deliver`, never through the HTTP edit.
   */
  prs?: CardPr[];
  waitingFor?: CardWait;
  /**
   * REVIEWER CARD — the id of the author card whose PR this card reviews. Present = the card exists
   * only to review: it is born from the PR's branch, on the reviewer's account, never pushes or
   * delivers (`deliver` refuses it), and it is meant to stay off the board's listings. Set only by
   * {@link createReviewerCard}, at creation; outside the HTTP edit and outside `UpdateCardInput` on
   * purpose, so nobody can turn a card into one (or out of one) with a PATCH. Absent = a normal card.
   */
  reviewOf?: string;
  central?: true;
  /**
   * ANALYSIS CARD — the remote branch its deliveries push to, when it is not the card's own: the branch
   * of the PR it analyses. The card works on its own derived branch (`card/<slug>`, cut from the
   * PR's head) because git refuses a second worktree on a branch, and the author's card usually still
   * holds the PR's. Set only by {@link createAnalysisCard}, at creation, never through the HTTP edit.
   * Absent = the card pushes its own branch, as always.
   */
  pushBranch?: string;
  mergeOrder?: MergeOrder;
  /**
   * DECLARED STATE reported by the agent through `vibehub_report` — its own judgement of where the
   * task stands ({@link DeclaredState}). ORTHOGONAL to `status`/`column`: reporting it never moves
   * the card. Absent = the agent has said nothing yet.
   */
  declaredState?: DeclaredState;
  /** One-line summary the agent reported alongside `declaredState`. Trimmed and capped. */
  declaredSummary?: string;
  /**
   * Since when the card's running turn is BLOCKED ON A PERSON (epoch ms): the native chat's driver
   * opened a question card (AskUserQuestion) or a permission request that nobody answered yet. The
   * turn is still open — `status` stays `working`, on purpose: the `waiting` transition delivers the
   * queue and carries out pending pauses/restarts, which would run over the open card — so without
   * this the board drew a spinner and nobody noticed the agent was waiting for them. Written by the
   * sdk manager only (see `setCardAwaitingDecision`); null/absent = nothing pending.
   */
  awaitingDecisionAt?: number | null;
  /**
   * Since when the card's conversation is STOPPED ON A QUESTION to the person (epoch ms): the turn
   * ended and the agent's last words close on a question directed at them, with no message since —
   * the prose question the chat's "Decisões pendentes" tray shows. Unlike `awaitingDecisionAt` the
   * turn is OVER (`waiting`): this is what makes the card's icon the "precisa de você" instead of the
   * neutral "sua vez". Written by the sdk layer (see services/sdk/pendingQuestion.ts), cleared when
   * the next turn starts; null/absent = nothing pending.
   */
  pendingQuestionAt?: number | null;
  voiceCallAt?: number | null;
  /**
   * Since when a status report took the card OUT OF `done` (reactivatesOnActivity) without its agent
   * being told yet. The next UserPromptSubmit hook consumes it (`takeReopenedNotice`) and hands the
   * agent the notice, so it never claims "concluído" from a `vibehub_move_cards` turns ago. Stamped
   * HERE and not deduced by the route: on a native-chat card the driver reports `working` before the
   * CLI fires the hook, so by then the card is already out of `done`. Absent = nothing to tell.
   */
  reopenedNoticeAt?: number;
  /**
   * PREVIEWS the agent registered on this card (`vibehub_preview`): ports the user can open through
   * the proxy, deduped by port. Ports that stop listening are pruned when the runner is scanned
   * (GET /api/preview/ports) — no daemon watches them. Absent = the agent registered none.
   */
  previews?: CardPreview[];
  /**
   * Last time a HUMAN typed into this card's terminal (epoch ms). The websocket stamps it (throttled)
   * on inbound keystrokes; {@link isHumanActive} reads it. A maestro must not send to a human-active
   * card. Absent = nobody has typed here (or not since the field existed).
   */
  humanActiveAt?: number;
  humanActiveUserId?: string;
  /**
   * Last sign of life the BACK itself produced for this card (epoch ms): an open/wake, an instruction
   * delivered to it. The idle sweep counts it ({@link lastActivityAt}), and so does the done-card
   * retention (a finished card someone reopened or instructed must not be purged), because the
   * other clocks can all be silent while a card works: `openedAt` is stamped once, `humanActiveAt`
   * needs a person, and `statusAt` needs the status hooks to reach the back — production, 21/10/2026: with the hooks
   * pointing at a dead blue/green port, a card opened and instructed by ChatGPT was hibernated by
   * the next sweep tick, mid-task. Absent = nothing since the field existed.
   */
  activityAt?: number;
  /**
   * WHEN THE CARD WAS FINISHED — the moment it ENTERED `done` (epoch ms), cleared the moment it
   * leaves. It exists because `updatedAt` cannot answer "done since when": a rename, an account
   * switch or a model pin moves it, and the RETENTION SWEEP (services/board/retention.ts) deletes
   * cards that have been done, and silent, for a day. Absent on a card finished before this field
   * existed — the sweep falls back to `updatedAt` there, which is the honest approximation.
   */
  doneAt?: number;
  /**
   * When the card last ENTERED `done` or `paused` (epoch ms) — the moment it was parked. Kept when it
   * leaves: whatever a person was to hear about it before that is over (services/events/cardEvents.ts
   * hides it), whichever path brings the card back.
   */
  parkedAt?: number;
  /**
   * The card's BROWSER SLOT (0..SLOT_SPACE-1): its display, VNC port and CDP port are this offset
   * from their bases. Allocated by {@link assignBrowserSlots} — never two cards on the same slot —
   * and stored, because deriving it from the id collided (see services/browser/ports.ts). Absent
   * only on disk, on a card older than the field: the load allocates it.
   */
  browserSlot?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * A SHARE — one person, one thing on the board, one level.
 *
 * The owner never has a share: they own the install and see everything. A share exists so a MEMBER
 * can reach a piece of work, and there are two things worth sharing:
 *  - a CARD, which is the ask ("come and work on this one with me"), and
 *  - a PROJECT, which is the standing version of it: every card in it, including the ones created
 *    after the share, without a click per card.
 *
 * A card reached through both takes the STRONGER level of the two — being handed a card to work on
 * is not undone by the project around it being shared read-only.
 */
export type ShareKind = "card" | "project";
export type ShareLevel = "work" | "view";

/** A whitelisted share level. THROWS otherwise — it decides what a member may do. PURE. */
export function assertShareLevel(level: string): ShareLevel {
  const v = String(level ?? "").trim();
  if (v !== "work" && v !== "view") throw new Error(`invalid level (expected work or view): '${level}'`);
  return v;
}

export interface Share {
  kind: ShareKind;
  /** The card id or the project id. */
  targetId: string;
  /** The user the thing is shared WITH (never the owner). */
  userId: string;
  level: ShareLevel;
  createdAt: number;
}

export type McpKind = "stdio" | "http" | "sse";
export const MCP_KINDS: readonly McpKind[] = ["stdio", "http", "sse"] as const;

/**
 * An MCP server managed by vibehub: injected into EVERY profile in the runner (the default one and
 * each account) with `claude mcp add-json -s user`, so switching accounts never loses a connection.
 * Only the SHAPE lives here; env/header VALUES live in the vault (key `MCP_<ID>_<VAR_NAME>`) and are
 * resolved at injection time — they are never persisted in this document.
 */
export interface McpServer {
  /** 12 hex chars (a uuid without dashes, truncated) — it becomes part of a vault key, hence [0-9a-f]. */
  id: string;
  /** Server name as Claude sees it ([A-Za-z0-9_-]{2,40}, unique) — becomes an argv entry of `claude mcp`. */
  name: string;
  kind: McpKind;
  /** stdio: the executable (no shell — `claude mcp` runs it directly). */
  command?: string;
  args?: string[];
  /** http/sse: the server URL. */
  url?: string;
  /** Names of the environment variables (stdio) whose VALUES live in the vault. */
  envKeys?: string[];
  /** Names of the headers (http/sse) whose VALUES live in the vault. */
  headerKeys?: string[];
  createdAt: number;
}

/**
 * A GITHUB ACCOUNT vibehub can authenticate as — a personal account and an organization account are
 * the usual pair. Only the IDENTITY lives here; the token itself lives in the vault under
 * `GITHUB_TOKEN_<ID>` and is resolved per git command (see `services/github/client.ts`).
 *
 * A project points at one of these through `Project.githubConnectionId`; absent means "the first
 * one", which is exactly the behaviour of an install that only ever connected a single account.
 */
export interface GithubConnection {
  /** [A-Z][A-Z0-9_]{0,23} — it becomes part of a vault key, so it is never raw input. */
  id: string;
  /** What the human calls it ("personal", "acme org"). Display only. */
  label: string;
  /** GitHub login the token resolved to when it was stored. */
  login: string;
  /** OAuth scopes GitHub reported (classic tokens only — fine-grained tokens report none). */
  scopes?: string[];
  createdAt: number;
}

const CONNECTION_ID_RE = /^[A-Z][A-Z0-9_]{0,23}$/;

/** Validates a connection id ([A-Z][A-Z0-9_]{0,23}) — it becomes a vault key. THROWS otherwise. PURE. */
export function assertGithubConnectionId(id: string): string {
  const v = String(id ?? "").trim();
  if (!CONNECTION_ID_RE.test(v)) {
    throw new Error(`invalid GitHub connection id (expected [A-Z][A-Z0-9_]{0,23}): '${id}'`);
  }
  return v;
}

/** A random connection id — the fallback when a seed does not derive a usable one. */
export function randomGithubConnectionId(): string {
  return `GH${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
}

/**
 * Derives a connection id from a seed (the GitHub login, usually): upper snake, max 24 chars. Falls
 * back to a random id when the seed derives nothing usable (starts with a digit, is empty, …). PURE.
 */
export function githubConnectionIdFor(seed: string): string {
  const base = String(seed ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24)
    .replace(/_+$/, "");
  return CONNECTION_ID_RE.test(base) ? base : randomGithubConnectionId();
}

/** Display label for a connection: trimmed, at most LABEL_MAX. Empty falls back to the login. PURE. */
export function sanitizeConnectionLabel(label: string | null | undefined, login: string): string {
  return String(label ?? "").trim().slice(0, LABEL_MAX) || String(login ?? "").trim() || "GitHub";
}

/**
 * Global board configuration (a single key in the document). Today it only holds the LABEL of the
 * default account (`~/.claude`, which has no record): the UI shows this instead of "default" in
 * dropdowns and chips. Empty/absent = the UI falls back to its own wording. Display only — it never
 * becomes a directory name or an env var in the runner.
 */
export interface BoardConfig {
  defaultAccountLabel?: string;
  defaultAccountBackup?: string;
}

/** Display label for the default account: trimmed, at most 40 chars. Empty -> undefined (clears). PURE. */
export const LABEL_MAX = 40;
export function sanitizeDefaultAccountLabel(label: string | null | undefined): string | undefined {
  const v = String(label ?? "").trim().slice(0, LABEL_MAX);
  return v || undefined;
}

/** A deleted card's browser slot, held until its browser is confirmed down (see BoardDoc). */
export interface BrowserSlotHold {
  cardId: string;
  slot: number;
}

const isBrowserSlotHold = (h: unknown): h is BrowserSlotHold =>
  typeof h === "object" && h !== null &&
  typeof (h as BrowserSlotHold).cardId === "string" && Number.isInteger((h as BrowserSlotHold).slot);

/**
 * One removal the runner owes. The `id` is what settles it: a NAME can be owed again while a removal
 * is running (deleted, recreated, deleted again), and that new debt is not paid by the old receipt.
 */
export interface McpDrop {
  name: string;
  id: string;
}

/**
 * A stored debt, or null. Documents written before the id existed hold bare names: each one gets a
 * DETERMINISTIC id (names were deduplicated then), so a reload between reading the debts and
 * settling them still settles the same entries.
 */
function parseMcpDrop(raw: unknown): McpDrop | null {
  if (typeof raw === "string") return { name: raw, id: `legacy:${raw}` };
  if (!raw || typeof raw !== "object") return null;
  const { name, id } = raw as Partial<McpDrop>;
  return typeof name === "string" && typeof id === "string" ? { name, id } : null;
}

export interface BoardDoc {
  config: BoardConfig;
  accounts: Account[];
  projects: Project[];
  cards: Card[];
  mcps: McpServer[];
  /**
   * DELETED MCPs whose removal from the runner's profiles is still owed. Recorded in the same write
   * that deletes the MCP, settled only once the runner has really removed it — see
   * `dropDeletedMcps` in services/mcp. Older documents have none (or bare names, see `parseMcpDrop`).
   */
  mcpDrops: McpDrop[];
  /**
   * Browser slots of DELETED cards whose Chromium is not confirmed down yet. A card leaves the board
   * before (project delete) or regardless of (runner down) its browser being stopped, and that
   * browser — logged-in sessions and all — keeps running on the slot's display/CDP port: handing the
   * slot to a new card would give that card's agent the deleted card's Chromium. Recorded in the
   * same write that removes the card, released by the purge once the stop went through
   * (`releaseBrowserSlot`), or by the orphan sweep's retry when it did not. Older documents have none.
   */
  browserSlotHolds: BrowserSlotHold[];
  /** GitHub accounts vibehub can clone as. Older documents have none — the field is filled on load. */
  githubConnections: GithubConnection[];
  /** Who else can reach which card or project. Empty on an install nobody has shared anything on. */
  shares: Share[];
}

interface OwnerMigrationMark {
  migratedAt?: number;
}

const OWNER_MIGRATION_MARK_FILE = dataPath("card-owner-migration.json");

const ownerMigrationStore = new JsonStore<OwnerMigrationMark>(
  OWNER_MIGRATION_MARK_FILE,
  () => ({}),
  (raw) => {
    const migratedAt = (raw as OwnerMigrationMark | null)?.migratedAt;
    return typeof migratedAt === "number" ? { migratedAt } : {};
  },
);

const store = new JsonStore<BoardDoc>(
  dataPath("board.json"),
  () => ({
    config: {}, accounts: [], projects: [], cards: [], mcps: [], mcpDrops: [], browserSlotHolds: [],
    githubConnections: [], shares: [],
  }),
  async (raw) => {
    const doc = raw as Partial<BoardDoc> | null;
    return {
      config: doc?.config && typeof doc.config === "object" ? doc.config : {},
      accounts: Array.isArray(doc?.accounts) ? doc.accounts : [],
      projects: Array.isArray(doc?.projects) ? doc.projects : [],
      cards: await cardRegistry.readCardsOfMigratedBoard(
        assignBrowserSlots(readCardWaits(readReviewFields(readModelPins(Array.isArray(doc?.cards) ? doc.cards : [])))),
      ),
      mcps: Array.isArray(doc?.mcps) ? doc.mcps : [],
      mcpDrops: Array.isArray(doc?.mcpDrops)
        ? (doc.mcpDrops as unknown[]).map(parseMcpDrop).filter((d): d is McpDrop => d !== null)
        : [],
      browserSlotHolds: rememberBrowserSlotHolds(Array.isArray(doc?.browserSlotHolds) ? doc.browserSlotHolds : []),
      githubConnections: Array.isArray(doc?.githubConnections) ? doc.githubConnections : [],
      shares: Array.isArray(doc?.shares) ? doc.shares : [],
    };
  },
);

/**
 * Rewrites each versioned pin (`claude-opus-5`) as its family alias, once, on load — so every reader
 * of `card.model` (the restart check, the `modelAt` stamp, the session pill) compares like with like.
 * A value that is not a model at all is left as it is: modelPin keeps it off the command line anyway.
 * Mutates and returns `cards`; the next mutation persists the rewrite.
 */
function readModelPins(cards: Card[]): Card[] {
  for (const card of cards) {
    const pin = modelPin(card.model);
    if (pin) card.model = pin;
  }
  return cards;
}

/**
 * The PR-review fields of a card read from disk: `prs` and `reviewOf` are optional (a board.json
 * from before the review has neither), and one that is there but malformed — a hand edit — is
 * dropped instead of reaching `card.prs.find`. Mutates and returns `cards`.
 */
function readReviewFields(cards: Card[]): Card[] {
  for (const card of cards) {
    if (card.prs !== undefined) {
      const valid = Array.isArray(card.prs) ? card.prs.filter(isCardPr) : [];
      // A merge mark that is not a time (a hand edit) is dropped; the PR itself stays.
      for (const pr of valid) {
        if (pr.mergedAt !== undefined && typeof pr.mergedAt !== "number") delete pr.mergedAt;
        if (pr.attached !== undefined && pr.attached !== true) delete pr.attached;
        if (pr.author !== undefined && typeof pr.author !== "string") delete pr.author;
        if (pr.title !== undefined && typeof pr.title !== "string") delete pr.title;
      }
      card.prs = valid.length > 0 ? valid : undefined;
    }
    if (card.reviewOf !== undefined && (typeof card.reviewOf !== "string" || !card.reviewOf)) card.reviewOf = undefined;
    if (card.pushBranch !== undefined && !isBranchName(card.pushBranch)) card.pushBranch = undefined;
    if (card.mergeOrder !== undefined && !cardRegistry.isMergeOrder(card.mergeOrder)) card.mergeOrder = undefined;
  }
  return cards;
}

function readCardWaits(cards: Card[]): Card[] {
  for (const card of cards) {
    if (card.waitingFor !== undefined) card.waitingFor = parseCardWait(card.waitingFor);
  }
  return cards;
}

function isBranchName(v: unknown): boolean {
  try {
    return typeof v === "string" && assertBranchName(v) === v;
  } catch {
    return false;
  }
}

function isCardPr(v: unknown): v is CardPr {
  const pr = v as Partial<CardPr> | null;
  return !!pr && typeof pr === "object" && Number.isInteger(pr.number) && typeof pr.url === "string"
    && typeof pr.base === "string" && typeof pr.branch === "string" && typeof pr.openedAt === "number";
}

/**
 * Gives every card that has no valid slot of its own one nobody else holds, and reports every
 * card's slot to the port table. THREE passes, each one a claim stronger than the next:
 *
 *  1. a slot already stored on the card — kept, so a card older than the field can never take a
 *     slot from one that has it. A slot two cards claim (a hand-edited board.json) stays with the
 *     first and the second falls through;
 *  2. the HASHED slot of each card without one, while still free — that is where its Chromium has
 *     been running since before slots were allocated;
 *  3. only the cards whose hashed slot was taken get the lowest free one.
 *
 * Folding 2 and 3 into one pass in file order handed a colliding legacy card the lowest free slot
 * BEFORE a legacy card further down claimed it as its hashed one — with that card's browser already
 * up there, the first card's agent drove the other's logged-in Chromium: the very bug allocating
 * slots exists to close. Mutates and returns `cards` — it runs on load and the next mutation
 * persists what it allocated.
 */
function assignBrowserSlots(cards: Card[]): Card[] {
  const taken = new Set<number>();
  const claim = (card: Card, slot: number): void => {
    card.browserSlot = slot;
    taken.add(slot);
    rememberBrowserSlot(card.id, slot);
  };
  const missing: Card[] = [];
  for (const card of cards) {
    const slot = card.browserSlot;
    if (typeof slot === "number" && Number.isInteger(slot) && slot >= 0 && slot < SLOT_SPACE && !taken.has(slot)) {
      claim(card, slot);
    } else {
      missing.push(card);
    }
  }
  const collided: Card[] = [];
  for (const card of missing) {
    const hashed = cardBrowserSlot(card.id);
    if (taken.has(hashed)) collided.push(card);
    else claim(card, hashed);
  }
  for (const card of collided) claim(card, allocateBrowserSlot(card.id, taken));
  return cards;
}

/**
 * The valid holds, each reported to the port table: after a restart a deleted card is in no card
 * list, and stopping its browser by the HASHED slot (the table's fallback) would aim at another
 * display and leave the logged-in Chromium on the held one running — see `retryBrowserSlotHolds`.
 */
function rememberBrowserSlotHolds(raw: unknown[]): BrowserSlotHold[] {
  const holds = raw.filter(isBrowserSlotHold);
  for (const hold of holds) rememberBrowserSlot(hold.cardId, hold.slot);
  return holds;
}

/**
 * The slots a new card must not be handed: the board's cards', and the deleted cards' whose
 * browser may still be running there (`browserSlotHolds`).
 */
function takenBrowserSlots(doc: Pick<BoardDoc, "cards" | "browserSlotHolds">): Set<number> {
  return new Set([
    ...doc.cards.flatMap((c) => (c.browserSlot === undefined ? [] : [c.browserSlot])),
    ...doc.browserSlotHolds.map((h) => h.slot),
  ]);
}

/** Holds the slots of cards leaving the board, in the same write (see BoardDoc.browserSlotHolds). */
function holdBrowserSlots(doc: BoardDoc, cards: readonly Card[]): void {
  for (const card of cards) {
    if (card.browserSlot !== undefined) doc.browserSlotHolds.push({ cardId: card.id, slot: card.browserSlot });
  }
}

/** Drops the in-memory cache. Tests only. */
export function resetForTesting(): void {
  store.resetForTesting();
}

// ---------------------------------------------------------------------------
// Derivations and validation (pure)
// ---------------------------------------------------------------------------

/** kebab-case that is safe for a shell and a filesystem (accents stripped; empty -> "card"). PURE. */
export function kebab(s: string): string {
  const base = String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return base || "card";
}

/** Worktree slug of a card: kebab of the title + "-" + the first 4 chars of the id. Charset [a-z0-9-]. PURE. */
export function worktreeSlugFor(title: string, id: string): string {
  return `${kebab(title)}-${id.slice(0, 4)}`;
}

/** tmux session of a card: "card-" + the first 8 chars of the id (a uuid is pure hex there). PURE. */
export function tmuxSessionFor(id: string): string {
  return `card-${id.slice(0, 8)}`;
}

const ACCOUNT_SLUG_RE = /^[a-z0-9-]{2,30}$/;

/**
 * A sane account slug ([a-z0-9-]{2,30}). It becomes a directory name under `~/.claude-profiles/<slug>`
 * in the runner, so it NEVER passes through unchecked: THROWS when invalid. "default" is RESERVED
 * (the default account is the ABSENCE of a slug — `~/.claude` — and never has a record). PURE.
 */
export function assertAccountSlug(slug: string): string {
  const v = String(slug ?? "").trim();
  if (!ACCOUNT_SLUG_RE.test(v)) throw new Error(`invalid account slug (expected [a-z0-9-]{2,30}): '${slug}'`);
  if (v === "default") throw new Error("'default' is reserved — the default account is the absence of an account");
  return v;
}

/** Slug derived from an account NAME (kebab, max 30, no dangling dashes). THROWS when it cannot. PURE. */
export function accountSlugFor(name: string): string {
  const base = String(name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  if (base.length < 2) throw new Error(`invalid account name — does not derive a [a-z0-9-]{2,30} slug: '${name}'`);
  return assertAccountSlug(base);
}

/**
 * EFFECTIVE account of a card: the card's own, else the project default, else undefined (= the
 * runner's default account, `~/.claude`). PURE.
 */
export function effectiveAccountSlug(
  card: Pick<Card, "accountSlug">,
  project: Pick<Project, "defaultAccountSlug">,
): string | undefined {
  return card.accountSlug ?? project.defaultAccountSlug ?? undefined;
}

/** Sane branch name: [\w./-]{1,80}, not starting with "-" and without "..". THROWS otherwise. PURE. */
export function assertBranchName(branch: string): string {
  const v = String(branch ?? "").trim();
  if (!v || v.startsWith("-") || v.includes("..") || !/^[\w./-]{1,80}$/.test(v)) {
    throw new Error(`invalid branch name: '${branch}'`);
  }
  return v;
}

/** Claude session uuid (resumeSessionId) — becomes argv of `claude --resume`. THROWS otherwise. PURE. */
export function assertSessionId(id: string): string {
  const v = String(id ?? "").trim().toLowerCase();
  if (!UUID_RE.test(v)) throw new Error(`invalid resumeSessionId (expected a uuid): '${id}'`);
  return v;
}

const MCP_NAME_RE = /^[A-Za-z0-9_-]{2,40}$/;
const MCP_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const MCP_HEADER_RE = /^[A-Za-z0-9-]{1,60}$/;
const MCP_URL_RE = /^https?:\/\/[^\s"'`$\\]{1,300}$/;

/** MCP server name ([A-Za-z0-9_-]{2,40}) — becomes argv of `claude mcp`. THROWS otherwise. PURE. */
export function assertMcpName(name: string): string {
  const v = String(name ?? "").trim();
  if (!MCP_NAME_RE.test(v)) throw new Error(`invalid MCP name (expected [A-Za-z0-9_-]{2,40}): '${name}'`);
  return v;
}

const CLONE_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/;

/** Clone URL: only https://github.com/owner/repo(.git). THROWS otherwise. PURE. */
export function assertCloneUrl(url: string): string {
  const v = String(url ?? "").trim();
  if (!CLONE_URL_RE.test(v)) {
    throw new Error(`invalid cloneUrl (expected https://github.com/owner/repo[.git]): '${url}'`);
  }
  return v;
}

/** repoFullName "owner/repo". THROWS otherwise. PURE. */
export function assertRepoFullName(full: string): string {
  const v = String(full ?? "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(v)) throw new Error(`invalid repoFullName (expected owner/repo): '${full}'`);
  return v;
}

// ---------------------------------------------------------------------------
// The mirror rule (pure)
// ---------------------------------------------------------------------------

/**
 * THE MIRROR RULE — the column a card lands in after a status reported by the hooks. Only `working`
 * and `waiting` mirror; `backlog`, `paused` and `done` are STICKY (a status never moves a card out
 * of them). PURE.
 */
export function columnAfterStatus(current: BoardColumn, status: CardStatus): BoardColumn {
  if (current !== "working" && current !== "waiting") return current;
  return status === "working" ? "working" : "waiting";
}

/**
 * The column a card lands in after its terminal is OPENED: `backlog` OR `paused` -> `waiting` (work
 * resumes — a freshly attached terminal is waiting for the user to type). `done` never leaves `done`
 * on reopen; `working`/`waiting` stay where they are. PURE.
 */
export function columnAfterOpen(current: BoardColumn): BoardColumn {
  return current === "backlog" || current === "paused" ? "waiting" : current;
}

/**
 * REACTIVATION BY ACTIVITY: a `working` report on a card in `done` proves the work came back — it
 * leaves `done` and goes to `working`. Only `working` reactivates: `waiting` (SessionStart / Stop /
 * Notification, which fire without anybody asking for anything) never moves a card out of
 * done/backlog, so the mirror rule stays intact. PURE.
 *
 * A PAUSE IS NOT REACTIVATED BY A HOOK, and that is the whole point of this rule's shape.
 *
 * It used to include `pausedAt` / `paused`, on the premise that a `working` report means "the user
 * typed a prompt in that terminal". That premise is false at exactly the wrong moment: ending a
 * session makes the dying Claude — the tmux one and, on a native-chat card, the SDK driver — fire
 * its own hooks on the way out. Those land AFTER `pausedAt` was stamped, so the card reactivated
 * itself: paused, then `working`, then `waiting` when the last hook arrived. That is the card that
 * "went back to Waiting on its own" and never stayed paused, however many times it was clicked.
 *
 * So leaving a pause is now always something a PERSON does — opening the card, dragging it out of
 * the column — never something a report does. A hook cannot undo a decision it does not know about.
 */
export function reactivatesOnActivity(
  card: Pick<Card, "column" | "pausedAt"> & { status?: CardStatus | null },
  status: CardStatus,
): boolean {
  if (card.pausedAt) return false;
  // Only a NEW turn (idle -> working) brings the card back. The agent that marks itself done
  // (`vibehub_move_cards`) does so IN THE MIDDLE of the turn, and each of its following tools fires a
  // `working` (PreToolUse): without this the card left `done` the very next instant, and the "concluído"
  // never stuck (production, 2026-10-20). `card.status` here is the one from BEFORE the report.
  if (card.status === "working") return false;
  return status === "working" && card.column === "done";
}

/**
 * What a card EDIT has to do to the runner, beyond writing the record — the rule behind dragging a
 * card between columns:
 *
 *  - `pause`: it is going INTO `paused`, and it has a session to end (`openedAt`). A card that was
 *    never opened has nothing running, so it just moves.
 *  - `resume`: a card that HAD a session and no longer has one — paused, or hibernated by the idle
 *    sweep — going into a LIVE column, `waiting` or `working`. That is what "take this off the
 *    shelf" means, so the session comes back. `backlog` and `done` are not live columns: a card
 *    dropped there stays dormant.
 *  - `none`: everything else (a rename, an account switch, a move between live columns, and a
 *    PENDING pause dragged back out — its session never died, so there is nothing to bring back).
 *
 * PURE/testable — the side effects belong to the route.
 */
export type CardMoveEffect = "pause" | "resume" | "none";

export function cardMoveEffect(
  before: Pick<Card, "column" | "openedAt" | "pausedAt" | "hibernatedAt">,
  patch: Pick<UpdateCardInput, "column">,
): CardMoveEffect {
  const target = patch.column;
  if (!target || target === before.column) return "none";
  if (target === "paused") return before.openedAt ? "pause" : "none";
  const live = target === "waiting" || target === "working";
  if (live && before.openedAt && !hasLiveSession(before)) return "resume";
  return "none";
}

/**
 * A card with a LIVE session in the runner: it has been opened (`openedAt`), is not paused (an
 * effective pause kills the session and stamps `pausedAt`) and is not HIBERNATED (the idle sweep
 * killed the session and left the card where it was). A card in `paused` that STILL has a live
 * session is a PENDING pause (moved there while Claude was working; it waits for Claude to finish). PURE.
 */
export function hasLiveSession(c: Pick<Card, "openedAt" | "pausedAt" | "hibernatedAt">): boolean {
  return !!c.openedAt && !c.pausedAt && !c.hibernatedAt;
}

/**
 * PURE pause decision when MOVING a card into `paused`: end the session right away only when the card
 * is NOT `working` (idle = "waiting" or no status at all). `working` -> do NOT end it now: it becomes a
 * PENDING pause (the session lives on until Claude finishes; the status hook ends it then). The caller
 * still checks whether there is a live session worth ending. PURE.
 */
export function shouldEndSessionOnMove(currentStatus: CardStatus | null | undefined): boolean {
  return currentStatus !== "working";
}

/**
 * PURE pause decision when a hook STATUS arrives: carry out the PENDING pause once Claude finishes —
 * `newStatus` stops being `working`, the card sits in `paused`, and it still has a live session. This
 * is the "wait for it to finish, then pause" half. Idempotent by construction: once the session is
 * gone (liveSession=false) it returns false. PURE.
 */
export function shouldEndSessionOnStatus(
  newStatus: CardStatus,
  currentColumn: BoardColumn,
  liveSession: boolean,
): boolean {
  return newStatus !== "working" && currentColumn === "paused" && liveSession;
}

/**
 * PURE restart decision for a PENDING brain/MCP update when a hook STATUS arrives: carry the restart
 * out once Claude finishes — `newStatus` stops being `working`, the card HAS a pending restart, and it
 * still has a live session. It mirrors `shouldEndSessionOnStatus`; the side effect (restartCard)
 * belongs to the hook ROUTE, not here.
 *
 * A PAUSE BEATS IT: when a pending pause is also due, the route takes the shouldEndSessionOnStatus
 * branch (ending the session) and never reaches the restart — restarting something that is about to
 * sleep is wasted work — and applyCardStatus already drops the pending flag in that case. Idempotent
 * by construction: once the session is gone (liveSession=false) it returns false. PURE.
 */
export function shouldRestartOnStatus(
  newStatus: CardStatus,
  hasPending: boolean,
  liveSession: boolean,
): boolean {
  return newStatus !== "working" && hasPending && liveSession;
}

// ---------------------------------------------------------------------------
// Ordering helpers (pure)
// ---------------------------------------------------------------------------

/** Renumbers the given columns of a project as 0..n-1, in place, keeping the relative order. */
function normalizeColumns(cards: Card[], projectId: string, columns: BoardColumn[]): void {
  for (const col of columns) {
    cards
      .filter((c) => c.projectId === projectId && c.column === col && !cardRegistry.isCentralCard(c))
      .sort((a, b) => a.position - b.position)
      .forEach((c, i) => {
        c.position = i;
      });
  }
}

/** Who hears that a card ENTERED `done` (services/events/cardEvents.ts) — told after the change is applied. */
type ConcludedSink = (cardId: string) => void;
const concludedSinks = new Set<ConcludedSink>();

export function onCardConcluded(sink: ConcludedSink): () => void {
  concludedSinks.add(sink);
  return () => concludedSinks.delete(sink);
}

type WaitsReadySink = (waitingCardIds: string[]) => void;
const waitsReadySinks = new Set<WaitsReadySink>();

export function onWaitsReady(sink: WaitsReadySink): () => void {
  waitsReadySinks.add(sink);
  return () => waitsReadySinks.delete(sink);
}

function announceWaitsReady(waitingCardIds: string[]): void {
  if (waitingCardIds.length === 0) return;
  queueMicrotask(() => { for (const sink of waitsReadySinks) sink(waitingCardIds); });
}

function pauseHoldsWake(card: Card): boolean {
  return !!card.pausedAt || card.column === "paused";
}

function announceWaitReleasedFromPause(card: Card): void {
  if (card.waitingFor?.readyAt !== undefined && !pauseHoldsWake(card)) announceWaitsReady([card.id]);
}

/**
 * Puts the card in the target column at the requested (clamped) position, renumbering both columns.
 * `now` is the instant of the whole mutation: the caller stamps `updatedAt` with the same value, so a
 * clock tick between the two never leaves `updatedAt` a millisecond after `doneAt` (the retention
 * reads the newest stamp, and that millisecond kept a card alive past its day).
 */
function placeCard(cards: Card[], card: Card, column: BoardColumn, now: number, position?: number): void {
  const from = card.column;
  // The "done since" clock, stamped at the single funnel every column change goes through (the
  // patch, the mirror rule, the pause). Only CROSSING the border counts: reordering inside `done`
  // must not buy a finished card another six months, and leaving `done` throws the stamp away.
  if (column === "done") {
    if (from !== "done") {
      card.doneAt = now;
      // Told on the next microtask: placeCard runs inside a mutation, which must finish first.
      queueMicrotask(() => { for (const sink of concludedSinks) sink(card.id); });
      card.waitingFor = undefined;
      announceWaitsReady(markWaitsReady(cards, card.id, { outcome: "concluded" }, now));
    }
  } else if (card.doneAt !== undefined) {
    card.doneAt = undefined;
  }
  const parked = (c: BoardColumn) => c === "done" || c === "paused";
  if (parked(column) && !parked(from)) card.parkedAt = now;
  card.column = column;
  if (from === "paused") announceWaitReleasedFromPause(card);
  const dest = cards
    .filter((c) => c.projectId === card.projectId && c.column === column && c.id !== card.id && !cardRegistry.isCentralCard(c))
    .sort((a, b) => a.position - b.position);
  const at = position === undefined ? dest.length : Math.max(0, Math.min(Math.trunc(position), dest.length));
  if (!cardRegistry.isCentralCard(card)) dest.splice(at, 0, card);
  dest.forEach((c, i) => {
    c.position = i;
  });
  if (from !== column) normalizeColumns(cards, card.projectId, [from]);
}

/**
 * Sorts projects by `position` (ascending), falling back to `createdAt` when `position` is absent
 * (a project written before the field existed) — numbered ones first, unnumbered ones at the end by
 * creation time. Stable final tiebreak by id. Does NOT mutate the input. PURE.
 */
export function sortProjects<T extends { id: string; position?: number; createdAt: number }>(projects: T[]): T[] {
  return [...projects].sort((a, b) => {
    const aHas = Number.isFinite(a.position);
    const bHas = Number.isFinite(b.position);
    if (aHas && bHas) {
      return (a.position as number) - (b.position as number) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    }
    if (aHas) return -1;
    if (bHas) return 1;
    return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  });
}

/**
 * Renumbers project `position` as 0..n-1 in the canonical order (sortProjects), IN PLACE. Returns
 * true when something actually changed (so the caller can decide whether persisting is worth it).
 */
export function normalizeProjectPositions(projects: Project[]): boolean {
  let changed = false;
  sortProjects(projects).forEach((p, i) => {
    if (p.position !== i) {
      p.position = i;
      changed = true;
    }
  });
  return changed;
}

/**
 * Moves project `id` to `position` (clamped to 0..n-1) and renumbers everything 0..n-1. IN PLACE.
 * THROWS when the id does not exist. Same mechanics as placeCard, but on a flat list (no columns).
 */
export function placeProject(projects: Project[], id: string, position: number): void {
  const target = projects.find((p) => p.id === id);
  if (!target) throw new Error("project not found");
  const rest = sortProjects(projects).filter((p) => p.id !== id);
  const at = Math.max(0, Math.min(Math.trunc(position), rest.length));
  rest.splice(at, 0, target);
  rest.forEach((p, i) => {
    p.position = i;
  });
}

/** A slug that is both valid AND known to the document. THROWS "does not exist" when unknown. */
function requireAccountSlug(doc: BoardDoc, slug: string): string {
  const v = assertAccountSlug(slug);
  if (!doc.accounts.some((a) => a.slug === v)) throw new Error(`account '${v}' does not exist`);
  return v;
}

/** Same idea for a GitHub connection: the id must be shaped AND must exist in this document. */
function requireGithubConnectionId(doc: BoardDoc, id: string): string {
  const v = assertGithubConnectionId(id);
  if (!doc.githubConnections.some((c) => c.id === v)) {
    throw new Error(`GitHub connection '${v}' does not exist`);
  }
  return v;
}

// ---------------------------------------------------------------------------
// GitHub connections
// ---------------------------------------------------------------------------

/** Every stored GitHub account, in the order they were connected (the first one is the default). */
export async function listGithubConnections(): Promise<GithubConnection[]> {
  return (await store.load()).githubConnections;
}

export async function getGithubConnection(id: string): Promise<GithubConnection | undefined> {
  return (await store.load()).githubConnections.find((c) => c.id === id);
}

export interface AddGithubConnectionInput {
  /** Preferred id. Absent = derived from the login. Made unique against what is already stored. */
  id?: string;
  label?: string;
  login: string;
  scopes?: string[];
}

/**
 * Registers a GitHub account. The id is derived from the login when none is given, and de-duplicated
 * with a numeric suffix — two tokens for the same login are a legitimate thing to have (a personal
 * token and a fine-grained one scoped to an org's repos).
 *
 * This only records the IDENTITY; storing the token under `GITHUB_TOKEN_<id>` is the caller's job
 * (services/github/client.ts), which is also the only place that ever holds the secret.
 */
export async function addGithubConnection(input: AddGithubConnectionInput): Promise<GithubConnection> {
  const login = String(input.login ?? "").trim();
  if (!login) throw new Error("login is required");
  const wanted = input.id ? assertGithubConnectionId(input.id) : githubConnectionIdFor(login);
  return store.mutate((doc) => {
    let id = wanted;
    for (let n = 2; doc.githubConnections.some((c) => c.id === id); n += 1) {
      const suffix = `_${n}`;
      id = `${wanted.slice(0, 24 - suffix.length)}${suffix}`;
    }
    const connection: GithubConnection = {
      id,
      label: sanitizeConnectionLabel(input.label, login),
      login,
      ...(input.scopes?.length ? { scopes: input.scopes } : {}),
      createdAt: Date.now(),
    };
    doc.githubConnections.push(connection);
    return connection;
  });
}

/** Refreshes the identity of an existing connection (a token was replaced). */
export async function updateGithubConnection(
  id: string,
  patch: { label?: string; login?: string; scopes?: string[] },
): Promise<GithubConnection> {
  const v = assertGithubConnectionId(id);
  return store.mutate((doc) => {
    const idx = doc.githubConnections.findIndex((c) => c.id === v);
    if (idx < 0) throw new Error("GitHub connection not found");
    const current = doc.githubConnections[idx]!;
    const login = patch.login?.trim() || current.login;
    const next: GithubConnection = {
      ...current,
      login,
      label: patch.label !== undefined ? sanitizeConnectionLabel(patch.label, login) : current.label,
      ...(patch.scopes !== undefined ? { scopes: patch.scopes.length ? patch.scopes : undefined } : {}),
    };
    doc.githubConnections[idx] = next;
    return next;
  });
}

/**
 * Removes a GitHub account. REFUSES while any project still points at it — dropping it blindly would
 * leave projects with a credential that no longer exists and every clone would fail at open time.
 */
export async function removeGithubConnection(id: string): Promise<GithubConnection> {
  const v = assertGithubConnectionId(id);
  return store.mutate((doc) => {
    const found = doc.githubConnections.find((c) => c.id === v);
    if (!found) throw new Error("GitHub connection not found");
    const used = doc.projects.filter((p) => p.githubConnectionId === v);
    if (used.length > 0) {
      throw new Error(
        `GitHub account '${found.label}' is in use by ${used.length} project(s) — point them at another account first`,
      );
    }
    doc.githubConnections = doc.githubConnections.filter((c) => c.id !== v);
    return found;
  });
}

/** Drops EVERY connection (the "disconnect GitHub" button) and reports which ids went. */
export async function clearGithubConnections(): Promise<GithubConnection[]> {
  return store.mutate((doc) => {
    const gone = doc.githubConnections;
    doc.githubConnections = [];
    for (const p of doc.projects) delete p.githubConnectionId;
    return gone;
  });
}

// ---------------------------------------------------------------------------
// Global config
// ---------------------------------------------------------------------------

/** Global board config (today only the default-account label). A fresh document = an empty object. */
export async function getConfig(): Promise<BoardConfig> {
  return (await store.load()).config ?? {};
}

/**
 * Stores the display label of the default account (trimmed, <= 40; empty/null CLEARS it). Display
 * only — it never becomes a directory name or an env var in the runner.
 */
export async function setDefaultAccountLabel(label: string | null | undefined): Promise<BoardConfig> {
  const clean = sanitizeDefaultAccountLabel(label);
  return store.mutate((doc) => {
    if (clean) assertAccountNameFree(doc, clean, DEFAULT_ACCOUNT_OWNER);
    doc.config = { ...doc.config, defaultAccountLabel: clean };
    return doc.config;
  });
}

// ---------------------------------------------------------------------------
// Claude accounts
// ---------------------------------------------------------------------------

const DEFAULT_ACCOUNT_OWNER = "default";

function assertAccountNameFree(doc: BoardDoc, name: string, ownerSlug: string): void {
  const nameKey = name.trim().toLocaleLowerCase();
  const takenNames = [
    ...doc.accounts.map((account) => ({ ownerSlug: account.slug, name: account.name })),
    ...(doc.config.defaultAccountLabel ? [{ ownerSlug: DEFAULT_ACCOUNT_OWNER, name: doc.config.defaultAccountLabel }] : []),
  ].map((taken) => ({ ownerSlug: taken.ownerSlug, nameKey: taken.name.trim().toLocaleLowerCase() }));
  const keepsOwnName = takenNames.some((taken) => taken.ownerSlug === ownerSlug && taken.nameKey === nameKey);
  if (keepsOwnName) return;
  const clash = takenNames.some((taken) => taken.ownerSlug !== ownerSlug && taken.nameKey === nameKey);
  if (clash) throw new Error("account name is already in use");
}

export async function assertDefaultAccountLabelFree(label: string | null | undefined): Promise<void> {
  const clean = sanitizeDefaultAccountLabel(label);
  if (clean) assertAccountNameFree(await store.load(), clean, DEFAULT_ACCOUNT_OWNER);
}

export async function listAccounts(): Promise<Account[]> {
  return (await store.load()).accounts;
}

export async function createAccount(input: { name: string }): Promise<Account> {
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("name is required");
  const slug = accountSlugFor(name);
  return store.mutate((doc) => {
    if (doc.accounts.some((a) => a.slug === slug)) throw new Error(`account '${slug}' already exists`);
    assertAccountNameFree(doc, name, slug);
    const account: Account = { slug, name, createdAt: Date.now() };
    doc.accounts.push(account);
    return account;
  });
}

export async function renameAccount(slug: string, name: string): Promise<Account> {
  const accountSlug = assertAccountSlug(slug);
  const trimmedName = String(name ?? "").trim();
  if (!trimmedName) throw new Error("name is required");
  return store.mutate((doc) => {
    const account = doc.accounts.find((candidate) => candidate.slug === accountSlug);
    if (!account) throw new Error("account not found");
    assertAccountNameFree(doc, trimmedName, accountSlug);
    account.name = trimmedName;
    return account;
  });
}

function findAccountOrDefault(doc: BoardDoc, accountSlug: string): Account | typeof DEFAULT_ACCOUNT_SLUG {
  if (accountSlug === DEFAULT_ACCOUNT_SLUG) return DEFAULT_ACCOUNT_SLUG;
  const slug = assertAccountSlug(accountSlug);
  const account = doc.accounts.find((candidate) => candidate.slug === slug);
  if (!account) throw new Error("account not found");
  return account;
}

export const accountRegistry = {
  async assertKnownAccount(accountSlug: string): Promise<void> {
    findAccountOrDefault(await store.load(), accountSlug);
  },
};

function accountSlugOf(account: Account | typeof DEFAULT_ACCOUNT_SLUG): string {
  return account === DEFAULT_ACCOUNT_SLUG ? account : account.slug;
}

function accountBackups(doc: BoardDoc): Map<string, string> {
  const named = doc.accounts.flatMap((account) => (account.backupAccountSlug ? [[account.slug, account.backupAccountSlug] as const] : []));
  const fromDefault = doc.config.defaultAccountBackup ? [[DEFAULT_ACCOUNT_SLUG, doc.config.defaultAccountBackup] as const] : [];
  return new Map([...named, ...fromDefault]);
}

export async function readAccountBackups(): Promise<Map<string, string>> {
  return accountBackups(await store.load());
}

export async function setAccountBackup(
  accountSlug: string,
  backupAccountSlug: string | null,
): Promise<{ accountSlug: string; backupAccountSlug: string | null }> {
  return store.mutate((doc) => {
    const account = findAccountOrDefault(doc, accountSlug);
    const backup = backupAccountSlug === null ? null : accountSlugOf(findAccountOrDefault(doc, backupAccountSlug));
    if (backup === accountSlugOf(account)) throw new Error("an account cannot be its own backup");
    if (account === DEFAULT_ACCOUNT_SLUG) {
      const { defaultAccountBackup: _previous, ...rest } = doc.config;
      doc.config = backup === null ? rest : { ...rest, defaultAccountBackup: backup };
    } else if (backup === null) {
      delete account.backupAccountSlug;
    } else {
      account.backupAccountSlug = backup;
    }
    return { accountSlug: accountSlugOf(account), backupAccountSlug: backup };
  });
}

/**
 * Removes an account. REFUSES ("in use") while a work card or project still references the slug (a project central is detached instead) —
 * removing it blindly would leave a dangling reference and break the next open of those cards.
 */
export async function removeAccount(slug: string): Promise<Account> {
  const v = assertAccountSlug(slug);
  return store.mutate((doc) => {
    const found = doc.accounts.find((a) => a.slug === v);
    if (!found) throw new Error("account not found");
    const workCards = doc.cards.filter((card) => !cardRegistry.isCentralCard(card));
    const cards = workCards.filter((c) => c.accountSlug === v).length;
    const projects = doc.projects.filter((p) => p.defaultAccountSlug === v).length;
    if (cards > 0 || projects > 0) {
      throw new Error(
        `account '${v}' is in use by ${cards} card(s) and ${projects} project(s) — move them to another account first`,
      );
    }
    const backedUp = [...accountBackups(doc)].filter(([, backup]) => backup === v).map(([account]) => account);
    if (backedUp.length > 0) {
      throw new Error(`account '${v}' is the backup of ${backedUp.join(", ")} — pick another backup first`);
    }
    const lentCards = workCards.filter((card) => card.accountLoan?.originalEffectiveAccount === v).length;
    if (lentCards > 0) {
      throw new Error(`${lentCards} card(s) are borrowed from account '${v}' — return them first`);
    }
    cardRegistry.detachCentralsFromAccount(doc, v, Date.now());
    doc.accounts = doc.accounts.filter((a) => a.slug !== v);
    return found;
  });
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function listProjects(): Promise<Project[]> {
  const doc = await store.load();
  const sorted = sortProjects(doc.projects);
  // First load (older projects with no `position`) or drift (a gap left by a delete): normalize
  // 0..n-1 and PERSIST — but only when needed, so a plain listing stays a pure read.
  if (!sorted.some((p, i) => p.position !== i)) return sorted;
  return store.mutate((d) => {
    normalizeProjectPositions(d.projects);
    return sortProjects(d.projects);
  });
}

export async function getProject(id: string): Promise<Project | undefined> {
  return (await store.load()).projects.find((p) => p.id === id);
}

export interface CreateProjectInput {
  name: string;
  repoFullName?: string;
  cloneUrl?: string;
  baseBranch?: string;
  /** Default Claude account for the cards. Absent/empty = the runner's default account. */
  defaultAccountSlug?: string;
  /** GitHub account the repository belongs to. Absent/empty = the first connection. */
  githubConnectionId?: string;
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("name is required");
  const repoFullName = input.repoFullName?.trim() ? assertRepoFullName(input.repoFullName) : undefined;
  const cloneUrl = input.cloneUrl?.trim() ? assertCloneUrl(input.cloneUrl) : undefined;
  const baseBranch = assertBranchName(input.baseBranch?.trim() || "dev");

  return store.mutate((doc) => {
    const project: Project = {
      id: randomUUID(),
      name,
      repoFullName,
      cloneUrl,
      baseBranch,
      // Whether the account exists can only be checked with the document at hand — hence in here.
      defaultAccountSlug: input.defaultAccountSlug?.trim()
        ? requireAccountSlug(doc, input.defaultAccountSlug)
        : undefined,
      githubConnectionId: input.githubConnectionId?.trim()
        ? requireGithubConnectionId(doc, input.githubConnectionId)
        : undefined,
      // Goes to the END of the sidebar (after normalization the existing ones are 0..n-1, so the new one is n).
      position: doc.projects.length,
      createdAt: Date.now(),
    };
    doc.projects.push(project);
    return project;
  });
}

/**
 * Reorders the sidebar: puts project `id` at `position` and renumbers everything 0..n-1. Returns the
 * already-sorted list. THROWS when `position` is not an integer >= 0, or when the id does not exist.
 */
export async function reorderProject(id: string, position: number): Promise<Project[]> {
  if (!Number.isInteger(position) || position < 0) throw new Error("invalid position (expected an integer >= 0)");
  return store.mutate((doc) => {
    if (!doc.projects.some((p) => p.id === id)) throw new Error("project not found");
    // Guarantee the 0..n-1 baseline (covers older projects with no `position`) before moving.
    normalizeProjectPositions(doc.projects);
    placeProject(doc.projects, id, position);
    return sortProjects(doc.projects);
  });
}

export interface UpdateProjectInput {
  name?: string;
  repoFullName?: string | null;
  cloneUrl?: string | null;
  baseBranch?: string;
  /** null or "" = CLEAR (back to the runner's default account); a string = an existing account. */
  defaultAccountSlug?: string | null;
  /** null or "" = CLEAR (back to the first connection); a string = an existing connection. */
  githubConnectionId?: string | null;
}

export async function updateProject(id: string, patch: UpdateProjectInput): Promise<Project> {
  return store.mutate((doc) => {
    const idx = doc.projects.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error("project not found");
    const current = doc.projects[idx]!;
    const next: Project = { ...current };
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name) throw new Error("name cannot be empty");
      next.name = name;
    }
    // repoFullName/cloneUrl: null or "" = CLEAR (the project becomes a scratch project); a string is validated.
    if (patch.repoFullName !== undefined) {
      next.repoFullName = patch.repoFullName?.trim() ? assertRepoFullName(patch.repoFullName) : undefined;
    }
    if (patch.cloneUrl !== undefined) {
      next.cloneUrl = patch.cloneUrl?.trim() ? assertCloneUrl(patch.cloneUrl) : undefined;
    }
    if (patch.baseBranch !== undefined) next.baseBranch = assertBranchName(patch.baseBranch);
    // defaultAccountSlug: null or "" = CLEAR (default account); a string must exist.
    if (patch.defaultAccountSlug !== undefined) {
      next.defaultAccountSlug = patch.defaultAccountSlug?.trim()
        ? requireAccountSlug(doc, patch.defaultAccountSlug)
        : undefined;
    }
    // githubConnectionId: null or "" = CLEAR (back to the first connection); a string must exist.
    if (patch.githubConnectionId !== undefined) {
      next.githubConnectionId = patch.githubConnectionId?.trim()
        ? requireGithubConnectionId(doc, patch.githubConnectionId)
        : undefined;
    }
    doc.projects[idx] = next;
    return next;
  });
}

/** What `removeProject` gives back: the project that was deleted plus the cards that went with it. */
export interface RemovedProject {
  project: Project;
  /** The project's cards, removed in the same mutation. The caller still has to tear down their runner workspaces. */
  cards: Card[];
}

/**
 * Removes a project AND every card that belonged to it — a card without a project is unreachable on
 * the board, so orphaning them would only leak state. The removed cards come back in the result so
 * the caller can kill their tmux sessions and worktrees in the runner. The remaining projects are
 * renumbered 0..n-1 so the sidebar keeps no gap.
 */
export async function removeProject(id: string): Promise<RemovedProject> {
  const removed = await store.mutate((doc) => {
    const project = doc.projects.find((p) => p.id === id);
    if (!project) throw new Error("project not found");
    const cards = doc.cards.filter((c) => c.projectId === id);
    doc.cards = doc.cards.filter((c) => c.projectId !== id);
    holdBrowserSlots(doc, cards);
    doc.projects = doc.projects.filter((p) => p.id !== id);
    // The shares of the project AND of every card that went with it: a share pointing at something
    // that no longer exists is a permission nobody can see and nobody can revoke.
    const gone = new Set<string>([id, ...cards.map((c) => c.id)]);
    doc.shares = doc.shares.filter((s) => !gone.has(s.targetId));
    normalizeProjectPositions(doc.projects);
    return { project, cards };
  });
  if (removed.cards.length > 0) {
    logger.info({ projectId: id, cards: removed.cards.length }, "project removed with its cards");
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

const COLUMN_IDX: Record<BoardColumn, number> = { backlog: 0, waiting: 1, working: 2, paused: 3, done: 4 };

export async function listCards(projectId: string): Promise<Card[]> {
  return (await store.load()).cards
    .filter((c) => c.projectId === projectId)
    .sort((a, b) => COLUMN_IDX[a.column] - COLUMN_IDX[b.column] || a.position - b.position);
}

export async function getCard(id: string): Promise<Card | undefined> {
  return (await store.load()).cards.find((c) => c.id === id);
}

/** The card and its project, for a caller that cannot go on without both. Throws when either is gone. */
export async function getCardWithProject(cardId: string): Promise<{ card: Card; project: Project }> {
  const card = await getCard(cardId);
  if (!card) throw new Error("card not found");
  const project = await getProject(card.projectId);
  if (!project) throw new Error("project for this card not found");
  return { card, project };
}

/** EVERY card of every project, unordered. Used by bulk operations such as "restart everything". */
export async function listAllCards(): Promise<Card[]> {
  return (await store.load()).cards;
}

export interface CreateCardInput {
  projectId: string;
  title: string;
}

/**
 * What only the SERVER decides about a new card — the third argument of {@link createCard}, which no
 * route fills from a request body (the second one, `fields`, is what the POST hands over). Kept apart
 * from `UpdateCardInput` so `reviewOf` can never be set or cleared by an HTTP edit.
 */
interface ServerCardInit {
  /** Makes this a REVIEWER card of that author card (see `Card.reviewOf`). The author must exist. */
  reviewOf?: string;
  /** The card's own branch, derived from its slug — which does not exist before the id is drawn. */
  branchFor?: (worktreeSlug: string) => string;
  /** Makes this an ANALYSIS card that pushes to that branch (see `Card.pushBranch`). */
  pushBranch?: string;
  actorUserId?: string;
  ownerUserId?: string | null;
  central?: true;
}

/**
 * Creates a card at the TOP of the backlog — the card you just named is the one you are about to
 * look for, so it must be the first thing in the column rather than buried under everything jotted
 * down before it. Base inherited from the project, session/slug DERIVED.
 */
export async function createCard(input: CreateCardInput, fields: UpdateCardInput = {}, server: ServerCardInit = {}): Promise<Card> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new Error("title is required");
  return store.mutate((doc) => cardRegistry.insertCard(doc, { projectId: input.projectId, title }, fields, server));
}

/**
 * Records the PR a delivery opened on the card, one per BASE: the same base again is the same slot,
 * updated in place (a PR closed and reopened gets a new number) with the `openedAt` of the first
 * record. A card deleted while its delivery ran is a no-op, not an error.
 */
export async function recordCardPr(cardId: string, pr: Omit<CardPr, "openedAt">): Promise<void> {
  if (!Number.isInteger(pr.number) || pr.number <= 0) throw new Error("invalid PR number");
  const url = String(pr.url ?? "").trim();
  if (!url) throw new Error("PR url is required");
  const base = assertBranchName(pr.base);
  const branch = assertBranchName(pr.branch);
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return;
    const prs = card.prs ?? [];
    // An attached PR (somebody else's, reviewed from here) is not the card's delivery: never its slot.
    const known = prs.find((p) => p.base === base && !p.attached);
    if (known) {
      // A new number in the slot is a new PR: the merge mark was the old one's.
      if (known.number !== pr.number) delete known.mergedAt;
      known.number = pr.number;
      known.url = url;
      known.branch = branch;
    } else {
      prs.push({ number: pr.number, url, base, branch, openedAt: Date.now() });
    }
    card.prs = prs;
  });
}

export interface MergeOrderEnding {
  outcome: string;
  type: "done" | "error";
  text: string;
}

export interface MergeOrder {
  sha: string;
  target: string;
  prUrl: string;
  orderedBy: string;
  connectionId: string;
  orderedAt: number;
  repinnedAt?: number;
  stalledNoticeAt?: number;
  ending?: MergeOrderEnding;
  claimedAt?: number;
}

export const MERGE_ORDER_CLAIM_MS = 20 * 60_000;

export async function saveMergeOrder(cardId: string, order: MergeOrder | undefined): Promise<void> {
  if (order !== undefined && !cardRegistry.isMergeOrder(order)) throw new Error("invalid merge order");
  await store.mutate((doc) => {
    const card = doc.cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    if (order) card.mergeOrder = { ...order };
    else delete card.mergeOrder;
  });
}

export async function claimMergeOrder(cardId: string, now: number): Promise<MergeOrder | null> {
  return await store.mutate((doc) => {
    const order = doc.cards.find((candidate) => candidate.id === cardId)?.mergeOrder;
    const claimAlive = order?.claimedAt !== undefined && now - order.claimedAt < MERGE_ORDER_CLAIM_MS;
    if (!order || claimAlive) return null;
    order.claimedAt = now;
    return { ...order };
  });
}

export async function releaseMergeOrder(cardId: string, sha: string): Promise<void> {
  await store.mutate((doc) => {
    const order = doc.cards.find((candidate) => candidate.id === cardId)?.mergeOrder;
    if (order?.sha === sha) delete order.claimedAt;
  });
}

export async function listCardsWithMergeOrder(): Promise<Card[]> {
  return (await store.load()).cards.filter((card) => card.mergeOrder !== undefined);
}

/** What {@link attachCardPrs} takes: a PR as GitHub has it, already read by the caller. */
export type AttachedPrInput = Pick<CardPr, "number" | "url" | "base" | "branch" | "author" | "title">;

/**
 * ATTACHES open PRs to a card, to be reviewed from it (`vibehub_attach_prs`): one line each, keyed by
 * NUMBER — never the one-per-base slot of the PR the card delivers. Attaching the same number again
 * updates the line (branch, base, title, author) and keeps its `openedAt`; a number the card already
 * has as its OWN delivery is left as it is. Every item is validated before anything is written: one
 * bad PR writes none. A reviewer card cannot attach (it reviews one PR, never a list); a card deleted
 * meanwhile is a no-op.
 */
export async function attachCardPrs(cardId: string, input: AttachedPrInput[]): Promise<void> {
  const clean = input.map((pr) => {
    if (!Number.isInteger(pr.number) || pr.number <= 0) throw new Error("invalid PR number");
    const url = String(pr.url ?? "").trim();
    if (!url) throw new Error("PR url is required");
    const item: Omit<CardPr, "openedAt"> = {
      number: pr.number, url, base: assertBranchName(pr.base), branch: assertBranchName(pr.branch), attached: true,
    };
    const author = typeof pr.author === "string" ? pr.author.trim() : "";
    const title = typeof pr.title === "string" ? pr.title.trim().slice(0, 300) : "";
    if (author) item.author = author;
    if (title) item.title = title;
    return item;
  });
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return;
    if (card.reviewOf) throw new Error("a reviewer card cannot attach PRs");
    const prs = card.prs ?? [];
    for (const pr of clean) {
      const known = prs.find((p) => p.number === pr.number);
      if (known && !known.attached) continue;
      if (known) Object.assign(known, pr, { openedAt: known.openedAt });
      else prs.push({ ...pr, openedAt: Date.now() });
    }
    card.prs = prs;
  });
}

/**
 * Marks the card's PR of `base` as merged at `at`. Only the PR the slot holds (`number`): a slot that
 * moved on to another PR, a base without one, a card with no PRs at all or a card deleted meanwhile
 * is a no-op — never an invented PR, never the wrong one marked. Best-effort by contract: `deliver`
 * calls it after the merge, which already happened.
 */
export async function markCardPrMerged(cardId: string, base: string, number: number, at: number): Promise<void> {
  await store.mutate((doc) => {
    const pr = doc.cards.find((c) => c.id === cardId)?.prs?.find((p) => p.base === base && p.number === number);
    if (!pr) return;
    pr.mergedAt = at;
    if (!pr.attached) announceWaitsReady(markWaitsReady(doc.cards, cardId, { outcome: "pr_merged", base, prNumber: number }, at));
  });
}

/**
 * Creates the card that REVIEWS another card's PR. It reuses {@link createCard}, so every field goes
 * through the same validation (an unknown account or a bad branch creates nothing):
 *  - `base` = the PR's branch, so the worktree is cut from exactly what is being reviewed;
 *  - `branch` = `review/<its own slug>`: a branch of its own, never the PR's (the reviewer pushes
 *    nothing — `deliver` refuses a card with `reviewOf`);
 *  - the reviewer's Claude account (absent = the built-in one, like any card without a slug), the
 *    author's project, and `waiting` — it starts at once.
 */
export async function createReviewerCard(input: {
  authorCard: Card;
  reviewerUserId: string;
  reviewerAccountSlug: string | undefined;
  prBranch: string;
  title: string;
}): Promise<Card> {
  const { authorCard } = input;
  return createCard(
    { projectId: authorCard.projectId, title: input.title },
    { base: input.prBranch, accountSlug: input.reviewerAccountSlug, column: "waiting" },
    { reviewOf: authorCard.id, branchFor: (slug) => `review/${slug}`, ownerUserId: input.reviewerUserId },
  );
}

/**
 * Creates the card that ANALYSES a PR and fixes what it finds on the PR itself. Through {@link createCard}:
 *  - `base` = the PR's branch, so the worktree is cut from exactly what is analysed;
 *  - its own derived branch locally (`card/<slug>`, the one a delete drops, so a purge leaves no ref
 *    behind), and `pushBranch` = the PR's branch: the fixes land on the PR without a second worktree on
 *    its branch (see `Card.pushBranch`);
 *  - the Claude account of whoever asked, and `waiting` — it starts at once.
 */
export async function createAnalysisCard(input: {
  projectId: string;
  accountSlug: string | undefined;
  prBranch: string;
  title: string;
  ownerUserId: string;
}): Promise<Card> {
  return createCard(
    { projectId: input.projectId, title: input.title },
    { base: input.prBranch, accountSlug: input.accountSlug, column: "waiting" },
    { pushBranch: input.prBranch, ownerUserId: input.ownerUserId },
  );
}

/**
 * The OPEN analysis cards of a PR among `cards`: analysis cards (`pushBranch`) not done that recorded this
 * PR's URL. Compared by URL, never by title. Whether one of them is still analysing (its fleet may not have
 * run) is the review area's call, which reads the saved report. PURE.
 */
export function openAnalysisCards(cards: Card[], prUrl: string): Card[] {
  return cards.filter((card) => card.pushBranch !== undefined && card.column !== "done" && (card.prs ?? []).some((pr) => pr.url === prUrl));
}

const CENTRAL_CARD_TITLE = "Central";

export type CentralRefusedAction =
  | "moved" | "paused" | "hibernated" | "deleted" | "shared" | "delivered" | "reviewed" | "awaited by another card" | "reached from another card"
  | "put on a Claude account by hand";

export const cardRegistry = {
  isMergeOrder(value: unknown): value is MergeOrder {
    const order = value as Partial<MergeOrder> | null;
    const textFields = [order?.sha, order?.target, order?.prUrl, order?.orderedBy, order?.connectionId];
    const optionalInstants = [order?.repinnedAt, order?.stalledNoticeAt, order?.claimedAt];
    return textFields.every((field) => typeof field === "string" && field.length > 0) &&
      typeof order?.orderedAt === "number" &&
      optionalInstants.every((instant) => instant === undefined || typeof instant === "number") &&
      (order.ending === undefined || cardRegistry.isMergeOrderEnding(order.ending));
  },

  isMergeOrderEnding(value: unknown): value is MergeOrderEnding {
    const ending = value as Partial<MergeOrderEnding> | null;
    return typeof ending?.outcome === "string" && typeof ending.text === "string" && (ending.type === "done" || ending.type === "error");
  },

  isSameMergeOrder(stored: MergeOrder | undefined, order: MergeOrder): boolean {
    return stored?.sha === order.sha && stored.orderedAt === order.orderedAt;
  },

  async saveMergeOrderEnding(cardId: string, order: MergeOrder, ending: MergeOrderEnding): Promise<boolean> {
    return await store.mutate((doc) => {
      const stored = doc.cards.find((candidate) => candidate.id === cardId)?.mergeOrder;
      if (!stored || !cardRegistry.isSameMergeOrder(stored, order)) return false;
      stored.ending = ending;
      return true;
    });
  },

  async deleteEndedMergeOrder(cardId: string, order: MergeOrder): Promise<void> {
    await store.mutate((doc) => {
      const card = doc.cards.find((candidate) => candidate.id === cardId);
      if (card && cardRegistry.isSameMergeOrder(card.mergeOrder, order)) delete card.mergeOrder;
    });
  },

  async repinMergeOrder(cardId: string, fromSha: string, toSha: string, now: number): Promise<void> {
    await store.mutate((doc) => {
      const order = doc.cards.find((candidate) => candidate.id === cardId)?.mergeOrder;
      if (order?.sha !== fromSha) return;
      order.sha = toSha;
      order.repinnedAt = now;
      delete order.stalledNoticeAt;
      delete order.claimedAt;
    });
  },

  async markMergeOrderStalled(cardId: string, order: MergeOrder, now: number): Promise<boolean> {
    return await store.mutate((doc) => {
      const stored = doc.cards.find((candidate) => candidate.id === cardId)?.mergeOrder;
      if (!stored || !cardRegistry.isSameMergeOrder(stored, order) || stored.stalledNoticeAt !== undefined) return false;
      stored.stalledNoticeAt = now;
      return true;
    });
  },

  async readOwnerMigrationMark(): Promise<OwnerMigrationMark> {
    return await ownerMigrationStore.load().catch((error: Error) => {
      throw new Error(
        `the card owner migration mark is unreadable (${OWNER_MIGRATION_MARK_FILE}): restore it from a backup, or delete it and start again ` +
          `(the migration then runs once more and only resolves cards that have no owner field) — ${error.message}`,
      );
    });
  },

  async readCardsOfMigratedBoard(cards: Card[]): Promise<Card[]> {
    const { migratedAt } = await cardRegistry.readOwnerMigrationMark();
    if (migratedAt === undefined) return cards;
    return cards.map((card) => {
      const wasCreatedAfterMigration = cardOwnerService.awaitsOwnerResolution(card) && card.createdAt >= migratedAt;
      return wasCreatedAfterMigration ? { ...card, ownerUserId: null } : card;
    });
  },

  async migrateLegacyCardOwners(): Promise<"migrated" | "already-migrated" | "failed"> {
    const boardWasMigratedBefore = (await cardRegistry.readOwnerMigrationMark()).migratedAt !== undefined;
    try {
      const board = await store.load();
      if (boardWasMigratedBefore && !board.cards.some((card) => cardOwnerService.awaitsOwnerResolution(card))) return "already-migrated";
      // limitation: a top-level import closes the cycle registry → review store → review model → maestro → registry
      const { listOpenReviews } = await import("../review/store.js");
      const migration = await cardOwnerService.planLegacyBoardMigration(
        board.cards, await listUsers(), board.shares, await listOpenReviews(), dataPath(PROVENANCE_DIR),
      );
      const ownerByCardId = new Map(migration.resolutions.map((resolution) => [resolution.cardId, resolution.ownerUserId]));
      const migratedAt = Date.now();
      await store.mutate((doc) => {
        const cardsAwaitingOwner = doc.cards.filter((card) => cardOwnerService.awaitsOwnerResolution(card));
        for (const card of cardsAwaitingOwner) card.ownerUserId = ownerByCardId.get(card.id) ?? null;
        const missingGrants = migration.workGrants.filter((grant) =>
          !doc.shares.some((share) => share.kind === "card" && share.targetId === grant.cardId && share.userId === grant.userId));
        doc.shares.push(...missingGrants.map((grant): Share => (
          { kind: "card", targetId: grant.cardId, userId: grant.userId, level: "work", createdAt: migratedAt }
        )));
      });
      const migrated = { cards: migration.resolutions.length, shares: migration.workGrants.length };
      if (boardWasMigratedBefore) {
        logger.warn(
          { audit: true, action: "board.card_owner_migration_of_restored_board", ...migrated },
          "cards from before the owner field were back in board.json after the migration (a restored backup, or a previous version " +
            "that wrote the board): they went through the owner migration again",
        );
        return "migrated";
      }
      await ownerMigrationStore.mutate((mark) => {
        mark.migratedAt = migratedAt;
      });
      logger.info({ audit: true, action: "board.card_owner_migration", ...migrated }, "card owners migrated");
      return "migrated";
    } catch (error) {
      logger.error(
        { audit: true, action: "board.card_owner_migration_failed", detail: (error as Error).message },
        "card owner migration failed: cards from before the owner field stay visible to the install owner only, and the migration runs again on the next start",
      );
      return "failed";
    }
  },

  async saveUserMessage(cardId: string, at: number = Date.now()): Promise<Card | undefined> {
    return store.mutate((doc) => {
      const card = doc.cards.find((listedCard) => listedCard.id === cardId);
      if (!card) return undefined;
      card.lastMessageAt = at;
      card.lastMessageFrom = "user";
      return card;
    });
  },

  setAgentMessage(card: Card, reportedStatus: CardStatus, at: number): void {
    const turnEnded = reportedStatus !== "working" && card.status === "working";
    if (!turnEnded) return;
    card.lastMessageAt = at;
    card.lastMessageFrom = "agent";
  },

  insertCard(doc: BoardDoc, input: CreateCardInput, fields: UpdateCardInput, server: ServerCardInit): Card {
    const project = doc.projects.find((candidate) => candidate.id === input.projectId);
    if (!project) throw new Error("project not found");

    const cardId = randomUUID();
    const createdAt = Date.now();
    const browserSlot = allocateBrowserSlot(cardId, takenBrowserSlots(doc));
    const card: Card = {
      id: cardId,
      projectId: project.id,
      title: input.title,
      column: "backlog",
      position: 0,
      base: assertBranchName(project.baseBranch),
      tmuxSession: tmuxSessionFor(cardId),
      worktreeSlug: worktreeSlugFor(input.title, cardId),
      status: null,
      browserSlot,
      createdAt,
      updatedAt: createdAt,
    };
    const fieldsWithModel = fields.model === undefined ? { ...fields, model: DEFAULT_CARD_MODEL } : fields;
    const initialFields = server.branchFor ? { ...fieldsWithModel, branch: server.branchFor(card.worktreeSlug) } : fieldsWithModel;
    if (server.reviewOf !== undefined) {
      const authorCard = doc.cards.find((candidate) => candidate.id === server.reviewOf);
      if (!authorCard) throw new Error("author card not found");
      if (authorCard.reviewOf) throw new Error("a reviewer card cannot be reviewed");
      card.reviewOf = authorCard.id;
    }
    if (server.pushBranch !== undefined) card.pushBranch = assertBranchName(server.pushBranch);
    if (server.central === true) card.central = true;
    card.ownerUserId = server.ownerUserId ?? null;
    if (server.actorUserId !== undefined) {
      card.actorUserId = server.actorUserId;
      card.actorAt = createdAt;
      card.participantUserIds = [server.actorUserId];
    }
    const { next, move } = validateCardPatch(doc, card, initialFields);
    Object.assign(card, next);
    doc.cards.push(card);
    rememberBrowserSlot(cardId, browserSlot);
    placeCard(doc.cards, card, "backlog", createdAt, 0);
    if (move) placeCard(doc.cards, card, move.column, createdAt, move.position);
    return card;
  },

  isCentralCard(card: Pick<Card, "central">): boolean {
    return card.central === true;
  },

  assertNotCentralCard(card: Pick<Card, "central">, refusedAction: CentralRefusedAction): void {
    if (cardRegistry.isCentralCard(card)) throw new Error(`the project central cannot be ${refusedAction}`);
  },

  async setProjectDecider(projectId: string, deciderUserId: string | null): Promise<Project> {
    return store.mutate((doc) => {
      const project = doc.projects.find((candidate) => candidate.id === projectId);
      if (!project) throw new Error("project not found");
      if (deciderUserId === null) delete project.deciderUserId;
      else project.deciderUserId = deciderUserId;
      return project;
    });
  },

  async listCentralsOf(userId: string): Promise<Card[]> {
    return (await store.load()).cards.filter((card) => cardRegistry.isCentralCard(card) && card.ownerUserId === userId);
  },

  centralOwnAccountSlug(central: Pick<Card, "accountSlug" | "accountLoan">): string | undefined {
    return central.accountLoan ? central.accountLoan.originalCardAccountSlug : central.accountSlug;
  },

  detachCentralsFromAccount(doc: BoardDoc, removedAccountSlug: string, now: number): void {
    const centralsOnAccount = doc.cards.filter(
      (card) =>
        cardRegistry.isCentralCard(card) &&
        (card.accountSlug === removedAccountSlug || card.accountLoan?.originalEffectiveAccount === removedAccountSlug),
    );
    for (const central of centralsOnAccount) {
      const ownAccountSlug = cardRegistry.centralOwnAccountSlug(central);
      central.accountSlug = ownAccountSlug === removedAccountSlug ? undefined : ownAccountSlug;
      central.accountLoan = undefined;
      central.updatedAt = now;
    }
  },

  async ensureCentralCard(
    input: { projectId: string; userId: string; accountSlug?: string },
  ): Promise<{ card: Card; created: boolean; accountBefore?: Card }> {
    const userId = String(input.userId ?? "").trim();
    if (!userId) throw new Error("user is required: a project central belongs to one person");
    return store.mutate((doc) => {
      const existingCentral = doc.cards.find(
        (card) => cardRegistry.isCentralCard(card) && card.projectId === input.projectId && card.ownerUserId === userId,
      );
      if (existingCentral) {
        if (cardRegistry.centralOwnAccountSlug(existingCentral) === input.accountSlug) return { card: existingCentral, created: false };
        const accountBefore = { ...existingCentral };
        existingCentral.accountSlug = input.accountSlug === undefined ? undefined : requireAccountSlug(doc, input.accountSlug);
        existingCentral.accountLoan = undefined;
        existingCentral.updatedAt = Date.now();
        return { card: existingCentral, created: false, accountBefore };
      }
      const fields = input.accountSlug === undefined ? {} : { accountSlug: input.accountSlug };
      const card = cardRegistry.insertCard(
        doc, { projectId: input.projectId, title: CENTRAL_CARD_TITLE }, fields, { central: true, ownerUserId: userId, actorUserId: userId },
      );
      return { card, created: true };
    });
  },

  isAnalysisOrReviewerCard(card: Pick<Card, "pushBranch" | "reviewOf">): boolean {
    return card.pushBranch !== undefined || card.reviewOf !== undefined;
  },

  async listBranchesInUse(project: Project): Promise<Set<string>> {
    const doc = await store.load();
    const lowerCaseRepoFullName = project.repoFullName?.toLowerCase();
    const sameRepoProjects = lowerCaseRepoFullName === undefined
      ? [project]
      : doc.projects.filter((candidate) => candidate.repoFullName?.toLowerCase() === lowerCaseRepoFullName);
    const sameRepoProjectIds = new Set(sameRepoProjects.map((candidate) => candidate.id));
    const openCards = doc.cards.filter((card) => sameRepoProjectIds.has(card.projectId) && card.column !== "done");
    const cardsOnTheirOwnBase = openCards.filter((card) => !cardRegistry.isAnalysisOrReviewerCard(card));
    return new Set([
      ...sameRepoProjects.map((candidate) => candidate.baseBranch),
      ...cardsOnTheirOwnBase.map((card) => card.base),
      ...openCards.flatMap((card) => (card.branch === undefined ? [] : [card.branch])),
      ...openCards.flatMap((card) => (card.prs ?? []).map((pr) => pr.base)),
    ]);
  },

  async saveIdleCleanupStates(
    cleanups: ReadonlyArray<{ cardId: string; state: IdleCleanupState | undefined }>,
  ): Promise<void> {
    await store.mutate((doc) => {
      for (const cleanup of cleanups) {
        const card = doc.cards.find((candidate) => candidate.id === cleanup.cardId);
        if (!card || card.idleCleanup === "dependencies_removed") continue;
        card.idleCleanup = cleanup.state;
      }
    });
  },
};

export interface UpdateCardInput {
  title?: string;
  column?: BoardColumn;
  position?: number;
  /** null = CLEAR (inherit from the project again); a string = an existing account. */
  accountSlug?: string | null;
  /** Claude model (one of CLAUDE_MODELS); null/"" clears it (back to the account default). */
  model?: string | null;
  /** Reasoning level (one of CLAUDE_EFFORTS); null/"" clears it (back to the account's own). */
  effort?: string | null;
  /** Imported session (uuid); null clears it (back to `claude -c`). */
  resumeSessionId?: string | null;
  /** Native chat (beta) opt-in for THIS card; false/null clears it (back to the TUI chat). */
  sdkChat?: boolean | null;
  /** The card's own worktree branch; null clears it (back to `card/<worktreeSlug>`). */
  branch?: string | null;
  /** Base branch of the worktree (just the label the next open/worktree uses); validated. */
  base?: string;
  /** Lock the card to its base: deliver may only open a PR back to it, never merge. null/false = unlock. */
  locked?: boolean | null;
}

/**
 * Records who is working the card NOW. Returns `changed: false` when the actor is already that
 * person, so the caller can skip reapplying the identity inside the runner — this is called on every
 * websocket attach and every prompt, and a runner round-trip per frame would be pure noise.
 *
 * Null = no such card. An attach racing a deletion must not throw.
 */
export async function stampCardActor(
  cardId: string,
  userId: string,
): Promise<{ changed: boolean; card: Card } | null> {
  const id = String(cardId ?? "");
  const user = String(userId ?? "");
  if (!id || !user) return null;
  const cardBeforeOrder = (await store.load()).cards.find((candidate) => candidate.id === id);
  const takesOwnerlessCard =
    cardBeforeOrder !== undefined && cardOwnerService.isOwnerless(cardBeforeOrder) && (await findUser(user))?.role === "owner";
  return await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === id);
    if (!card) return null;
    if (cardOwnerService.isOwnerless(card) && takesOwnerlessCard) card.ownerUserId = user;
    if (card.actorUserId === user) return { changed: false, card: { ...card } };
    // The actor being REPLACED gave this card an order too (a card from before the list existed has
    // only its actor to show for it).
    const known = card.participantUserIds ?? (card.actorUserId ? [card.actorUserId] : []);
    card.participantUserIds = known.includes(user) ? known : [...known, user];
    card.actorUserId = user;
    card.actorAt = Date.now();
    return { changed: true, card: { ...card } };
  });
}

/**
 * Validates a card patch against the document WITHOUT touching the card: returns the fields to
 * assign and the move to make, or throws on the first invalid field. Shared by the edit and by the
 * creation with optional fields, so both refuse exactly the same values.
 */
function validateCardPatch(
  doc: BoardDoc,
  card: Card,
  patch: UpdateCardInput,
): { next: Partial<Card>; move?: { column: BoardColumn; position?: number } } {
  const next: Partial<Card> = {};
  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) throw new Error("title cannot be empty");
    next.title = title;
  }
  let move: { column: BoardColumn; position?: number } | undefined;
  if (patch.column !== undefined || patch.position !== undefined) {
    const column = patch.column ?? card.column;
    if (!BOARD_COLUMNS.includes(column)) throw new Error(`invalid column: ${String(patch.column)}`);
    if (patch.position !== undefined && (!Number.isInteger(patch.position) || patch.position < 0)) {
      throw new Error("invalid position (expected an integer >= 0)");
    }
    cardRegistry.assertNotCentralCard(card, "moved");
    move = { column, position: patch.position };
  }
  // accountSlug: null = CLEAR (inherit from the project); a string must be an account that EXISTS.
  // Switching accounts on a live session is handled by the caller (kill-session) — this is the record only.
  if (patch.accountSlug !== undefined) {
    next.accountSlug = patch.accountSlug === null ? undefined : requireAccountSlug(doc, patch.accountSlug);
    next.accountLoan = undefined;
  }
  // model: null/"" = CLEAR (back to the account default); a string must be whitelisted. A change
  // stamps `modelAt`: from that instant the pin is newer than any turn already in the transcript,
  // which is what makes the pill show the model the session is being restarted onto.
  if (patch.model !== undefined) {
    next.model = patch.model === null || !String(patch.model).trim() ? undefined : assertModel(patch.model);
    if (next.model !== card.model) next.modelAt = Date.now();
  }
  if (patch.effort !== undefined) {
    next.effort = patch.effort === null || !String(patch.effort).trim() ? undefined : assertEffort(patch.effort);
    if (next.effort !== card.effort) next.effortAt = Date.now();
  }
  // Imported session / own branch: validated here (uuid / assertBranchName) because both become
  // argv or script content in the runner and must never pass through raw. null clears.
  if (patch.resumeSessionId !== undefined) {
    next.resumeSessionId = patch.resumeSessionId === null ? undefined : assertSessionId(patch.resumeSessionId);
  }
  // sdkChat: strictly boolean (or null to clear). Stored as `true` or ABSENT — a board.json full
  // of `sdkChat: false` would just be noise for the default behaviour.
  if (patch.sdkChat !== undefined) {
    if (patch.sdkChat !== null && typeof patch.sdkChat !== "boolean") throw new Error("sdkChat must be a boolean");
    next.sdkChat = patch.sdkChat === true ? true : undefined;
  }
  if (patch.branch !== undefined) {
    next.branch = patch.branch === null || !String(patch.branch).trim() ? undefined : assertBranchName(patch.branch);
  }
  // base: the label of the base branch the NEXT open/worktree uses (it does not touch an existing
  // worktree or tmux session). Validated here — it becomes argv/script in the runner. There is no
  // `null`: the base is always required (inherited from the project at creation), so fixing it is
  // always a string.
  if (patch.base !== undefined) next.base = assertBranchName(patch.base);
  // locked: strictly boolean (or null to clear). Same storage rule as `sdkChat` — `true` or
  // ABSENT, so an unlocked card reads exactly like every card written before the lock existed.
  if (patch.locked !== undefined) {
    if (patch.locked !== null && typeof patch.locked !== "boolean") throw new Error("locked must be a boolean");
    next.locked = patch.locked === true ? true : undefined;
  }
  return { next, move };
}

/**
 * MANUAL edit/move of a card. A manual move is NEVER blocked (any column, including finishing in
 * `done`). Positions are renumbered in both the source and the destination column. The title may
 * change, but `worktreeSlug`/`tmuxSession` do NOT — the worktree and session already exist in the
 * runner under the old names.
 */
export async function updateCard(id: string, patch: UpdateCardInput): Promise<Card> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === id);
    if (!card) throw new Error("card not found");
    if (patch.accountSlug !== undefined) cardRegistry.assertNotCentralCard(card, "put on a Claude account by hand");

    // VALIDATE EVERYTHING FIRST, then apply. A patch is all-or-nothing: the document lives in a
    // cache shared with the next mutation, so a half-applied patch whose last field throws would
    // survive in memory and get persisted by whatever writes next.
    const { next, move } = validateCardPatch(doc, card, patch);

    // Nothing below this line can throw. (Object.assign copies keys explicitly set to `undefined`
    // too, which is exactly how a field gets cleared.)
    Object.assign(card, next);
    const now = Date.now();
    if (move) placeCard(doc.cards, card, move.column, now, move.position);
    card.updatedAt = now;
    return card;
  });
}

export interface AccountRefusal {
  reason: "usage_limit" | "login" | "subscription_disabled";
  renewsAt?: number;
}

export type BackupSwitch =
  | { outcome: "switched"; from: string; to: string; returnedToOriginal: boolean; card: Card }
  | { outcome: "skipped" }
  | { outcome: "exhausted"; exhausted: string[]; unusableDefault: boolean; card: Card };

function findCardOrThrow(doc: BoardDoc, cardId: string): Card {
  const card = doc.cards.find((candidate) => candidate.id === cardId);
  if (!card) throw new Error("card not found");
  return card;
}

function findCardProjectOrThrow(doc: BoardDoc, card: Card): Project {
  const project = doc.projects.find((candidate) => candidate.id === card.projectId);
  if (!project) throw new Error("project not found");
  return project;
}

function startAccountLoan(card: Card, from: string, refusal: AccountRefusal): AccountLoan {
  return {
    ...(card.accountSlug ? { originalCardAccountSlug: card.accountSlug } : {}),
    originalEffectiveAccount: from,
    ...(refusal.renewsAt !== undefined ? { renewsAt: refusal.renewsAt } : {}),
    exhausted: [],
  };
}

export async function switchCardToBackupAccount(cardId: string, refusal: AccountRefusal, now: number = Date.now()): Promise<BackupSwitch> {
  return store.mutate((doc): BackupSwitch => {
    const card = findCardOrThrow(doc, cardId);
    const project = findCardProjectOrThrow(doc, card);
    const from = effectiveAccountSlug(card, project) ?? DEFAULT_ACCOUNT_SLUG;
    const chainInProgress = (card.accountLoan?.exhausted.length ?? 0) > 0;
    if (refusal.reason === "login" && !chainInProgress) return { outcome: "skipped" };
    const backups = accountBackups(doc);
    if (!backups.has(from) && !card.accountLoan) return { outcome: "skipped" };
    const loan = card.accountLoan ?? startAccountLoan(card, from, refusal);
    const refused: ExhaustedAccount = { accountSlug: from, ...(refusal.renewsAt !== undefined ? { renewsAt: refusal.renewsAt } : {}) };
    const exhausted = [...loan.exhausted.filter((entry) => entry.accountSlug !== from), refused];
    const originalUntilRenewal: ExhaustedAccount = {
      accountSlug: loan.originalEffectiveAccount,
      ...(loan.renewsAt !== undefined ? { renewsAt: loan.renewsAt } : {}),
    };
    const defaultIsUnusable = project.defaultAccountSlug !== undefined;
    const unusable: ExhaustedAccount[] = defaultIsUnusable ? [{ accountSlug: DEFAULT_ACCOUNT_SLUG }] : [];
    const backupOf = (accountSlug: string) => backups.get(accountSlug);
    const to = nextBackupAccount({ from, backupOf, exhausted: [...exhausted, originalUntilRenewal, ...unusable], now });
    if (to === null) {
      if (card.accountLoan) card.accountLoan = { ...loan, exhausted };
      const unusableDefault = defaultIsUnusable && backupChainOf(from, backupOf).includes(DEFAULT_ACCOUNT_SLUG);
      return { outcome: "exhausted", exhausted: exhausted.map((entry) => entry.accountSlug), unusableDefault, card };
    }
    card.updatedAt = now;
    if (to === loan.originalEffectiveAccount) {
      card.accountSlug = loan.originalCardAccountSlug;
      card.accountLoan = undefined;
      return { outcome: "switched", from, to, returnedToOriginal: true, card };
    }
    card.accountSlug = to === DEFAULT_ACCOUNT_SLUG ? undefined : to;
    card.accountLoan = { ...loan, exhausted };
    return { outcome: "switched", from, to, returnedToOriginal: false, card };
  });
}

export async function returnCardAccount(cardId: string): Promise<{ before: Card; after: Card }> {
  return store.mutate((doc) => {
    const card = findCardOrThrow(doc, cardId);
    const loan = card.accountLoan;
    if (!loan) throw new Error("card has no borrowed account");
    const before = { ...card };
    card.accountSlug = loan.originalCardAccountSlug;
    card.accountLoan = undefined;
    card.updatedAt = Date.now();
    return { before, after: card };
  });
}

export async function clearCardBackupChain(cardId: string): Promise<void> {
  const loan = (await getCard(cardId))?.accountLoan;
  if (!loan || loan.exhausted.length === 0) return;
  await store.mutate((doc) => {
    const card = findCardOrThrow(doc, cardId);
    if (card.accountLoan) card.accountLoan = { ...card.accountLoan, exhausted: [] };
  });
}

/**
 * The browser of this deleted card is confirmed down: its slot may go to a new card again (see
 * BoardDoc.browserSlotHolds). A card still on the board holds nothing — a no-op.
 */
export async function releaseBrowserSlot(cardId: string): Promise<void> {
  await store.mutate((doc) => {
    doc.browserSlotHolds = doc.browserSlotHolds.filter((h) => h.cardId !== cardId);
  });
}

/** Deleted cards whose browser is not confirmed down yet (see BoardDoc.browserSlotHolds). */
export async function listBrowserSlotHolds(): Promise<BrowserSlotHold[]> {
  return (await store.load()).browserSlotHolds.map((h) => ({ ...h }));
}

export async function setCardWait(cardId: string, wait: CardWait): Promise<void> {
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) throw new Error("card not found");
    card.waitingFor = wait;
  });
}

export async function removeCardWait(cardId: string): Promise<CardWait | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    const removed = card?.waitingFor;
    if (card) card.waitingFor = undefined;
    return removed;
  });
}

export async function getReadyCardWait(cardId: string): Promise<CardWait | undefined> {
  const card = await getCard(cardId);
  if (!card || card.waitingFor?.readyAt === undefined || pauseHoldsWake(card)) return undefined;
  return card.waitingFor;
}

function isSameCardWait(stored: CardWait | undefined, wait: CardWait): stored is CardWait {
  return stored?.cardId === wait.cardId && stored.createdAt === wait.createdAt;
}

export async function clearFiredCardWait(cardId: string, firedWait: CardWait): Promise<void> {
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (card && isSameCardWait(card.waitingFor, firedWait)) card.waitingFor = undefined;
  });
}

export async function setCardWaitFailure(cardId: string, firedWait: CardWait, failure: WaitFailure): Promise<void> {
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (card && isSameCardWait(card.waitingFor, firedWait)) card.waitingFor.failure = failure;
  });
}

/** Removes a card and renumbers the column it came from. Unknown id -> undefined (the caller decides the 404). */
export async function removeCard(id: string): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const found = doc.cards.find((c) => c.id === id);
    if (!found) return undefined;
    doc.cards = doc.cards.filter((c) => c.id !== id);
    holdBrowserSlots(doc, [found]);
    doc.shares = doc.shares.filter((s) => !(s.kind === "card" && s.targetId === id));
    normalizeColumns(doc.cards, found.projectId, [found.column]);
    announceWaitsReady(markWaitsReady(doc.cards, id, { outcome: "deleted" }, Date.now()));
    return found;
  });
}

/**
 * Applies a STATUS reported by the runner hooks (working|waiting): stores the dot (status/statusAt)
 * and moves the column according to the mirror rule (columnAfterStatus) — `backlog`, `paused` and
 * `done` never move by status — with ONE exception: reactivation by activity (`working` on a paused
 * card or on one in `done` clears the pause and sends it to `working`). Unknown card -> undefined.
 */
export async function applyCardStatus(cardId: string, status: CardStatus): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    // PENDING pause: the card sits in `paused` with its session STILL alive (it was moved there while
    // Claude was working). The column is sticky — the status does NOT take the card out of `paused`;
    // it only refreshes the dot while Claude works and, once Claude finishes (status != working),
    // CARRIES OUT the pause (stamps pausedAt, clears the dot). Killing the tmux session is the
    // caller's job (see shouldEndSessionOnStatus).
    if (card.column === "paused" && hasLiveSession(card)) {
      cardRegistry.setAgentMessage(card, status, Date.now());
      if (status === "working") {
        card.status = status;
        card.statusAt = Date.now();
      } else {
        card.pausedAt = Date.now();
        card.status = null;
        card.statusAt = undefined;
        // A PAUSE BEATS the pending restart: the card is going to sleep, so restarting it buys
        // nothing. Drop the flag (the hook route ends the session for the pause and must not go on
        // to restart it afterwards).
        card.restartPendingAt = null;
        card.restartReason = undefined;
      }
      card.updatedAt = Date.now();
      return card;
    }
    // A card whose pause ALREADY TOOK EFFECT (`pausedAt` stamped, session killed) ignores reports
    // altogether. The hooks that arrive now are the death rattle of the process the pause just
    // ended — the tmux Claude, or the SDK driver on a native-chat card — and writing them back
    // would relight the dot on a card that is parked, which is how "Paused" started reading as
    // "Aguardando". Nothing here is a lie the board has to show: the session is gone.
    if (card.pausedAt) return card;
    // A NEW TURN starts (idle -> working): whatever the agent declared about the previous one no
    // longer describes the work, and a stale "ready" over a card that is busy again is exactly the
    // incoherence the board must not show. A report made DURING this turn arrives while the status
    // is already `working`, so it survives the hooks that keep firing until the turn ends.
    const reactivate = reactivatesOnActivity(card, status); // read BEFORE the status is overwritten
    cardRegistry.setAgentMessage(card, status, Date.now());
    if (status === "working" && card.status !== "working") {
      card.declaredState = undefined;
      card.declaredSummary = undefined;
      // Same for the question the last turn closed on: a new turn is the conversation moving on
      // (an answer, or the agent going on by itself). Its end decides again.
      card.pendingQuestionAt = null;
      card.idleCleanup = undefined;
    }
    card.status = status;
    card.statusAt = Date.now();
    // A hook fired, so there IS a session again — whoever started it. Hibernation is a statement
    // about silence and this is the opposite of silence.
    if (card.hibernatedAt) card.hibernatedAt = null;
    let target: BoardColumn;
    if (reactivate) {
      card.pausedAt = null;
      card.reopenedNoticeAt = Date.now();
      target = "working";
    } else {
      target = columnAfterStatus(card.column, status);
    }
    if (target !== card.column) placeCard(doc.cards, card, target, Date.now());
    // PENDING brain/MCP update carried out: Claude went idle (status != working) — the flag is cleared
    // HERE, while the side effect (restartCard) belongs to the hook ROUTE (shouldRestartOnStatus),
    // mirroring how the pending pause is split. A card that is still `working` keeps the flag: the
    // task goes on and the restart waits for it to finish.
    if (status !== "working" && card.restartPendingAt) {
      card.restartPendingAt = null;
      card.restartReason = undefined;
    }
    card.updatedAt = Date.now();
    return card;
  });
}

/**
 * Records the agent's DECLARED STATE and one-line summary on a card (the `vibehub_report` tool). It
 * writes ONLY `declaredState`/`declaredSummary` — never the column, never the dot: this is the
 * agent's own read of the task, orthogonal to the mirror rule. It lasts until the next turn starts
 * (applyCardStatus clears it on idle -> working). The summary is normalized to a single
 * capped line. Unknown card -> undefined (the caller decides the error).
 */
export async function reportCardState(
  cardId: string,
  state: string,
  summary: string | null | undefined,
): Promise<Card | undefined> {
  const declaredState = assertDeclaredState(state); // validate BEFORE entering the mutation (cached doc)
  const declaredSummary = normalizeSummary(summary);
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    card.declaredState = declaredState;
    card.declaredSummary = declaredSummary || undefined;
    card.updatedAt = Date.now();
    return card;
  });
}

/**
 * Registers a PREVIEW on a card (`vibehub_preview`): the agent says "there is something to see on
 * this port". DEDUPED BY PORT — registering the same port again refreshes the label and the stamp
 * instead of stacking a second chip. The caller has already checked the port is actually listening
 * (services/preview/announce.ts); this only records it. Unknown card -> undefined.
 */
export interface RegisterPreviewInput {
  label?: string | null;
  /** Start command, when the agent announced one — what makes the preview relaunchable. */
  command?: string | null;
  /** Where the command runs. Absent = the card's own cwd. */
  cwd?: string | null;
}

export async function registerCardPreview(
  cardId: string,
  port: number,
  input: RegisterPreviewInput = {},
): Promise<Card | undefined> {
  const p = assertPreviewPort(port); // validate BEFORE entering the mutation (cached doc)
  const label = normalizePreviewLabel(input.label);
  const command = normalizePreviewCommand(input.command);
  const cwd = normalizePreviewCwd(input.cwd);
  return store.mutate((doc) => {
    // Inside the mutation, the board is loaded — and with it every allocated browser slot. A card's
    // CDP/VNC is remote control of a logged-in browser: a preview record there would let whoever can
    // open THIS card's previews (a member it is shared with) drive ANOTHER card's browser.
    if (isBrowserSlotPort(p)) throw new Error(`port ${p} is reserved for vibehub's browser plumbing`);
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    // Re-announcing WITHOUT a command keeps the one already stored: the relaunch recipe is the
    // hard-won part of the record, and a lazier second call must not erase it.
    const prior = (card.previews ?? []).find((v) => v.port === p);
    const preview: CardPreview = {
      port: p,
      ...(label ? { label } : {}),
      ...((command ?? prior?.command) ? { command: command ?? prior?.command } : {}),
      ...((cwd ?? prior?.cwd) ? { cwd: cwd ?? prior?.cwd } : {}),
      createdAt: Date.now(),
    };
    card.previews = [...(card.previews ?? []).filter((v) => v.port !== p), preview];
    card.updatedAt = Date.now();
    return card;
  });
}

/**
 * The card that registered a preview on this PORT, with the preview itself — how the proxy's
 * stopped-preview screen finds the restart recipe when all it knows is the URL's port. When two
 * cards ever registered the same port, the NEWEST registration wins (it is the one whose server
 * held the port last). Read-only; unknown port -> undefined.
 */
export async function findCardPreviewByPort(port: number): Promise<{ card: Card; preview: CardPreview } | undefined> {
  const p = assertPreviewPort(port);
  return currentPreviewOwners((await store.load()).cards).get(p);
}

/**
 * Every registered port -> the card that holds it NOW, by findCardPreviewByPort's rule (the newest
 * registration wins). Pure, over a card list the caller already has — the preview access scope needs
 * the whole map at once, and must agree with the proxy on whose port it is: an older card that once
 * registered the same port does not own it anymore.
 */
export function currentPreviewOwners(cards: readonly Card[]): Map<number, { card: Card; preview: CardPreview }> {
  const owners = new Map<number, { card: Card; preview: CardPreview }>();
  for (const card of cards) {
    for (const preview of card.previews ?? []) {
      const best = owners.get(preview.port);
      if (!best || preview.createdAt > best.preview.createdAt) owners.set(preview.port, { card, preview });
    }
  }
  return owners;
}

/**
 * Removes one preview from a card — the "Parar preview" button, after its session was killed.
 * Returns the removed preview (the caller needs its port/session to tear down), or undefined when
 * the card or the preview does not exist — stopping twice is not an error.
 */
export async function removeCardPreview(cardId: string, port: number): Promise<CardPreview | undefined> {
  const p = assertPreviewPort(port);
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    const found = (card.previews ?? []).find((v) => v.port === p);
    if (!found) return undefined;
    const kept = (card.previews ?? []).filter((v) => v.port !== p);
    card.previews = kept.length > 0 ? kept : undefined;
    card.updatedAt = Date.now();
    return found;
  });
}

/**
 * Drops every registered preview that is DEAD AND UNRECOVERABLE: its port is not in `listening`
 * AND it carries no start command. A preview WITH a command survives a silent port on purpose —
 * it renders as "parado" with a Restart button instead of vanishing; only the old/manual ones
 * (no relaunch recipe) are dead links worth removing. Runs whenever the runner's ports are
 * scanned — no daemon. Returns how many previews went.
 */
export async function pruneCardPreviews(listening: readonly number[]): Promise<number> {
  const alive = new Set(listening);
  return store.mutate((doc) => {
    let pruned = 0;
    for (const card of doc.cards) {
      if (!card.previews?.length) continue;
      const kept = card.previews.filter((p) => alive.has(p.port) || p.command);
      if (kept.length === card.previews.length) continue;
      pruned += card.previews.length - kept.length;
      card.previews = kept.length > 0 ? kept : undefined;
      card.updatedAt = Date.now();
    }
    return pruned;
  });
}

/**
 * Stamps `humanActiveAt` on a card — a human just typed into its terminal. Best-effort by design:
 * an unknown card is a no-op (the websocket that calls this must never fail over a stale id), and
 * the CALLER throttles so this is not a disk write per keystroke. Returns the card, or undefined.
 */
export async function markCardHumanActive(
  cardId: string, userId: string | undefined, at: number = Date.now(),
): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    const previousStillActive = card.humanActiveAt !== undefined && at - card.humanActiveAt < HUMAN_ACTIVE_WINDOW_MS;
    const sharedWithSomeoneElse = previousStillActive && card.humanActiveUserId !== userId;
    card.humanActiveAt = at;
    if (userId && !sharedWithSomeoneElse) card.humanActiveUserId = userId;
    else delete card.humanActiveUserId;
    // Deliberately NOT bumping updatedAt: a keystroke is not an edit of the card, and it would churn
    // the board's ordering (updatedAt is a tie-breaker) on every few seconds of typing.
    return card;
  });
}

/**
 * Sets (`at`) or clears (null) `awaitingDecisionAt`. Writes ONLY on change — a card already stamped
 * keeps the stamp of the FIRST open ask, and clearing a clear card touches nothing. Like
 * `markCardHumanActive` it never bumps updatedAt: an open question is not an edit of the card.
 */
export async function setCardAwaitingDecision(cardId: string, at: number | null): Promise<void> {
  // The check lives ONLY inside the mutate (which does not rewrite when nothing changes): read before, outside the
  // queue, an "open" and a "close" in a row (permission answered right away) both read the card still
  // clean — the "close" gave up and the card stayed amber forever.
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card || Boolean(card.awaitingDecisionAt) === (at !== null)) return;
    card.awaitingDecisionAt = at;
  });
}

/**
 * Sets (`at`) or clears (null) `pendingQuestionAt`. Writes ONLY on change — a card already stamped
 * keeps the stamp of the first question, and clearing a clear card touches nothing. Never bumps
 * updatedAt: a question waiting is not an edit of the card (same rule as `setCardAwaitingDecision`).
 */
export async function setCardPendingQuestion(cardId: string, at: number | null): Promise<void> {
  await store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card || Boolean(card.pendingQuestionAt) === (at !== null)) return;
    card.pendingQuestionAt = at;
  });
}

export async function setCardVoiceCall(cardId: string, at: number | null): Promise<void> {
  await store.mutate((doc) => {
    const card = doc.cards.find((candidate) => candidate.id === cardId);
    if (!card || Boolean(card.voiceCallAt) === (at !== null)) return;
    card.voiceCallAt = at;
  });
}

export async function clearStaleVoiceCalls(): Promise<void> {
  await store.mutate((doc) => {
    const cardsInCall = doc.cards.filter((card) => card.voiceCallAt);
    for (const card of cardsInCall) card.voiceCallAt = null;
  });
}

/**
 * Consumes the card's pending reopened notice (`reopenedNoticeAt`): true exactly once per reopening.
 * Never bumps updatedAt — telling the agent is not an edit of the card.
 */
export async function takeReopenedNotice(cardId: string): Promise<boolean> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card?.reopenedNoticeAt) return false;
    delete card.reopenedNoticeAt;
    return true;
  });
}

/** Stamps `activityAt` (see the field): the back just did something that means "this card is in use". */
export async function markCardActivity(cardId: string, at: number = Date.now()): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    card.activityAt = at;
    return card; // not an edit of the card: updatedAt stays (same rule as markCardHumanActive)
  });
}

/**
 * Applies the OPEN rule: `backlog`/`paused` -> `waiting`; every other column stays put (`done` never
 * leaves `done` just because a terminal was opened). It does not touch the status (the dot belongs to
 * the hooks). Idempotent. Stamps `openedAt` on the FIRST open and never re-stamps it — that stamp is
 * what lets the front-end open the card instantly next time.
 */
export async function applyOpenTerminal(cardId: string): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    let changed = false;
    const target = columnAfterOpen(card.column);
    if (target !== card.column) {
      placeCard(doc.cards, card, target, Date.now());
      changed = true;
    }
    if (!card.openedAt) {
      card.openedAt = Date.now();
      changed = true;
    }
    // Resuming a paused card IS opening it: the pause stamp goes away (the session exists again).
    if (card.pausedAt) {
      card.pausedAt = null;
      changed = true;
      announceWaitReleasedFromPause(card);
    }
    // Same for a hibernated one: the attach recreates the session, so the card is warm again.
    if (card.hibernatedAt) {
      card.hibernatedAt = null;
      changed = true;
    }
    if (changed) card.updatedAt = Date.now();
    // An open is a sign of life even for a card first opened days ago (openedAt never moves): without
    // it the next idle sweep put a just-reopened card straight back to sleep.
    card.activityAt = Date.now();
    return card;
  });
}

/**
 * Stamps `preparedAt` once the background pre-provisioning of the workspace (at card creation) has
 * finished. It does NOT touch the column, the status or `openedAt` — the card stays in the backlog as
 * "not started"; only the front-end gains the right to attach the websocket immediately. Idempotent:
 * the stamp is never rewritten. Unknown card -> undefined.
 */
export async function markPrepared(cardId: string): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    if (card.preparedAt) return card;
    card.preparedAt = Date.now();
    card.updatedAt = Date.now();
    return card;
  });
}

/**
 * Stamps a PENDING brain/MCP update on a card — the staggered restart marks the card here instead of
 * restarting it on the spot when Claude is `working`, so the task in flight is never interrupted. The
 * status hook carries the restart out later, once the card goes idle (shouldRestartOnStatus). It does
 * not validate the status: the caller (restartStaggered) already picked only `working` cards with a
 * live session. Unknown card -> undefined.
 */
export async function markRestartPending(cardId: string, reason: RestartReason): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    card.restartPendingAt = Date.now();
    card.restartReason = reason;
    card.updatedAt = Date.now();
    return card;
  });
}

export interface PauseOpts {
  /**
   * true = pause EFFECTIVELY even though the dot says `working`. The caller (workspace.pauseCard,
   * and the reconciler) sets it when the RUNNER contradicts the dot: the session is parked on a
   * menu, on a permission prompt, or is gone altogether. Without it a stale `working` dot — a card
   * sitting on Claude's "Resume from summary" screen never fires a Stop hook — would keep the card
   * as a pending pause forever, burning a live session inside a column that means "not running".
   */
  effective?: boolean;
}

/**
 * PAUSES the card in the registry and moves it to `paused` (a sticky column: a paused card mirrors
 * nothing, and no late hook moves it). It only makes sense on a card that has had a session
 * (`openedAt`) — otherwise it THROWS. Idempotent: pausing twice changes nothing.
 *
 * The "wait for it to finish, then pause" rule (shouldEndSessionOnMove):
 *  - IDLE card (status != "working") -> EFFECTIVE pause right away: stamps `pausedAt` and clears the
 *    dot (the session is about to die, so the old status would be a lie). Killing the tmux session is
 *    the caller's job.
 *  - `working` card -> PENDING pause: it only MOVES to `paused` and keeps the session alive and the
 *    dot green (it does NOT stamp `pausedAt`). The session runs until Claude finishes; the status hook
 *    (applyCardStatus) stamps `pausedAt` then, and the caller ends the session at that point.
 *    `pausedAt` therefore always means "the session is dead".
 */
export async function pauseCard(cardId: string, opts: PauseOpts = {}): Promise<Card> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) throw new Error("card not found");
    cardRegistry.assertNotCentralCard(card, "paused");
    if (!card.openedAt) throw new Error("card was never opened — there is no session to pause");
    if (card.pausedAt) return card;
    // `done` is the user's own sticky column: pausing does NOT take the card out of it. And a card
    // already in `paused` has nowhere to move.
    if (card.column !== "paused" && card.column !== "done") placeCard(doc.cards, card, "paused", Date.now());
    if (opts.effective ?? shouldEndSessionOnMove(card.status)) {
      // Idle -> effective pause: the caller kills the session now.
      card.pausedAt = Date.now();
      card.status = null;
      card.statusAt = undefined;
    }
    // working -> PENDING pause: the session stays alive and the green dot is kept; the status hook
    // ends it when Claude finishes (`pausedAt` is NOT stamped now).
    card.updatedAt = Date.now();
    return card;
  });
}

/**
 * HIBERNATES the card: the session is about to be killed for having sat IDLE, and NOTHING else about
 * the card changes — same column, same position, same conversation. It is the quiet cousin of the
 * pause: `pauseCard` files the card away under `paused` because a human decided to park it, this one
 * only records that a terminal went cold, so the board keeps reading like the board you left.
 *
 * Refuses (returns undefined, no throw — the caller is a sweep) anything that is not an idle live
 * session: a card that was never opened, one that is already paused or hibernated, and above all a
 * `working` one, which is Claude in the middle of a task. The dot is cleared with the session: a
 * green or amber dot on a card with no process behind it is a lie.
 */
export async function hibernateCard(cardId: string): Promise<Card | undefined> {
  return store.mutate((doc) => {
    const card = doc.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    cardRegistry.assertNotCentralCard(card, "hibernated");
    if (!hasLiveSession(card)) return undefined;
    if (card.status === "working") return undefined;
    card.hibernatedAt = Date.now();
    card.status = null;
    card.statusAt = undefined;
    // A restart that was waiting for the card to go idle has nothing left to restart.
    card.restartPendingAt = null;
    card.restartReason = undefined;
    // No `updatedAt`: going cold is the OPPOSITE of a sign of life, and `updatedAt` is one of the
    // stamps the done-card retention counts from (retention.ts) — a finished card hibernated an
    // hour after `done` would otherwise get its purge pushed back by that hour.
    return card;
  });
}

// ---------------------------------------------------------------------------
// Managed MCP servers
// ---------------------------------------------------------------------------

export async function listMcps(): Promise<McpServer[]> {
  return (await store.load()).mcps;
}

export async function getMcp(id: string): Promise<McpServer | undefined> {
  return (await store.load()).mcps.find((m) => m.id === id);
}

export interface CreateMcpInput {
  name: string;
  kind: McpKind;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
}

const MCP_ARG_MAX = 200;

/** A sanitized list of variable/header names (trimmed, de-duplicated); THROWS on a bad name. PURE. */
function sanitizeKeys(keys: string[] | undefined, re: RegExp, label: string): string[] | undefined {
  if (!keys || keys.length === 0) return undefined;
  const out: string[] = [];
  for (const k of keys) {
    const v = String(k ?? "").trim();
    if (!re.test(v)) throw new Error(`invalid ${label}: '${k}'`);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Validates the SHAPE of an MCP server: stdio needs a command (no dangerous control characters —
 * `claude mcp` executes it directly, but the name lands inside a JSON heredoc); http/sse need an
 * http(s) URL. Env/header VALUES never appear here (they go to the vault through their own route).
 * PURE, apart from uniqueness of the name, which is checked inside the mutation.
 */
export function normalizeMcpInput(input: CreateMcpInput): Omit<McpServer, "id" | "createdAt"> {
  const name = assertMcpName(input.name);
  const kind = input.kind;
  if (!MCP_KINDS.includes(kind)) throw new Error(`invalid MCP kind: ${String(kind)}`);
  const out: Omit<McpServer, "id" | "createdAt"> = { name, kind };
  if (kind === "stdio") {
    const command = String(input.command ?? "").trim();
    if (!command || command.length > MCP_ARG_MAX || /[\r\n\0]/.test(command)) {
      throw new Error("command is required on a stdio MCP");
    }
    out.command = command;
    const args = (input.args ?? []).map((a) => String(a ?? "")).filter((a) => a.length > 0);
    for (const a of args) {
      if (a.length > MCP_ARG_MAX || /[\r\n\0]/.test(a)) throw new Error(`invalid arg: '${a}'`);
    }
    if (args.length) out.args = args;
    out.envKeys = sanitizeKeys(input.envKeys, MCP_VAR_RE, "environment variable name");
  } else {
    const url = String(input.url ?? "").trim();
    if (!MCP_URL_RE.test(url)) throw new Error("invalid url (expected http(s)://…) on an http/sse MCP");
    out.url = url;
    out.headerKeys = sanitizeKeys(input.headerKeys, MCP_HEADER_RE, "header name");
  }
  return out;
}

export async function createMcp(input: CreateMcpInput): Promise<McpServer> {
  const shape = normalizeMcpInput(input);
  return store.mutate((doc) => {
    if (doc.mcps.some((m) => m.name === shape.name)) throw new Error(`MCP '${shape.name}' already exists`);
    const mcp: McpServer = { id: randomUUID().replace(/-/g, "").slice(0, 12), ...shape, createdAt: Date.now() };
    doc.mcps.push(mcp);
    // A removal still owed for this NAME stays owed. The injection that would replace the deleted
    // config is fail-closed (a secret with no value yet refuses the whole apply), so settling the
    // debt here left the old entry — leaked token in clear — in every profile. The apply pays the
    // removal first and injects the new one right after, so nothing is lost by keeping it.
    return mcp;
  });
}

/**
 * Deletes an MCP from the board AND records, in the same write, that the runner still owes its
 * removal (`mcpDrops`). The removal itself needs the runner, which may be down right now; with the
 * debt kept nowhere, a failed removal was forgotten and the MCP — token in clear text in every
 * profile's `.claude.json` — kept being launched by every new session.
 */
export async function removeMcp(id: string): Promise<McpServer> {
  return store.mutate((doc) => {
    const found = doc.mcps.find((m) => m.id === id);
    if (!found) throw new Error("MCP not found");
    doc.mcps = doc.mcps.filter((m) => m.id !== id);
    // Always a NEW debt, even for a name already owed: a removal running right now may have passed
    // a profile before this registration reached it (see `settleMcpDrops`).
    doc.mcpDrops.push({ name: found.name, id: randomUUID() });
    return found;
  });
}

/** The removals owed right now, receipts included — what `dropDeletedMcps` pays and then settles. */
export async function owedMcpDrops(): Promise<McpDrop[]> {
  return (await store.load()).mcpDrops.map((d) => ({ ...d }));
}

/**
 * The runner removed these: the debt is paid. Settled by RECEIPT, not by name — a removal owed
 * again meanwhile (same name, newer id) stays owed for the next apply.
 */
export async function settleMcpDrops(paid: readonly McpDrop[]): Promise<void> {
  if (paid.length === 0) return;
  const ids = new Set(paid.map((d) => d.id));
  await store.mutate((doc) => {
    doc.mcpDrops = doc.mcpDrops.filter((d) => !ids.has(d.id));
  });
}

// ---------------------------------------------------------------------------
// Shares — who else can reach a card or a project
// ---------------------------------------------------------------------------

/** Every share on one thing. */
export async function sharesForTarget(kind: ShareKind, targetId: string): Promise<Share[]> {
  return (await store.load()).shares.filter((s) => s.kind === kind && s.targetId === targetId);
}

/** Every share held by one person. */
export async function sharesForUser(userId: string): Promise<Share[]> {
  return (await store.load()).shares.filter((s) => s.userId === userId);
}

export interface ShareInput {
  kind: ShareKind;
  targetId: string;
  userId: string;
  level?: string;
}

/**
 * Shares a card or a project with somebody. IDEMPOTENT: sharing the same thing with the same person
 * again only updates the level, so the UI can send the state it wants instead of diffing first.
 *
 * The TARGET is checked here (a share pointing at a card that does not exist would be a permission
 * on nothing); the USER is checked by the route, which is the layer that knows about accounts.
 */
export async function shareWith(input: ShareInput): Promise<Share> {
  const kind = input?.kind === "project" ? "project" : "card";
  const targetId = String(input?.targetId ?? "").trim();
  const userId = String(input?.userId ?? "").trim();
  const level = assertShareLevel(input?.level ?? "work");
  if (!targetId) throw new Error(`${kind} not found`);
  if (!userId) throw new Error("user not found");
  return store.mutate((doc) => {
    const sharedCard = kind === "card" ? doc.cards.find((candidate) => candidate.id === targetId) : undefined;
    const exists = kind === "card" ? sharedCard !== undefined : doc.projects.some((candidate) => candidate.id === targetId);
    if (!exists) throw new Error(`${kind} not found`);
    if (sharedCard) cardRegistry.assertNotCentralCard(sharedCard, "shared");
    const found = doc.shares.find((s) => s.kind === kind && s.targetId === targetId && s.userId === userId);
    if (found) {
      found.level = level;
      return found;
    }
    const share: Share = { kind, targetId, userId, level, createdAt: Date.now() };
    doc.shares.push(share);
    return share;
  });
}

/** Takes a share away. Returns false when there was none — unsharing twice is not an error. */
export async function unshare(kind: ShareKind, targetId: string, userId: string): Promise<boolean> {
  return store.mutate((doc) => {
    const before = doc.shares.length;
    doc.shares = doc.shares.filter(
      (s) => !(s.kind === kind && s.targetId === targetId && s.userId === userId),
    );
    return doc.shares.length < before;
  });
}

/**
 * Drops every share held by a person — called when their account is removed, so a later user with a
 * recycled id could never inherit somebody else's access.
 */
export async function removeSharesForUser(userId: string): Promise<number> {
  return store.mutate((doc) => {
    const before = doc.shares.length;
    doc.shares = doc.shares.filter((s) => s.userId !== userId);
    return before - doc.shares.length;
  });
}
