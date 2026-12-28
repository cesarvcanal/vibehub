/**
 * SDK DRIVER PROTOCOL — the pure contract shared by the driver process (runs in the runner) and the
 * back service that bridges it. The driver writes NEWLINE-DELIMITED JSON on stdout; the back parses
 * each line into a `DriverEvent` and relays it to the front over the `/api/cards/:id/sdk` websocket.
 *
 * Nothing here has side effects — it is types, a line parser, and the permission classifier. The
 * driver embeds a COPY of `classifySensitivity`/`sdkPermissionDecision` (an .mjs cannot import from
 * the compiled back), so this file is the CANONICAL spec and the unit-tested source of truth; keep
 * `sdk-driver.mjs`'s inline copy in step with it.
 */

// Type-only (erased at compile time): the workflow frame's shape IS the probe's result, and this
// keeps the file free of runtime imports (and of the probe's config/host side of the graph).
import type { WorkflowFeedItem, WorkflowRun } from "./workflowProbe.js";
import type { RateLimitEvent } from "./rateLimit.js";
import type { ContextUsageEvent } from "./contextUsage.js";
import type { AgentTaskEvent, RawTaskEvent, RawToolResultEvent } from "./toolResult.js";
import { defusedCommandList } from "../../utils/ultraWords.js";
import { asInstant } from "./fields.js";

/* ------------------------------------------------------------------ events */

/** A block of assistant text (consolidated, from an `assistant` message). */
export interface AssistantTextEvent {
  type: "assistant_text";
  text: string;
  /**
   * Said by a SUBAGENTE (Agent/Task), not by the main agent: the id of the tool call that started
   * it. Absent = the main agent. See `ToolUseEvent.parentToolUseId`.
   */
  parentToolUseId?: string;
}
/** A live text delta (only when the driver runs with partial messages on). */
export interface AssistantDeltaEvent { type: "assistant_delta"; text: string }
/**
 * The model's REASONING (the consolidated `thinking` block) and its live delta.
 *
 * Why it exists: while the agent works, the screen only showed a spinner with "Trabalhando…" —
 * it could be half a second or ten minutes, and whoever was waiting had no way of knowing whether it was on
 * the right track. The reasoning is the only thing the model produces BEFORE the answer, so it is what
 * turns waiting into following along.
 *
 * It is NOT persisted in the history (see `replayableHistoryEvent`): it is guidance of the moment, like
 * `turn_absorbed`. What stays on disk is the conversation — message, tool, answer.
 */
export interface ThinkingEvent { type: "thinking"; text: string }
export interface ThinkingDeltaEvent { type: "thinking_delta"; text: string }
/** A tool call the agent is about to run (or ran). */
export interface ToolUseEvent {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /**
   * The call was made by a SUBAGENTE: the id of the Agent/Task call that started it (the CLI's
   * `parent_tool_use_id`), so the screen draws it under that call, not as the main agent's.
   * Subagent stream deltas are never emitted — only these consolidated frames, marked.
   */
  parentToolUseId?: string;
}
/**
 * THE TOOL STILL BEING GENERATED. The `tool_use` only exists when the model finishes writing the
 * whole input — in a 400-line Write, tens of seconds with nothing to show. These three
 * signals say what is being generated and how long the tool has been running, and only for the
 * MAIN agent (the subagents' are discarded in the driver, like the text deltas):
 *
 * - `tool_use_start`: the model OPENED the tool's block — the same `id` as the `tool_use` to come,
 *   which the screen uses to swap the provisional line for the final one in place.
 * - `tool_input_progress`: how much of the input is already out (JSON bytes, throttled in the driver) and the
 *   file, as soon as the path shows up in the partial JSON. Never after the complete `tool_use`.
 * - `tool_progress`: how long the tool has been running (the CLI's `SDKToolProgressMessage`).
 *
 * Ephemeral, like the reasoning: they do NOT go into the history (see `replayableHistoryEvent`). What the
 * conversation keeps is the complete `tool_use`.
 */
export interface ToolUseStartEvent { type: "tool_use_start"; id: string; name: string }
export interface ToolInputProgressEvent { type: "tool_input_progress"; id: string; bytes: number; filePath?: string }
export interface ToolProgressEvent { type: "tool_progress"; id: string; elapsedSeconds: number }
/** The session id — emitted as soon as the driver learns it, and again on the result. */
export interface SessionEvent { type: "session"; sessionId: string }
/** A permission decision the driver's PreToolUse gate made (observability + the escalation's outcome). */
export interface PermissionEvent {
  type: "permission";
  tool: string;
  decision: "allow" | "deny";
  sensitive: boolean;
  reason?: string;
  /** Present when the decision answers a `permission_request` (the same id), so the front can pair them. */
  id?: string;
  /** True when the deny happened because nobody answered within the timeout. */
  timedOut?: boolean;
}
/**
 * A SENSITIVE tool call is waiting for the human: the driver pauses the agent (the PreToolUse hook
 * awaits) until a `permission_decision` control with this `id` arrives on stdin — or the timeout
 * (PERMISSION_TIMEOUT_MS) denies it. The front renders this as the "Permitir / Negar" card.
 */
export interface PermissionRequestEvent {
  type: "permission_request";
  id: string;
  tool: string;
  input?: unknown;
  reason?: string;
}
/* ------------------------------------------------------- user questions */

/** One selectable option of a question (mirror of AskUserQuestion's option shape). */
export interface UserQuestionOption { label: string; description?: string }
/** One question the agent asked, with its selectable options. */
export interface UserQuestionItem {
  question: string;
  /** Short chip-like title ("Auth", "Deploy"…). */
  header?: string;
  options: UserQuestionOption[];
  /** True = the person may pick several options. */
  multiSelect?: boolean;
}
/**
 * The agent called AskUserQuestion: instead of executing, the driver pauses the turn and asks the
 * HUMAN — the front renders this as a question card with clickable options (plus a free-text
 * "other answer" field). Answered by a `question_answer` control with the same `id`, or the
 * timeout (QUESTION_TIMEOUT_MS) reports "no answer" to the model.
 */
export interface UserQuestionEvent {
  type: "user_question";
  id: string;
  questions: UserQuestionItem[];
}
/** One question's answer: the chosen option labels (free text arrives as one more string). */
export interface UserQuestionAnswer { selected: string[] }
/** How a `user_question` ended — pairs by `id`, so a replayed card can settle. */
export interface QuestionResultEvent {
  type: "question_result";
  id: string;
  answers?: UserQuestionAnswer[];
  /** True when nobody answered within the timeout (the model was told "no answer"). */
  timedOut?: boolean;
  /** The person answered BY MESSAGE instead of clicking: the card was replaced by what they said. */
  superseded?: boolean;
  /**
   * ORPHAN QUESTION: the words with which the answer reached the model (`buildOrphanAnswerText`). There is no
   * `user` line in the history for it — the settled card is the visible record —, so THIS is the
   * key that keeps the transcript from republishing it as terminal speech on a replay.
   */
  sent?: string;
  /**
   * CANCELLED BY SOMEONE (production, 2026-10-26): with no answer, no expired deadline and no message to
   * replace it, the question only drops because the turn was STOPPED — the stop button, the queue's "enviar agora"
   * or an edit. With two people on the card, the card vanished from the other one's screen as "sem
   * resposta", which looks like an expired deadline. The manager stamps who stopped it (`cancelledBy`, absent when
   * the tab has no author) and how (`cancelledHow`).
   */
  cancelledBy?: string;
  cancelledHow?: StopHow;
}

/** How a turn was stopped: the stop button, the queue's "enviar agora" or the edit of a message. */
export type StopHow = "stop" | "send_now" | "edit";

/**
 * A user send arrived while a turn was ALREADY running: with streaming input the driver pushed it
 * into the live stream and the CLI folds it into the running turn (the model absorbs it at its
 * next step) — it will NOT produce its own `result`. The manager takes back that send's +1 on its
 * turn count; the front labels the bubble ("entrou no turno em andamento") so the message never
 * looks lost. Live-only feedback: it is not replayed (by the time of a replay the turn is history).
 */
export interface TurnAbsorbedEvent { type: "turn_absorbed" }

/**
 * An EDIT was applied, and how.
 *
 * `ok: true` means the conversation was REWOUND: the session resumed at `at` (the kept turn's
 * assistant entry) and everything after it — the half answer, its tools, the original message —
 * is gone from the model's context. The screen must drop those rows too, or it would be showing a
 * conversation the model no longer has.
 *
 * `ok: false` means the driver refused to rewind and fell back to a SUPERSEDE (the edit went as a
 * new turn saying "disregard that, this stands"). `reason` says why, and both reasons are real:
 * `no-fork-point` = there is nothing to go back to yet (the first message of a session);
 * `absorbed` = a message joined the turn in flight after the one being edited, and a rewind would
 * throw that message away with no bubble and no trace. Live-only: never replayed, because a
 * replay reads the history the edit already rewrote.
 */
export interface RewoundEvent {
  type: "rewound";
  ok: boolean;
  /**
   * The chain entry the session was resumed at. Only on `ok: true`. Named `uuid` and not `at`
   * because a history event's `at` is a TIMESTAMP, and these two share a type.
   */
  uuid?: string;
  reason?: "no-fork-point" | "absorbed" | "not-delivered";
  /** On `ok: true`: the edited message's original words — the screen cuts from THAT row. */
  originalText?: string;
  /**
   * On `ok: true`, stamped by the back (the driver does not know it): the edit's NEW words — the
   * screen cuts UP TO that row. With another person on the card it is not the last message: their
   * send can land between the edit and this confirmation.
   */
  text?: string;
  /** On `ok: true`, stamped by the back: the edit was of the FIRST message (see `EditUserControl`). */
  first?: boolean;
}

/** End of a turn. */
export interface ResultEvent {
  type: "result";
  subtype?: string;
  isError: boolean;
  sessionId?: string;
  result?: string;
  permissionDenials?: unknown[];
  turnActive?: boolean;
}
/**
 * ONE invocable command of the card's session — a SKILL, a plugin command, a project command in
 * `.claude/commands/`, or one of Claude Code's own. The CLI already knows all of them (it is what
 * `/` lists in the TUI); the driver merely forwards the list so the chat can offer the same menu.
 */
export interface SlashCommandInfo {
  /** Without the leading slash, as the CLI reports it (`code-review`, `plugin:command`). */
  name: string;
  description?: string;
  /** What comes after the name (`[low|medium|high] [<pr#>]`) — shown as a hint, never sent. */
  argumentHint?: string;
  /** Alternate names that resolve to the same command (`/review` → `/code-review`). */
  aliases?: string[];
  /**
   * WHERE the command comes from, so the menu can group it. `skill` = an Agent Skill (the CLI's
   * init lists them by name), `plugin` = provided by an installed plugin, `command` = everything
   * else (Claude Code's own and the repo's `.claude/commands/`).
   */
  source: "skill" | "plugin" | "command";
}

/**
 * The session's command CATALOGUE, emitted when the driver learns it (the CLI's `init`) and again
 * whenever it changes (`commands_changed` — a skill discovered mid-session). It is STATE, not
 * conversation: never written to the history, always re-sent to a socket that attaches later.
 */
export interface CatalogEvent { type: "catalog"; commands: SlashCommandInfo[] }
/**
 * The reasoning level a session with NO level pinned runs on — the account's (its settings), else
 * the model's default — asked of the CLI at the driver's boot, before any turn. STATE for the card
 * bar's pill, which otherwise knew nothing until the first reply stamped the transcript; consumed by
 * the manager, never written to the history nor sent to a browser.
 */
export interface EffortDefaultEvent { type: "effort_default"; effort: string }
/**
 * The answer to a `set_effort` (same `id`): `effort` = the level the session says the next call to
 * the model uses (absent when it does not say); `error` = the switch was not applied. State for the
 * caller, consumed by the manager: never written to the history nor sent to a browser.
 */
export interface EffortAckEvent { type: "effort_ack"; id: string; effort?: string; error?: string }
/**
 * A level switched in the pill replaced the one an `ultrathink`/`ultracode` keyword raised for the
 * turn in flight. The chat's activity bar drops its "high effort" on it: the order of the switch and
 * the keyword is the driver's, and only the driver knows it. Forwarded to the browser, never written
 * to the history (the bar is the live turn's).
 */
export interface KeywordEffortReplacedEvent { type: "keyword_effort_replaced" }
/**
 * Output of a LOCAL slash command (`/cost`, `/usage`): the CLI answers it itself, without a model
 * turn. Without this the chat swallowed the answer and the command looked like it did nothing.
 */
export interface LocalOutputEvent { type: "local_output"; text: string }
export interface CommandAgentTool { name: string; input: Record<string, string> }
export interface RunningCommandAgentEvent { type: "command_agent"; agentId: string; status: "running"; description: string; startedAt?: number; toolCount?: number; currentTool?: CommandAgentTool; updatesStopped?: true }
export type CommandAgentEvent =
  | RunningCommandAgentEvent
  | { type: "command_agent"; agentId: string; status: Exclude<AgentTaskEvent["status"], "running">; description: string; toolCount?: number };
/**
 * The answer to a `/btw` — the SIDE question the person asked with the turn running. It comes from a
 * separate query (the forked session, no tools, recording nothing in it), so the main agent
 * never reads it and its turn goes on untouched. `error` instead of `text` when the query
 * failed. It stays in the card's log: it is the person's conversation, and the F5 redraws question and answer.
 */
export interface BtwAnswerEvent { type: "btw_answer"; id: string; question: string; text?: string; error?: string }
/**
 * The conversation's COMPACTION — the person's `/compact` or the CLI's automatic one, when the window fills up.
 * The CLI summarises the conversation in seconds or minutes without saying anything on the text stream, and in the chat that
 * looked like a stuck turn. `started` opens the line with the bar; `done` closes it with how much the
 * conversation took before and after; `failed` with the reason (the CLI refused, or the turn stopped midway).
 */
export interface CompactionEvent {
  type: "compaction";
  phase: "started" | "done" | "failed";
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string;
  /** Only on `started`, set by the back: when it started (ms), so the bar counts the right time. */
  startedAt?: number;
}
/** One live background task, as the driver forwards it from the CLI. */
export interface BackgroundTaskInfo { id: string; type: string; description: string; /** The call that spawned the task — ties the tray to its card. */ toolUseId?: string }
/**
 * The LIVE set of background tasks (a Bash with `run_in_background`, a subagent, a
 * monitor) — the work that goes on after the turn's `result`. A LEVEL signal coming from the CLI
 * (`background_tasks_changed`): each event REPLACES the previous one; empty = nothing running. Session
 * state, like the catalog: it never goes into the history.
 */
export interface BackgroundTasksEvent { type: "background_tasks"; tasks: BackgroundTaskInfo[]; processEnded?: boolean }
/**
 * The CLI RESET the conversation (`/clear`, or another new-session flow): the model goes on in a NEW session,
 * without the previous context. The card's screen and log have to forget the old conversation too — otherwise the
 * /clear seemed not to have worked, and the F5 brought everything back.
 */
/**
 * The plan limit warning, live (the CLI's `rate_limit_event`). SESSION state, like the
 * background tasks: it replaces the previous reading of the same window, never goes into the history,
 * and is resent to whoever connects later. Units already normalised by the manager (see ./rateLimit.ts).
 */
export type { RateLimitEvent };
/**
 * How much of the context window the session takes (the `/context`), read at the end of each turn. SESSION
 * state like the limit warning; tokens and percentage already normalised by the manager (./contextUsage.ts).
 */
export type { ContextUsageEvent };
export interface ConversationResetEvent { type: "conversation_reset"; trigger?: string }
export interface LoginFailedEvent { type: "login_failed"; parentToolUseId?: string }
export interface LoginRestoredEvent { type: "login_restored" }
export interface SubscriptionDisabledEvent { type: "subscription_disabled"; parentToolUseId?: string }
export type AccountAccessLossEvent = LoginFailedEvent | SubscriptionDisabledEvent;
export interface UsageLimitedEvent { type: "usage_limited"; rateLimit?: unknown }
/** The driver is up and ready to accept the first user message. The back stamps `turnActive` on
 *  every `ready` it sends (real or synthesized on reattach) with the manager's live turn count, so
 *  a view mounting mid-turn knows work is running (reattach mid-turn: Terminal↔Chat during a turn
 *  remounted the view and the "Trabalhando…" spinner never lit). */
export interface ReadyEvent { type: "ready"; resume?: string; turnActive?: boolean; agentWorking?: boolean }
export interface AgentWorkingEvent { type: "agent_working"; working: boolean }
/** The driver hit an error (SDK threw, auth missing, etc.). */
export interface DriverErrorEvent { type: "error"; message: string }
/** A line that was NOT valid JSON, or an unknown event — surfaced rather than swallowed. */
export interface ParseErrorEvent { type: "parse_error"; raw: string }
/**
 * THE WORKFLOW FLEET, live. Synthesised by the BACK (like `parse_error`), never by the driver: the
 * `Workflow` tool returns right away and works in the background, so between the call and the final
 * answer the stream brings nothing — the one who knows what is happening is the journal on disk, read by the
 * probe in services/sdk/workflow.ts. It lives only on the screen: it does not go into the history (a snapshot that
 * moves is not conversation), and a tab that connects midway gets the last one from memory.
 *
 * The frame IS the probe's `WorkflowRun` with the `type` in front (the manager spreads it whole:
 * `{ type: "workflow_progress", ...run }`), so the type is DERIVED from it instead of redeclared. The
 * hand-made copy had already fallen behind: it said nothing about `total`/`done` — the count of the whole
 * journal, which is what decides whether the fleet is done and which the front reads — even though both were on the wire.
 */
export type WorkflowProgressEvent = { type: "workflow_progress" } & WorkflowRun;

export type DriverEvent =
  | RawToolResultEvent
  | RawTaskEvent
  | AssistantTextEvent
  | AssistantDeltaEvent
  | ThinkingEvent
  | ThinkingDeltaEvent
  | ToolUseEvent
  | ToolUseStartEvent
  | ToolInputProgressEvent
  | ToolProgressEvent
  | SessionEvent
  | PermissionEvent
  | PermissionRequestEvent
  | UserQuestionEvent
  | QuestionResultEvent
  | TurnAbsorbedEvent
  | RewoundEvent
  | CatalogEvent
  | EffortDefaultEvent
  | EffortAckEvent
  | KeywordEffortReplacedEvent
  | LocalOutputEvent
  | CommandAgentEvent
  | BtwAnswerEvent
  | CompactionEvent
  | BackgroundTasksEvent
  | RateLimitEvent
  | LoginFailedEvent
  | SubscriptionDisabledEvent
  | UsageLimitedEvent
  | ContextUsageEvent
  | ConversationResetEvent
  | ResultEvent
  | ReadyEvent
  | DriverErrorEvent
  | WorkflowProgressEvent
  | ParseErrorEvent;

/** The event `type` values the driver is allowed to emit (parse_error is synthesised by the back). */
const DRIVER_EVENT_TYPES = new Set([
  "assistant_text",
  "assistant_delta",
  "thinking",
  "thinking_delta",
  "tool_use",
  "tool_use_start",
  "tool_input_progress",
  "tool_progress",
  "tool_result",
  "task_started",
  "task_progress",
  "task_notification",
  "session",
  "permission",
  "permission_request",
  "user_question",
  "question_result",
  "turn_absorbed",
  "rewound",
  "catalog",
  "effort_default",
  "effort_ack",
  "keyword_effort_replaced",
  "local_output",
  "command_agent",
  "btw_answer",
  "compaction",
  "background_tasks",
  "rate_limit",
  "login_failed",
  "subscription_disabled",
  "usage_limited",
  "context_usage",
  "conversation_reset",
  "result",
  "ready",
  "error",
]);

/**
 * Parse ONE stdout line from the driver into a `DriverEvent`. A blank line yields null (skip it); a
 * line that is not valid JSON, or whose `type` the back does not recognise, becomes a
 * `parse_error` so nothing is silently dropped. PURE.
 */
export function parseDriverLine(line: string): DriverEvent | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "parse_error", raw: trimmed };
  }
  if (typeof parsed !== "object" || parsed === null) return { type: "parse_error", raw: trimmed };
  const type = (parsed as { type?: unknown }).type;
  if (typeof type !== "string" || !DRIVER_EVENT_TYPES.has(type)) return { type: "parse_error", raw: trimmed };
  return parsed as DriverEvent;
}

/* ------------------------------------------------------- control (stdin) */

/**
 * A message the front sends TO the driver over stdin (one JSON object per line).
 *
 * `cid` is the browser's DELIVERY RECEIPT id (see `ClientFrameOutcome` in ./manager.ts): it never
 * reaches the driver — `encodeControl` strips it — and exists only so the back can answer
 * "gravei esta mensagem" (`user_ack`) or "não peguei" (`user_nack`). Without it a send into a
 * half-open socket looked identical to a delivered one, and the message vanished on the next F5.
 */
export interface UserControl {
  type: "user";
  text: string;
  cid?: string;
  /**
   * The queue's "Enviar agora": with a main-agent tool running, the driver interrupts so the
   * message is read right away — without it the CLI only reads it when the tool returns (see `sendUserNow`
   * in sdk-driver.mjs). Absent = the usual send, which folds into the turn in progress.
   */
  now?: true;
  /**
   * Only the back sets this (the browser has no way to: `parseSdkClientFrame` builds the control from scratch). The
   * message does NOT release the open question cards — it is another person's late answer to an
   * already closed card (`buildLateAnswerText`), and the question the agent asked afterwards still stands.
   */
  keepQuestions?: true;
}
/**
 * Stop the running turn. `reason` is the front saying WHY it stopped — today only `"edit"`: the
 * person clicked the pencil to correct a message while the agent was still working on the old one
 * (the reported bug: the edit bar opened and the agent kept answering the message being edited).
 * The manager uses it to pick which note narrates the cut in the conversation; a plain stop (the
 * composer's button) carries no reason and gets the plain note.
 */
export interface InterruptControl { type: "interrupt"; reason?: "edit" }
/** The human's answer to a `permission_request` — `id` pairs it with the awaiting call. */
export interface PermissionDecisionControl { type: "permission_decision"; id: string; allow: boolean }
/** The human's answer to a `user_question` — one entry per question, in order. */
export interface QuestionAnswerControl {
  type: "question_answer";
  id: string;
  answers: UserQuestionAnswer[];
  /**
   * Only the back sets this: what goes to the MODEL when other people also answered the card
   * (`mergePeerAnswers`). `answers` stays clean — it is what comes back in the `question_result` and the card draws.
   */
  forModel?: UserQuestionAnswer[];
}
/**
 * The user EDITED a message he already sent — a REWIND of the conversation when that is safe.
 *
 * The driver takes the session back to just before the original (`resumeSessionAt`) and sends
 * `text` in its place, so the model never read the version being corrected. When a rewind is not
 * safe — nothing to go back to, or a message joined the turn in flight and would be discarded
 * with it — the driver falls back to `fallback`, the same edit written as a SUPERSEDE ("disregard
 * that, this stands"), which is what this control did in every case before rewinding existed. The
 * `rewound` event reports which path was taken.
 *
 * `original` is the message being replaced (how the front marks it "editada"), `text` the version
 * that now stands. Provenance stays the USER's: it is his speech, corrected.
 *
 * `first`: the bubble edited is the FIRST message of the conversation on the screen. Words alone
 * cannot say which copy was clicked — a message re-sent after an error has the same words, and every
 * layer used to pick the NEWEST copy, so editing the first message rewound to the second (production,
 * 2026-10-19). With `first` there is nothing before it to keep: the driver starts a new session and
 * the log and the screen cut from the first copy.
 */
export interface EditUserControl { type: "edit_user"; original: string; text: string; cid?: string; fallback?: string; first?: boolean }
/**
 * The conversation moved OUTSIDE the chat (the Terminal tab wrote in the same session): the driver's open
 * stream is no longer at the end of the file. It marks it and reconnects on the NEXT send — see `staleView` in
 * sdk-driver.mjs. Born in the back (mirror), never in the browser.
 */
export interface ReanchorControl { type: "reanchor" }
/**
 * A `/btw`'s question, already without the command — the composer recognises the command and sends this frame
 * of its own (never a `user`). `id` belongs to the browser and matches the answer (`btw_answer`) with its line.
 */
export interface BtwControl { type: "btw"; id: string; question: string }
/**
 * THE CARD'S INTELLIGENCE CHANGED with the driver up: the driver applies the level to the live session
 * (`applyFlagSettings`), mid-turn included — the next call to the model already goes out on it, without
 * restarting anything. `null` = back to the account's default, also live. Born in the back (switch in the
 * pill), never in the browser. The driver answers with an `effort_ack` carrying the same `id`.
 */
export interface SetEffortControl { type: "set_effort"; id: string; effort: string | null }
export type DriverControl =
  | UserControl
  | BtwControl
  | SetEffortControl
  | InterruptControl
  | PermissionDecisionControl
  | QuestionAnswerControl
  | EditUserControl
  | ReanchorControl;

/**
 * The `/btw` in the "/" menu. The CLI treats it as a terminal command (or does not even list it in SDK mode), and
 * the one that answers here is the panel itself — so the entry is ours, and replaces the CLI's if there is one.
 */
/** Cap on the side question: it goes to the prompt, to the card's log and to every tab. */
export const BTW_QUESTION_MAX = 8_000;

export const BTW_COMMAND: SlashCommandInfo = {
  name: "btw",
  source: "command",
  description: "Pergunta lateral: responde com o contexto da conversa, sem interromper o turno",
  argumentHint: "<pergunta>",
};

/** The catalog with `/btw` at the end, only once. PURE. */
export function withBtwCommand(commands: SlashCommandInfo[]): SlashCommandInfo[] {
  return [...commands.filter((c) => c.name !== BTW_COMMAND.name), BTW_COMMAND];
}

/**
 * The supersede wrapper an EDITED message wears on its way to the MODEL. The original was already
 * read — pretending it never existed would be lying to the context — so the edit says exactly what
 * happened: disregard that version, this one stands. Kept in pt-BR deliberately: it is the user's
 * own speech act, and this panel's users speak pt-BR to their agents. PURE.
 */
export function buildSupersedeText(original: string, text: string): string {
  return (
    `[correção do usuário — desconsidere a mensagem anterior:\n` +
    `«${original}»\n` +
    `e considere esta versão no lugar:]\n\n` +
    text
  );
}

export const BACKGROUND_NOTICE_LIST_MAX = 8;

/**
 * The answer to an ORPHANED question card, on its way to the model as a plain user message.
 *
 * The driver that asked died (a deploy, a crash, a hibernate) and its successor never heard of the
 * card — there is no tool call left to answer. The choices still matter, so they travel as words:
 * each question quoted next to what was chosen, so the resumed model knows exactly what it reads.
 * `questions` null = the card's text is gone from the history; the answers still go. pt-BR for the
 * same reason as the supersede wrapper: it is the user's own speech act. PURE.
 */
export function buildOrphanAnswerText(
  questions: UserQuestionItem[] | null,
  answers: UserQuestionAnswer[],
  lostBackground: readonly string[] = [],
): string {
  const lines = answerLines(questions, answers);
  const text =
    `[resposta às suas perguntas — o processo reiniciou antes de a resposta chegar à ferramenta, ` +
    `então ela vem por mensagem; siga com estas escolhas:]\n\n` +
    lines.join("\n");
  if (lostBackground.length === 0) return text;
  // The restart that left the card up also killed what was running in the background — its completion
  // notice will never arrive, and the agent would sit waiting for it.
  // Only the quoted command is disarmed; the answer is the person's speech and counts as they wrote it.
  const list = defusedCommandList(lostBackground.slice(0, BACKGROUND_NOTICE_LIST_MAX));
  return `${text}\n\nO reinício também encerrou o que estava rodando em segundo plano — o resultado disso não vai ` +
    `chegar:\n${list}\nConfira o estado atual, rode de novo o que ainda for necessário e siga até o fim.`;
}

export const CODE_REVIEWER_AGENT_TYPE = "code-reviewer";
const TYPED_CODE_REVIEW = /^\/code-review(?:\s+([\s\S]*))?$/;

export function routeCodeReviewCommand(text: string, allowBuiltinCodeReview: boolean): string {
  if (allowBuiltinCodeReview) return text;
  const typedCommand = TYPED_CODE_REVIEW.exec(text);
  if (!typedCommand) return text;
  const args = (typedCommand[1] ?? "").trim();
  const argumentWords = args.split(/\s+/);
  if (argumentWords[0] === "ultra") return text;
  const fixStep = argumentWords.includes("--fix")
    ? " The arguments ask for --fix: once the review is back, apply the findings yourself, since the profile does not edit files."
    : "";
  return `The person typed /code-review with the arguments \`${args}\`. In vibehub, code reviews run in the Code Review profile: dispatch the Agent tool with subagent_type "${CODE_REVIEWER_AGENT_TYPE}", description "/code-review", and as its prompt a review of the change those arguments name (no arguments: the current branch against its base), with the arguments verbatim.${fixStep} Tell the person which profile ran the review.`;
}

export function appendStoppedTasksNotice(text: string, stoppedTasks: readonly string[]): string {
  const isSlashCommand = text.trimStart().startsWith("/");
  if (stoppedTasks.length === 0 || isSlashCommand) return text;
  const list = defusedCommandList(stoppedTasks.slice(0, BACKGROUND_NOTICE_LIST_MAX));
  return `${text}\n\n[vibehub: o que rodava em segundo plano foi parado antes de terminar e o resultado não vai chegar:]\n` +
    `${list}\nNão diga que ainda está rodando; rode de novo o que ainda for necessário.`;
}

/** The request that accompanies answers from different people to the same card. */
const MULTI_ANSWER_NOTE =
  "(respostas de pessoas diferentes no mesmo card: analise todas juntas; se forem contraditórias ou " +
  "confusas, pergunte de novo com AskUserQuestion antes de seguir)";

function cleanChoices(list: readonly unknown[] | undefined): string[] {
  return (Array.isArray(list) ? list : [])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s !== "");
}

/** Each answered question quoted next to the choice — the body of the answers that become a message. */
function answerLines(questions: UserQuestionItem[] | null, answers: UserQuestionAnswer[]): string[] {
  const lines: string[] = [];
  answers.forEach((answer, i) => {
    const chosen = cleanChoices(answer?.selected);
    if (chosen.length === 0) return;
    const question = questions?.[i]?.question;
    lines.push(`- ${question ? `«${question}»` : `pergunta ${i + 1}`} → ${chosen.join(", ")}`);
  });
  return lines;
}

/**
 * TWO PEOPLE, ONE QUESTION (production, 2026-11-03): what goes to the MODEL when the answer sent
 * meets drafts from OTHER people on the card (the ones the screen shows) — each choice with the name of
 * whoever made it and the request to analyse everything and ask again if it does not add up. A draft equal to what was
 * sent does not count as another opinion. Null = no other opinion: the usual answer goes. PURE.
 */
export function mergePeerAnswers(
  answers: UserQuestionAnswer[],
  sender: string | undefined,
  drafts: ReadonlyMap<string, Pick<QuestionDraft, "picked" | "other">> | undefined,
): UserQuestionAnswer[] | null {
  const peers = [...(drafts ?? [])].filter(([name]) => name !== sender);
  if (peers.length === 0) return null;
  const count = Math.max(answers.length, ...peers.map(([, d]) => Math.max(d.picked.length, d.other.length)));
  let merged = false;
  const out: UserQuestionAnswer[] = [];
  for (let i = 0; i < count; i++) {
    const own = cleanChoices(answers[i]?.selected);
    const same = (chosen: string[]): boolean =>
      chosen.length === own.length && chosen.every((c) => own.includes(c));
    const peerLines = peers.flatMap(([name, draft]) => {
      const chosen = [...cleanChoices(draft.picked[i]), ...cleanChoices([draft.other[i]])];
      return chosen.length > 0 && !same(chosen) ? [`${name}: ${chosen.join(", ")}`] : [];
    });
    if (peerLines.length === 0) {
      out.push({ selected: [...(answers[i]?.selected ?? [])] });
      continue;
    }
    merged = true;
    out.push({
      selected: [...(own.length > 0 ? [`${sender ?? "quem enviou"}: ${own.join(", ")}`] : []), ...peerLines, MULTI_ANSWER_NOTE],
    });
  }
  return merged ? out : null;
}

/**
 * THE ANSWER THAT ARRIVES LATER: another person answered the card the first answer already closed. It is not
 * lost — it goes to the model as a message (`sent`), quoting each question, so it compares it with the
 * previous one and asks again if the two do not match. `shown` is the conversation line: only what the
 * person chose, without the instruction to the model. Null = nothing chosen, nothing to send. PURE.
 */
export function buildLateAnswerText(
  questions: UserQuestionItem[] | null,
  answers: UserQuestionAnswer[],
  by: string | undefined,
  firstBy: string | null | undefined,
): { shown: string; sent: string } | null {
  const lines = answerLines(questions, answers);
  if (lines.length === 0) return null;
  const who = by ?? "outra pessoa";
  const first = firstBy ? ` (a de ${firstBy})` : "";
  return {
    shown: `Também respondi ao cartão de pergunta:\n\n${lines.join("\n")}`,
    sent:
      `[${who} também respondeu à sua pergunta, depois que a primeira resposta${first} já tinha seguido:]\n\n` +
      lines.join("\n") +
      `\n\nAnalise junto com a resposta anterior. Se combinarem, siga considerando as duas. Se forem ` +
      `contraditórias ou confusas, pergunte de novo com AskUserQuestion antes de seguir.`,
  };
}

/**
 * The conversation NOTES the back writes when a turn is cut short. They travel as CODES, not
 * prose: the front translates them (like `terminal-activity`), so the same log reads in pt-BR and
 * in English, and a replay after F5 still explains why the answer above stops mid-sentence.
 */
export const NOTE_TURN_INTERRUPTED = "turn-interrupted";
export const NOTE_TURN_INTERRUPTED_EDIT = "turn-interrupted-edit";
/** The note left in place of the conversation erased by a `/clear`. A code, translated by the front. */
export const NOTE_CONVERSATION_CLEARED = "conversation-cleared";

/** Which note narrates a stop. PURE. */
export function interruptNote(control: InterruptControl): string {
  return control.reason === "edit" ? NOTE_TURN_INTERRUPTED_EDIT : NOTE_TURN_INTERRUPTED;
}

/**
 * Serialise a control message as one stdin line (with the trailing newline). The browser's `cid`
 * is a back↔front receipt id and is STRIPPED here — the driver's protocol knows nothing about it
 * and an unknown field must never travel into the model's input. PURE.
 */
export function encodeControl(control: DriverControl): string {
  const { cid: _cid, ...forDriver } = control as DriverControl & { cid?: string };
  return JSON.stringify(forDriver) + "\n";
}

/** The receipt id the browser stamped on a frame, when it stamped one. PURE. */
function frameCid(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cid = (raw as { cid?: unknown }).cid;
  return typeof cid === "string" && cid !== "" && cid.length <= 64 ? cid : undefined;
}

/** Interpret a browser frame as a driver control message. A bare string = a user message. PURE. */
export function parseSdkClientFrame(raw: string): DriverControl | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown; text?: unknown; id?: unknown; allow?: unknown };
      if (parsed.type === "interrupt") {
        // Only the reason the manager knows how to narrate survives the wire — anything else
        // degrades to a plain stop instead of becoming an unexplained note in the conversation.
        return (parsed as { reason?: unknown }).reason === "edit"
          ? { type: "interrupt", reason: "edit" }
          : { type: "interrupt" };
      }
      if (parsed.type === "user" && typeof parsed.text === "string") {
        const user: UserControl = { type: "user", text: parsed.text, cid: frameCid(parsed) };
        if ((parsed as { now?: unknown }).now === true) user.now = true;
        return user;
      }
      if (parsed.type === "permission_decision" && typeof parsed.id === "string" && typeof parsed.allow === "boolean") {
        return { type: "permission_decision", id: parsed.id, allow: parsed.allow };
      }
      if (parsed.type === "question_answer" && typeof parsed.id === "string") {
        const answers = parseQuestionAnswers((parsed as { answers?: unknown }).answers);
        if (answers) return { type: "question_answer", id: parsed.id, answers };
      }
      if (parsed.type === "btw" && typeof parsed.id === "string" && parsed.id !== "" && parsed.id.length <= 64) {
        const question = typeof (parsed as { question?: unknown }).question === "string"
          ? (parsed as { question: string }).question.trim()
          : "";
        return question ? { type: "btw", id: parsed.id, question: question.slice(0, BTW_QUESTION_MAX) } : null;
      }
      if (
        parsed.type === "edit_user" &&
        typeof (parsed as { original?: unknown }).original === "string" &&
        typeof parsed.text === "string" &&
        parsed.text.trim() !== ""
      ) {
        const edit: EditUserControl = { type: "edit_user", original: (parsed as { original: string }).original, text: parsed.text, cid: frameCid(parsed) };
        if ((parsed as { first?: unknown }).first === true) edit.first = true;
        return edit;
      }
      return null;
    } catch {
      // not JSON — fall through and treat as a bare user message
    }
  }
  return { type: "user", text: raw };
}

/**
 * The "está digitando" signal — `{ "type": "typing", "active": boolean }`. EPHEMERAL: it is relayed
 * to the card's other sockets and nothing else (never the driver, never the history), so it lives
 * outside `parseSdkClientFrame`, whose fallthrough turns unknown text into a user turn.
 *
 * `true`/`false` = a typing frame (a malformed `active` reads as "parou": the worst case is an
 * indicator that vanishes early, never a phantom turn); `null` = not a typing frame. PURE.
 */
export function parseTypingFrame(raw: string): boolean | null {
  return parseActiveFlagFrame(raw, "typing");
}

export function parseVoiceCallFrame(raw: string): boolean | null {
  return parseActiveFlagFrame(raw, "voice_call");
}

const QUEUED_NOTE_MAX_TEXT = 4_000;

export function parseQueuedNoteFrame(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; text?: unknown };
    if (parsed.type !== "queued_note") return null;
    return typeof parsed.text === "string" ? parsed.text.slice(0, QUEUED_NOTE_MAX_TEXT) : "";
  } catch {
    return null;
  }
}

function parseActiveFlagFrame(raw: string, frameType: "typing" | "voice_call"): boolean | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; active?: unknown };
    if (parsed.type !== frameType) return null;
    return parsed.active === true;
  } catch {
    return null;
  }
}

/**
 * The DRAFT of a question card — `{ "type": "question_draft", "id": string, "picked":
 * string[][], "other": string[] }`: what the person has already ticked and written on the card, before sending.
 * Ephemeral like typing: the back relays it to the card's OTHER tabs (`peer_question_draft`) so that
 * two people on the same card do not each answer the same question their own way without knowing.
 *
 * Sizes are cut here (it is a person's text relayed to other screens, not conversation). A
 * frame of the right type but malformed is still a draft — it goes out with an empty id and the manager ignores it,
 * it never becomes a message for the AI. `null` = not a draft. PURE.
 */
export interface QuestionDraft {
  id: string;
  picked: string[][];
  other: string[];
  at?: number;
  sentAt?: number;
}

/** AskUserQuestion sends up to 4 questions per card; slack for whatever comes later. */
const DRAFT_MAX_QUESTIONS = 8;
const DRAFT_MAX_PICKS = 32;
const DRAFT_MAX_LABEL = 500;
export const QUESTION_DRAFT_MAX_TEXT = 4_000;

export const CLOCK_SKEW_TOLERANCE_MS = 5_000;

export function measureClockOffset(sentAt: number, receivedAt: number): number {
  const offset = receivedAt - sentAt;
  return Math.abs(offset) < CLOCK_SKEW_TOLERANCE_MS ? 0 : offset;
}

export function parseQuestionDraftFrame(raw: string): QuestionDraft | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  type DraftFrame = { type?: unknown; id?: unknown; picked?: unknown; other?: unknown; at?: unknown; sentAt?: unknown };
  const parsed = ((): DraftFrame | null => {
    try {
      return JSON.parse(trimmed) as DraftFrame;
    } catch {
      return null;
    }
  })();
  if (parsed?.type !== "question_draft") return null;
  const id = typeof parsed.id === "string" && parsed.id.length <= 200 ? parsed.id : "";
  const strings = (value: unknown, max: number, len: number): string[] =>
    Array.isArray(value) ? value.slice(0, max).map((v) => (typeof v === "string" ? v.slice(0, len) : "")) : [];
  const picked = Array.isArray(parsed.picked)
    ? parsed.picked.slice(0, DRAFT_MAX_QUESTIONS).map((sel) => strings(sel, DRAFT_MAX_PICKS, DRAFT_MAX_LABEL).filter((l) => l !== ""))
    : [];
  const other = strings(parsed.other, DRAFT_MAX_QUESTIONS, QUESTION_DRAFT_MAX_TEXT);
  const at = asInstant(parsed.at);
  const sentAt = asInstant(parsed.sentAt);
  return {
    id,
    picked,
    other,
    ...(at !== undefined ? { at } : {}),
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

/** Nothing ticked, nothing written: the draft goes away (the person undid everything). PURE. */
export function isEmptyQuestionDraft(draft: Pick<QuestionDraft, "picked" | "other">): boolean {
  return draft.picked.every((sel) => sel.length === 0) && draft.other.every((text) => text.trim() === "");
}

/**
 * The request for a subagent's FEED — `{ "type": "workflow_feed", "runId": string, "agentId": string }`.
 * On demand: the tab asks when the person opens an agent in the workflow panel, and only it receives the
 * answer (`WorkflowFeedEvent`). Like typing, it lives outside `parseSdkClientFrame`: it is not a turn,
 * it goes neither to the driver nor to the history.
 *
 * A malformed request is still a request (the front got it wrong): the ids come empty and whoever builds the command
 * refuses them — the answer is an error, never a message for the AI. `null` = not a feed request. PURE.
 */
export interface WorkflowFeedRequest { runId: string; agentId: string }

export function parseWorkflowFeedFrame(raw: string): WorkflowFeedRequest | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; runId?: unknown; agentId?: unknown };
    if (parsed.type !== "workflow_feed") return null;
    return {
      runId: typeof parsed.runId === "string" ? parsed.runId : "",
      agentId: typeof parsed.agentId === "string" ? parsed.agentId : "",
    };
  } catch {
    return null;
  }
}

const DETAIL_KINDS = ["tool", "agent", "changes", "file"] as const;

/**
 * The DETAIL request — what the screen opens when someone clicks (see ./detail.ts):
 * `{ "type": "detail", "req": "tool"|"agent"|"changes"|"file", "id"?: string, "path"?: string, "nonce"?: string }`.
 * On demand and only for the tab that asked, like the workflow feed: it is not a turn, it goes neither to the driver nor
 * to the history. `null` = not a detail request. PURE.
 */
export interface DetailRequest { req: (typeof DETAIL_KINDS)[number]; id: string; path: string; nonce: string }

export function parseDetailFrame(raw: string): DetailRequest | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; req?: unknown; id?: unknown; path?: unknown; nonce?: unknown };
    if (parsed.type !== "detail" || typeof parsed.req !== "string" || !(DETAIL_KINDS as readonly string[]).includes(parsed.req)) return null;
    return {
      req: parsed.req as DetailRequest["req"],
      id: typeof parsed.id === "string" ? parsed.id.slice(0, 200) : "",
      path: typeof parsed.path === "string" ? parsed.path.slice(0, 600) : "",
      nonce: typeof parsed.nonce === "string" ? parsed.nonce.slice(0, 64) : "",
    };
  } catch {
    return null;
  }
}

/**
 * The answer to a `workflow_feed`, only for the socket that asked. `error` says why it came empty:
 * `invalid-id` (ids outside the harness's format), `no-session` (the session has no id yet — there is
 * nowhere to read) or `probe-failed` (the runner did not answer).
 */
export interface WorkflowFeedEvent {
  type: "workflow_feed";
  runId: string;
  agentId: string;
  items: WorkflowFeedItem[];
  error?: "invalid-id" | "no-session" | "probe-failed";
}

/* ------------------------------------------------------ permission gate */

/**
 * The SENSITIVE set — actions this increment REFUSES to auto-run because a mistake is destructive or
 * exfiltrating. Matched against a Bash command string (the only tool whose payload is a shell line).
 *
 * Increment 2: each of these ESCALATES to a "Permitir / Negar" card in the chat — the driver's
 * PreToolUse hook emits a `permission_request` and AWAITS the human's `permission_decision` (see
 * `createPermissionBroker`); the timeout denies. The bulk of tools auto-allow (bypass sandbox) —
 * the maintainer chose to allow everything and ask only for the sensitive set.
 */
export const SENSITIVE_BASH_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-z]*[rf]/i, // rm -r / rm -f / rm -rf (recursive or forced delete)
  /\bgit\s+push\b.*(--force|-f\b)/i, // force-push (history rewrite)
  /\bgit\s+push\b.*\+/i, // git push origin +branch (forced refspec)
  /\bgit\s+reset\s+--hard\b/i, // discards work
  /\b(kubectl|helm|docker|systemctl|serverless|sls|vercel|netlify|fly|flyctl|heroku)\b.*\b(deploy|apply|rollout|up|delete|destroy|down|prune)\b/i,
  /\bnpm\s+publish\b/i,
  /\bcurl\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/i, // curl | sh (remote code exec)
  /(^|[^\w])(cat|less|head|tail|grep|printenv|env)\b[^\n]*(\.env|id_rsa|id_ed25519|credentials|secret|\.oauth-token|\.vibehub-token)/i,
] as const;

/** Tools whose raw name is sensitive regardless of input (destructive/deploy-shaped, no shell line). */
export const SENSITIVE_TOOLS: readonly string[] = ["KillShell"] as const;

/**
 * Is this tool call in the SENSITIVE set? Reads `input.command` for Bash-like tools. PURE.
 */
export function classifySensitivity(toolName: string, input: unknown): boolean {
  if (SENSITIVE_TOOLS.includes(toolName)) return true;
  const command =
    input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string"
      ? (input as { command: string }).command
      : "";
  if (command === "") return false;
  return SENSITIVE_BASH_PATTERNS.some((re) => re.test(command));
}

export interface PermissionDecision {
  behavior: "allow" | "deny";
  sensitive: boolean;
  reason?: string;
}

/**
 * The gate the driver's PreToolUse hook applies under `bypassPermissions`. Increment 1 policy:
 * auto-allow the bulk, DENY the sensitive set (rm -rf / push --force / deploy / secret reads). PURE.
 *
 * Returns `sensitive` alongside the behaviour so the driver can emit a `permission` event even for
 * the allowed calls if it ever wants to — and so increment 2 can turn the `deny` into an escalation
 * without re-deriving the classification.
 */
export function sdkPermissionDecision(toolName: string, input: unknown): PermissionDecision {
  const sensitive = classifySensitivity(toolName, input);
  if (sensitive) {
    return {
      behavior: "deny",
      sensitive: true,
      reason: `vibehub SDK driver blocked a sensitive action (${toolName}). Increment 1 denies rm -rf / force-push / deploy / secret-reads pending the chat permission button.`,
    };
  }
  return { behavior: "allow", sensitive: false };
}

/* -------------------------------------------------------- gate modes */

/**
 * How the driver's PreToolUse gate behaves — the `sdkPermissionMode` install setting, carried to the
 * driver as `--permission-gate`:
 *
 * - `"same-as-terminal"` — the native chat mirrors the permission behaviour the Terminal tab of the
 *   same card already has (the runner's own Claude settings decide; no extra vibehub gate on top).
 *   The hook only emits observability `permission` events. One card, two views, one permission
 *   story — the install owner's product decision (2026-08-31).
 * - `"ask-sensitive"` — the SENSITIVE set escalates to Permitir/Negar buttons in the chat and the
 *   agent waits for the click. Kept for less-trusted chats (shared members).
 */
export type SdkPermissionGateMode = "same-as-terminal" | "ask-sensitive";

/** Parse the `--permission-gate` argv value. Anything unrecognised falls back to the STRICTER mode. PURE. */
export function parseGateMode(raw: unknown): SdkPermissionGateMode {
  return raw === "same-as-terminal" ? "same-as-terminal" : "ask-sensitive";
}

/**
 * What the PreToolUse hook should DO with one tool call under a gate mode. PURE — the driver embeds
 * a mirror copy (see the file header); keep `sdk-driver.mjs` in step.
 */
export function sdkGateAction(
  mode: SdkPermissionGateMode,
  toolName: string,
  input: unknown,
): { action: "allow" | "escalate"; sensitive: boolean } {
  const sensitive = classifySensitivity(toolName, input);
  if (mode === "same-as-terminal") return { action: "allow", sensitive };
  return { action: sensitive ? "escalate" : "allow", sensitive };
}

/* ------------------------------------------------- permission escalation */

/**
 * How long a `permission_request` waits for the human before it is DENIED. Five minutes: long
 * enough to grab the phone and answer, short enough that a forgotten card does not hold the
 * agent's loop hostage forever (the PreToolUse hook AWAITS this).
 */
export const PERMISSION_TIMEOUT_MS = 5 * 60_000;

export interface PermissionWaitResult {
  allow: boolean;
  /** True when nobody answered in time (the deny was the clock's, not the human's). */
  timedOut: boolean;
}

export interface PermissionBroker {
  /** Await the human's decision for `id`. Resolves with a deny when the timeout fires first. */
  wait(id: string): Promise<PermissionWaitResult>;
  /** Deliver a decision. Returns false when nothing was waiting under that id (late click, typo). */
  resolve(id: string, allow: boolean): boolean;
  /** How many requests are still waiting (observability + tests). */
  pendingCount(): number;
}

/**
 * The pending-permission ledger the driver keeps between "emitted a permission_request" and "the
 * stdin brought a permission_decision". PURE apart from the injected clock (`setTimeout`), which is
 * what makes the timeout testable. The driver embeds a MIRROR copy (see the file header) — keep
 * them in step.
 */
export function createPermissionBroker(timeoutMs: number = PERMISSION_TIMEOUT_MS): PermissionBroker {
  const pending = new Map<string, (result: PermissionWaitResult) => void>();
  return {
    wait(id: string): Promise<PermissionWaitResult> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ allow: false, timedOut: true });
        }, timeoutMs);
        pending.set(id, (result) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(result);
        });
      });
    },
    resolve(id: string, allow: boolean): boolean {
      const deliver = pending.get(id);
      if (!deliver) return false;
      deliver({ allow, timedOut: false });
      return true;
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}

/* --------------------------------------------------------- user questions */

/**
 * How long a `user_question` waits for the human before the model is told "no answer". Generous
 * (30 minutes): a question is a fork in the work, worth waiting for — but a forgotten card must
 * not hold the agent's loop hostage forever (the canUseTool callback AWAITS this).
 */
export const QUESTION_TIMEOUT_MS = 30 * 60_000;

/**
 * What the MODEL reads when the person answered by message instead of clicking an option.
 *
 * It needs to say three things, otherwise the agent reopens the same question right after and the annoyance comes back:
 * that there was no choice, that there is a new message, and that it rules. PURE.
 */
export const QUESTION_SUPERSEDED_MESSAGE =
  "The user did not pick any of the options: they answered by sending a message in the chat instead. " +
  "That message is in this conversation — read it and follow it. It SUPERSEDES this question, " +
  "so do not ask it again unless their message leaves you genuinely unable to proceed.";

/** Parse the `answers` payload of a `question_answer` frame. Null when it is not answer-shaped. PURE. */
export function parseQuestionAnswers(raw: unknown): UserQuestionAnswer[] | null {
  if (!Array.isArray(raw)) return null;
  const answers: UserQuestionAnswer[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const selected = (entry as { selected?: unknown }).selected;
    if (!Array.isArray(selected) || selected.some((s) => typeof s !== "string")) return null;
    answers.push({ selected: selected as string[] });
  }
  return answers;
}

/* ------------------------------------------------------- command catalogue */

/** A slash command name as the CLI reports it: `code-review`, `plugin:command`. */
const COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
/** Descriptions are skill frontmatter — some run to hundreds of words. The menu shows a line. */
export const COMMAND_DESCRIPTION_MAX = 300;
/** A session with more commands than this is a bug, not a menu: the catalogue is capped. */
export const COMMAND_CATALOGUE_MAX = 400;

/** Trim, collapse newlines, cap. Empty becomes undefined (the menu simply shows no description). */
function commandText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * Turn what the CLI reports into the catalogue the chat may render: unknown-shaped entries and
 * names that are not command names are DROPPED (this list ends up in a browser and is clicked to
 * build a message), descriptions are flattened to one line, and the whole thing is capped.
 *
 * `skills` and `plugins` are the CLI's own init lists; they only decide the `source` LABEL the
 * menu groups by. `hidden` is `terminal_slash_commands` — commands whose UX is bound to a real
 * terminal (`/doctor`, `/color`); offering them in a web chat is offering something that cannot
 * work. PURE.
 */
export function normalizeSlashCommands(
  raw: unknown,
  opts: { skills?: unknown; plugins?: unknown; hidden?: unknown } = {},
): SlashCommandInfo[] {
  if (!Array.isArray(raw)) return [];
  const names = (value: unknown): Set<string> =>
    new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  const skills = names(opts.skills);
  const hidden = names(opts.hidden);
  const plugins = names(
    Array.isArray(opts.plugins)
      ? opts.plugins.map((p) => (p && typeof p === "object" ? (p as { name?: unknown }).name : p))
      : opts.plugins,
  );
  const out: SlashCommandInfo[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name !== "string" || !COMMAND_NAME_RE.test(name)) continue;
    if (hidden.has(name) || seen.has(name)) continue;
    seen.add(name);
    const rawAliases = (entry as { aliases?: unknown }).aliases;
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.filter((a): a is string => typeof a === "string" && COMMAND_NAME_RE.test(a))
      : [];
    const source: SlashCommandInfo["source"] = skills.has(name)
      ? "skill"
      : plugins.has(name.split(":")[0] ?? "")
        ? "plugin"
        : "command";
    out.push({
      name,
      source,
      ...(commandText((entry as { description?: unknown }).description, COMMAND_DESCRIPTION_MAX)
        ? { description: commandText((entry as { description?: unknown }).description, COMMAND_DESCRIPTION_MAX) }
        : {}),
      ...(commandText((entry as { argumentHint?: unknown }).argumentHint, 80)
        ? { argumentHint: commandText((entry as { argumentHint?: unknown }).argumentHint, 80) }
        : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
    });
    if (out.length >= COMMAND_CATALOGUE_MAX) break;
  }
  return out;
}

/**
 * Normalize the AskUserQuestion tool input into the wire's `questions` — refusing anything that is
 * not question-shaped (the driver falls back to letting the SDK handle a malformed call). PURE.
 */
export function normalizeUserQuestions(input: unknown): UserQuestionItem[] | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as { questions?: unknown }).questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: UserQuestionItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const q = entry as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown };
    if (typeof q.question !== "string" || q.question.trim() === "") return null;
    const options: UserQuestionOption[] = [];
    if (Array.isArray(q.options)) {
      for (const opt of q.options) {
        if (!opt || typeof opt !== "object") continue;
        const o = opt as { label?: unknown; description?: unknown };
        if (typeof o.label !== "string" || o.label.trim() === "") continue;
        options.push({ label: o.label, ...(typeof o.description === "string" ? { description: o.description } : {}) });
      }
    }
    questions.push({
      question: q.question,
      ...(typeof q.header === "string" && q.header.trim() !== "" ? { header: q.header } : {}),
      options,
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

/**
 * Build the `answers` map the SDK's canUseTool response wants: question text → chosen label(s)
 * (one string for a single choice, an array for multiSelect; free text is just one more string).
 * Answers pair with questions BY INDEX; a question left without an answer is omitted. PURE — the
 * driver embeds a mirror copy (see the file header); keep `sdk-driver.mjs` in step.
 */
export function buildAskUserAnswers(
  questions: readonly UserQuestionItem[],
  answers: readonly UserQuestionAnswer[],
): Record<string, string | string[]> {
  const map: Record<string, string | string[]> = {};
  questions.forEach((q, i) => {
    const selected = answers[i]?.selected.filter((s) => s.trim() !== "") ?? [];
    if (selected.length === 0) return;
    map[q.question] = q.multiSelect ? selected : (selected.length === 1 ? selected[0]! : selected.join(", "));
  });
  return map;
}

export interface QuestionWaitResult {
  /** Null when nobody answered in time. */
  answers: UserQuestionAnswer[] | null;
  timedOut: boolean;
  /**
   * The person did NOT click anything: they wrote in the chat, and what they wrote is worth more than the card.
   *
   * The bug this closes (production, 2026-09-17): the agent proposed a plan with options, the person
   * did not like the plan and sent a message redirecting — and NOTHING happened. The turn
   * was stopped inside `canUseTool` waiting for a click, the message sat in the CLI's queue with
   * nobody to read it, and the screen stayed stuck until the 30-MINUTE timeout. Speaking is answering.
   */
  superseded?: boolean;
}

export interface QuestionBroker {
  /** Await the human's answers for `id`. Resolves with `timedOut` when the clock fires first. */
  wait(id: string): Promise<QuestionWaitResult>;
  /** Deliver answers. Returns false when nothing was waiting under that id (late click, typo). */
  resolve(id: string, answers: UserQuestionAnswer[]): boolean;
  /** Resolve everything still pending as unanswered (an interrupt kills the turn they belong to). */
  abandonAll(): void;
  /**
   * Releases what is waiting for a click because the PERSON SPOKE: their message replaces the card. Returns
   * how many cards were released (0 = there were none, the common path of every message).
   */
  supersedeAll(): number;
  /** How many questions are still waiting (observability + tests). */
  pendingCount(): number;
}

/**
 * The pending-question ledger the driver keeps between "emitted a user_question" and "the stdin
 * brought a question_answer" — the same shape as `createPermissionBroker`, with answers instead of
 * a boolean. The driver embeds a MIRROR copy (see the file header) — keep them in step.
 */
export function createQuestionBroker(timeoutMs: number = QUESTION_TIMEOUT_MS): QuestionBroker {
  const pending = new Map<string, (result: QuestionWaitResult) => void>();
  return {
    wait(id: string): Promise<QuestionWaitResult> {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ answers: null, timedOut: true });
        }, timeoutMs);
        pending.set(id, (result) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(result);
        });
      });
    },
    resolve(id: string, answers: UserQuestionAnswer[]): boolean {
      const deliver = pending.get(id);
      if (!deliver) return false;
      deliver({ answers, timedOut: false });
      return true;
    },
    abandonAll(): void {
      for (const deliver of [...pending.values()]) deliver({ answers: null, timedOut: false });
      pending.clear();
    },
    supersedeAll(): number {
      const waiting = pending.size;
      for (const deliver of [...pending.values()]) deliver({ answers: null, timedOut: false, superseded: true });
      pending.clear();
      return waiting;
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}
