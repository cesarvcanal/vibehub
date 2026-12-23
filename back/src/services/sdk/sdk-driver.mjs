// vibehub SDK DRIVER — runs INSIDE the runner (a Node process in the card's worktree, the way the
// tmux TUI runs there today). It drives ONE card's Claude session through the Agent SDK's `query()`
// instead of send-keys, speaking a tiny structured protocol:
//
//   stdout: newline-delimited JSON events   (assistant text / tool_use / session / permission / result)
//   stdin : newline-delimited JSON control  ({"type":"user","text":"..."} to send a message)
//
// Generalised from the proven spike (`spikes/sdk-poc/run-poc2.mjs`, see FINDINGS.md). The protocol
// and the permission gate MIRROR `back/src/services/sdk/protocol.ts` — keep them in step.
//
// Auth: CLAUDE_CODE_OAUTH_TOKEN is exported by the spawn command (read from the card profile's
// .oauth-token, exactly like the TUI's sessionCommand), so `query()` boots already logged in. The
// driver re-reads the profile before every stream and before every send (see `applyAuth`): a
// sign-in made while it runs takes over on the next message, with no "Reiniciar".
//
// Permission model: `--permission-gate` picks the mode (mirror of `sdkGateAction` in protocol.ts).
//   - "same-as-terminal": the native chat mirrors the Terminal tab — the runner's own Claude
//     settings decide, no vibehub gate on top; the hook only emits observability events.
//   - "ask-sensitive" (the fallback when the flag is absent/unknown): permissionMode
//     "bypassPermissions" auto-allows the bulk; the PreToolUse hook ESCALATES the SENSITIVE set
//     (rm -rf / force-push / deploy / secret reads) to the chat — it emits a `permission_request`
//     and AWAITS the human's `permission_decision` on stdin, denying after PERMISSION_TIMEOUT_MS.
// The runner's settings.json allowlist is NOT relied upon for the gate (the PoC found bare-name
// allow entries SHADOW the callback) — the driver's own hook fires regardless.
//
// Tools: the SDK is told to load the SAME configuration the TUI session sees — settingSources
// user+project+local (the profile's managed MCPs: vibehub, navegador, the registered ones; the
// worktree's .mcp.json; the runner settings' status hooks) and the claude_code system prompt preset
// (the brain CLAUDE.md at the profile root + the repo's own CLAUDE.md). The `navegador` MCP's
// stored config references ${PW_CDP_ENDPOINT}, which the spawn command exports per card — so the
// native chat drives the card's OWN Chromium, the one the user watches on the noVNC canvas.
//
// AUTH IS THE OAUTH TOKEN, PERIOD (project rule): the spawn command exports
// CLAUDE_CODE_OAUTH_TOKEN from the card profile and UNSETS ANTHROPIC_API_KEY; the delete below is
// the second lock on the same door, in case the driver is ever spawned by another path. An API key
// in the environment would silently bill the API instead of the Max subscription.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

delete process.env.ANTHROPIC_API_KEY;

// The SDK warns on stderr, on every boot, that `bypassPermissions` makes `canUseTool` not be consulted
// for PERMISSION — that is the deliberate configuration here (the gate is the PreToolUse hook; canUseTool only
// receives AskUserQuestion, which the SDK routes in every mode). The warning landed in the stderr tail the
// manager attaches to the driver's death report and passed itself off as the cause of death.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, options, ...rest) => {
  if (options?.code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return;
  emitWarning(warning, options, ...rest);
};

/* --------------------------------------------------------------- argv */

function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}
const CWD = argOf("--cwd") || process.cwd();
const INITIAL_RESUME = argOf("--resume"); // a stored session_id to continue on the first message
const MODEL = argOf("--model");
// The card's reasoning level (whitelisted by the back before it reaches this argv). Kept, not just
// forwarded: the end of an `ultrathink` turn gives the session back THIS level (see clearUltra).
// And it CHANGES: a switch in the pill arrives as `set_effort` and goes into the live session.
let currentEffort = argOf("--effort");
// Mirror of `parseGateMode` in protocol.ts: anything unrecognised falls back to the STRICTER mode.
const GATE_MODE = argOf("--permission-gate") === "same-as-terminal" ? "same-as-terminal" : "ask-sensitive";
const ALLOW_BUILTIN_CODE_REVIEW = process.argv.includes("--allow-builtin-code-review");
const DISALLOWED_TOOLS = (argOf("--disallowed-tools") ?? "").split(",").filter(Boolean);
/* ------------------------------------------------------------- output */

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

/** Diagnostics for the driver's own log — stdout is the protocol and must carry nothing else. */
function trace(line) {
  try { process.stderr.write(`[sdk-driver] ${line}\n`); } catch { /* a closed stderr is not a reason to die */ }
}

/* ------------------------------------------------- errors a human can act on */

/**
 * Markers the CLI uses for its OWN engine diagnostics. They name an internal state
 * (`[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use`), not something
 * a person can do anything about, and the CLI filters them out of everything it shows a human.
 *
 * The driver has to filter them too because the Agent SDK does NOT: when a stream ends after a
 * turn that reported an error, the SDK replaces the exit error with
 * `Error("Claude Code returned an error result: " + errors.join("; "))` — diagnostics included. An
 * INTERRUPTED turn is exactly that case (the CLI reports it as `error_during_execution` carrying
 * only the diagnostic), so editing a message mid-turn ended with a red banner reading engine
 * jargon under the note that had already explained the stop (production, 2026-10-01).
 *
 * ONLY `[ede_diagnostic]`. The CLI hides `[session_crash]` from its own UI as well, but a crash is
 * something that HAPPENED to this person's session: jargon they can act on (reopen the card) beats
 * a turn that stops with no answer and no explanation at all.
 */
const INTERNAL_DIAGNOSTICS = ["[ede_diagnostic]"];

/**
 * The part of an error message worth showing — "" when every piece of it was an internal
 * diagnostic, which means there is nothing to tell. PURE, TOTAL.
 */
function humanErrorText(message) {
  const text = String(message ?? "").trim();
  if (text === "") return "";
  const MARKER = "Claude Code returned an error result:";
  const at = text.indexOf(MARKER);
  const head = at === -1 ? "" : text.slice(0, at + MARKER.length);
  const body = at === -1 ? text : text.slice(at + MARKER.length);
  // Split on the SDK's OWN separator ("; ", how it joins the CLI's `errors[]`) and not on a bare
  // ";": a diagnostic that happened to contain one would otherwise be cut in half and have its
  // tail shown as if it were an error. A plain message with a semicolon in it is rejoined exactly
  // as it came, either way.
  const kept = body
    .split("; ")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !INTERNAL_DIAGNOSTICS.some((marker) => part.startsWith(marker)));
  if (kept.length === 0) return "";
  return head === "" ? kept.join("; ") : `${head} ${kept.join("; ")}`;
}

/**
 * THE SAFETY CLASSIFIER'S KNOWN FALSE POSITIVE (card #3684: Opus blocking every chat
 * message). The raw text is already clear ("this sometimes happens with safe, normal
 * conversations") but only in English, and whoever follows the chat may not read English — so this function
 * APPENDS the same explanation in Portuguese, without erasing the original (the Request ID in it is what counts for
 * opening a ticket with Anthropic). Documented in dozens of public claude-code issues (#93584,
 * #89503, #95275, among others): it is the SERVER flagging a benign conversation, not its content —
 * sometimes it fires even on a lone "Hi". PURE, TOTAL.
 */
function humanizeSafeguardError(text) {
  if (!/\[reasoning_extraction\]/.test(text) && !/safeguards flagged this message/i.test(text)) return text;
  return (
    text +
    "\n\n(Isso é um falso positivo conhecido do classificador de segurança da Anthropic — mais " +
    "comum no Opus, sem relação com o conteúdo desta conversa. Tente reenviar a mensagem ou " +
    "trocar de modelo.)"
  );
}

/**
 * THE CARD'S FOLDER IS GONE. The SDK starts the CLI with `spawn(cwd)`, and a non-existent cwd gives ENOENT — which the
 * SDK reports as "native binary ... exists but failed to launch" and blames on libc (musl vs
 * glibc). Whoever reads that goes after the binary, and the binary is fine: what really happens is that the
 * card's worktree was deleted (branch merged and cleaned up) with the card still open, and someone
 * sends or edits a message in it (production, 2026-10-19). With the cwd missing, THIS is the error.
 * PURE except for `existsSync` and the trace.
 */
function missingCwdError(text) {
  if (existsSync(CWD)) return text;
  // The SDK's text stays only in the log: on screen it would send the person after the wrong binary.
  trace(`cwd missing, SDK said: ${text}`);
  return (
    `A pasta de trabalho deste card não existe mais (${CWD}) — a worktree foi removida, ` +
    "provavelmente depois do merge e da limpeza da branch. Conclua este card ou abra um novo; " +
    "a conversa não tem onde rodar."
  );
}

/**
 * Did the CLI END this turn because it was INTERRUPTED? `aborted_streaming`/`aborted_tools` is the
 * CLI's own word for it, and it comes with `is_error: true` and an `error_during_execution`
 * subtype — a stop someone ASKED for, wearing the clothes of a failure. The CLI does not show it
 * to a human either (it only surfaces an `error_during_execution` when the reason is not an
 * abort), and in vibehub the stop is already narrated by its own note. PURE, TOTAL.
 */
function wasAborted(terminalReason) {
  return terminalReason === "aborted_streaming" || terminalReason === "aborted_tools";
}

/* --------------------------------------------- permission gate (mirror) */
// Keep in step with SENSITIVE_BASH_PATTERNS / SENSITIVE_TOOLS in protocol.ts.

const SENSITIVE_BASH_PATTERNS = [
  /\brm\s+-[a-z]*[rf]/i,
  /\bgit\s+push\b.*(--force|-f\b)/i,
  /\bgit\s+push\b.*\+/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\b(kubectl|helm|docker|systemctl|serverless|sls|vercel|netlify|fly|flyctl|heroku)\b.*\b(deploy|apply|rollout|up|delete|destroy|down|prune)\b/i,
  /\bnpm\s+publish\b/i,
  /\bcurl\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/i,
  /(^|[^\w])(cat|less|head|tail|grep|printenv|env)\b[^\n]*(\.env|id_rsa|id_ed25519|credentials|secret|\.oauth-token|\.vibehub-token)/i,
];
const SENSITIVE_TOOLS = ["KillShell"];

function classifySensitivity(toolName, input) {
  if (SENSITIVE_TOOLS.includes(toolName)) return true;
  const command = input && typeof input === "object" && typeof input.command === "string" ? input.command : "";
  if (command === "") return false;
  return SENSITIVE_BASH_PATTERNS.some((re) => re.test(command));
}

/* --------------------------------------- permission broker (mirror of createPermissionBroker) */
// Keep in step with `createPermissionBroker` / PERMISSION_TIMEOUT_MS in protocol.ts.

const PERMISSION_TIMEOUT_MS = 5 * 60_000;
const pendingPermissions = new Map();

function waitPermission(id, timeoutMs = PERMISSION_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPermissions.delete(id);
      resolve({ allow: false, timedOut: true });
    }, timeoutMs);
    pendingPermissions.set(id, (result) => {
      clearTimeout(timer);
      pendingPermissions.delete(id);
      resolve(result);
    });
  });
}

function resolvePermission(id, allow) {
  const deliver = pendingPermissions.get(id);
  if (!deliver) return false;
  deliver({ allow, timedOut: false });
  return true;
}

/** Denies everything still waiting for a click — the turn it belongs to is being killed. */
function denyPendingPermissions() {
  for (const id of [...pendingPermissions.keys()]) resolvePermission(id, false);
}

let permissionSeq = 0;

/* --------------------------------------- question broker (mirror of createQuestionBroker) */
// Keep in step with `createQuestionBroker` / QUESTION_TIMEOUT_MS / `buildAskUserAnswers` in
// protocol.ts. AskUserQuestion is SPECIAL: the SDK routes it through `canUseTool` in EVERY
// permission mode (bypassPermissions included) — it is a question to the human, not a permission.
// The driver turns it into a `user_question` frame the chat renders as clickable options, waits
// for the `question_answer` control on stdin, and answers the model through `updatedInput`.

const QUESTION_TIMEOUT_MS = 30 * 60_000;
const pendingQuestions = new Map();

function waitQuestion(id, timeoutMs = QUESTION_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingQuestions.delete(id);
      resolve({ answers: null, timedOut: true });
    }, timeoutMs);
    pendingQuestions.set(id, (result) => {
      clearTimeout(timer);
      pendingQuestions.delete(id);
      resolve(result);
    });
  });
}

function resolveQuestion(id, answers, forModel) {
  const deliver = pendingQuestions.get(id);
  if (!deliver) return false;
  deliver({ answers, forModel, timedOut: false });
  return true;
}

// Mirror of `supersedeAll` / QUESTION_SUPERSEDED_MESSAGE in protocol.ts.
//
// The person did not click: they WROTE. While a question card is up, the turn is stopped
// inside `canUseTool` — the new message enters the CLI's queue and sits there, with nobody to read it,
// until the 30-minute timeout. It was the "mando a mensagem e não acontece nada, fica preso nessa tela".
// Speaking is answering: the message releases the card and takes effect in its place.
function supersedePendingQuestions() {
  const waiting = pendingQuestions.size;
  for (const deliver of [...pendingQuestions.values()]) {
    deliver({ answers: null, timedOut: false, superseded: true });
  }
  pendingQuestions.clear();
  return waiting;
}

const QUESTION_SUPERSEDED_MESSAGE =
  "The user did not pick any of the options: they answered by sending a message in the chat instead. " +
  "That message is in this conversation — read it and follow it. It SUPERSEDES this question, " +
  "so do not ask it again unless their message leaves you genuinely unable to proceed.";

// Mirror of `normalizeUserQuestions` in protocol.ts.
function normalizeUserQuestions(input) {
  if (!input || typeof input !== "object") return null;
  const raw = input.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    if (typeof entry.question !== "string" || entry.question.trim() === "") return null;
    const options = [];
    if (Array.isArray(entry.options)) {
      for (const opt of entry.options) {
        if (!opt || typeof opt !== "object" || typeof opt.label !== "string" || opt.label.trim() === "") continue;
        options.push({ label: opt.label, ...(typeof opt.description === "string" ? { description: opt.description } : {}) });
      }
    }
    questions.push({
      question: entry.question,
      ...(typeof entry.header === "string" && entry.header.trim() !== "" ? { header: entry.header } : {}),
      options,
      ...(entry.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

// Mirror of `buildAskUserAnswers` in protocol.ts.
function buildAskUserAnswers(questions, answers) {
  const map = {};
  questions.forEach((q, i) => {
    const selected = (answers[i] && Array.isArray(answers[i].selected) ? answers[i].selected : []).filter(
      (s) => typeof s === "string" && s.trim() !== "",
    );
    if (selected.length === 0) return;
    map[q.question] = q.multiSelect ? selected : (selected.length === 1 ? selected[0] : selected.join(", "));
  });
  return map;
}

let questionSeq = 0;

// canUseTool — the SDK invokes it for AskUserQuestion in every mode. Everything else that reaches
// it (rare under bypassPermissions) is allowed unchanged: the PreToolUse gate above is the gate.
async function canUseTool(toolName, input) {
  if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: input };
  const questions = normalizeUserQuestions(input);
  if (!questions) {
    // Not question-shaped: refuse rather than draw an empty card — the model rephrases.
    return { behavior: "deny", message: "vibehub SDK driver: malformed AskUserQuestion input." };
  }
  const id = `q_${++questionSeq}_${Date.now()}`;
  emit({ type: "user_question", id, questions });
  const { answers, forModel, timedOut, superseded } = await waitQuestion(id);
  if (!answers) {
    emit({ type: "question_result", id, timedOut: !!timedOut, superseded: !!superseded });
    return { behavior: "deny", message: timedOut
      ? "The user did not answer the question within 30 minutes. Continue with your best judgment and note the open question."
      : superseded
        ? QUESTION_SUPERSEDED_MESSAGE
        : "The question was cancelled (the turn was interrupted)." };
  }
  // The card draws `answers` (what the person ticked); the model reads `forModel` when the back merged
  // other people's answers to the same card (see `mergePeerAnswers` in protocol.ts).
  emit({ type: "question_result", id, answers });
  const toModel = Array.isArray(forModel) ? forModel : answers;
  return { behavior: "allow", updatedInput: { questions: input.questions, answers: buildAskUserAnswers(questions, toModel) } };
}

const CODE_REVIEWER_AGENT_TYPE = "code-reviewer";
const GENERIC_AGENT_TYPES = new Set(["general-purpose", "claude"]);
const REVIEW_DESCRIPTION = /code[\s-]?review|\breview|\brevis/i;
const REVIEW_PROMPT = /code[\s-]?review|\brevise (a|o) (branch|diff|pr)\b/i;
const FIX_DESCRIPTION = /\b(corrig|aplic|apply|fix|implement)/i;
const BUILTIN_REVIEW_SKILL = "code-review";
const CODE_REVIEWER_AGENT = {
  description: "Code Review: reviews a change (diff, branch or PR) against the project's own rules and reports findings with evidence. Use it for every code review, never general-purpose.",
  disallowedTools: ["Edit", "Write", "NotebookEdit", "Agent"],
  prompt: [
    "You are the Code Review profile of vibehub. You review the change the dispatcher names; you never edit files, commit, push or dispatch other agents.",
    "",
    "Rules: the project's instruction files are the standard of this review: the CLAUDE.md files in your context and every AGENTS.md (or file they import) the repository has. Open the ones not in your context before reviewing. Where they say how to review (method, severities, report format), follow them over this prompt.",
    "",
    "Method: read the diff and what calls or consumes the changed code; for each finding give file:line, the concrete scenario that fails, the rule or the evidence that proves it, and the severity in the project's terms. Separate fact from hypothesis and say what you did not verify.",
    "",
    "Report, in the language of the dispatcher's request. Its first line is `Perfil: code-reviewer (Code Review do vibehub)`. Then it OPENS with the section `## Aderência`: a table with one row per instruction (file and section) and per skill you considered, with columns item, status and evidence. Status is `seguido`, `não seguido` or `não se aplica`; the evidence is the command you ran with its result, or the file:line you read. A row whose evidence you cannot show is `não verificado`, never `seguido`. Every item the dispatcher asked for that you did not do is listed with the reason. The findings come after that section.",
  ].join("\n"),
};

function isReviewDispatch(toolInput) {
  const description = String(toolInput.description ?? "");
  if (FIX_DESCRIPTION.test(description)) return false;
  return REVIEW_DESCRIPTION.test(description) || REVIEW_PROMPT.test(String(toolInput.prompt ?? ""));
}

const TYPED_CODE_REVIEW = /^\/code-review(?:\s+([\s\S]*))?$/;

function routeCodeReviewCommand(text, allowBuiltinCodeReview) {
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

function reviewRoutingDenial(toolName, toolInput, availableAgentTypes, callerAgentType, allowBuiltinCodeReview) {
  if (allowBuiltinCodeReview) return null;
  const builtinReviewSkill = toolName === "Skill"
    && String(toolInput.skill ?? "").replace(/^\//, "") === BUILTIN_REVIEW_SKILL;
  const genericReviewDispatch = toolName === "Agent"
    && GENERIC_AGENT_TYPES.has(toolInput.subagent_type ?? "general-purpose")
    && isReviewDispatch(toolInput);
  if (!builtinReviewSkill && !genericReviewDispatch) return null;
  if (builtinReviewSkill && callerAgentType === CODE_REVIEWER_AGENT_TYPE) {
    return "Blocked by vibehub: the built-in code-review skill would fork into a general-purpose subagent. You are the Code Review profile: do the review yourself, in this context, with your own method.";
  }
  const reviewerAvailable = Array.isArray(availableAgentTypes) && availableAgentTypes.includes(CODE_REVIEWER_AGENT_TYPE);
  if (!reviewerAvailable) {
    return `Blocked by vibehub: this is a code review, and the Code Review profile (subagent_type "${CODE_REVIEWER_AGENT_TYPE}") is not available in this session. Tell the person the review could not run as Code Review, and why; never run it as general-purpose, and never present another agent's result as a Code Review.`;
  }
  const rerouteInstruction = builtinReviewSkill
    ? `The built-in code-review skill runs in a general-purpose subagent. Dispatch the Agent tool with subagent_type "${CODE_REVIEWER_AGENT_TYPE}" instead, with this skill's args as the request, verbatim.`
    : `Dispatch it again with subagent_type "${CODE_REVIEWER_AGENT_TYPE}", the same description and the same prompt.`;
  return `Blocked by vibehub: code reviews run in the Code Review profile, never in general-purpose. ${rerouteInstruction} If the project's CLAUDE.md maps a skill to code review and you have not invoked it this turn, invoke it first. Tell the person which profile ran the review.`;
}

// PreToolUse hook — mirror of `sdkGateAction` in protocol.ts. "same-as-terminal": everything is
// allowed (the Terminal tab's behaviour), only observability events are emitted. "ask-sensitive":
// auto-allow the bulk; a SENSITIVE call becomes a `permission_request` in the chat and the agent's
// loop WAITS here for the human's `permission_decision` (or the timeout's deny).
async function preToolUse(input) {
  const name = input.tool_name;
  const toolInput = input.tool_input ?? {};
  const routingDenial = reviewRoutingDenial(name, toolInput, lastInit?.agents, input.agent_type, ALLOW_BUILTIN_CODE_REVIEW);
  if (routingDenial) {
    emit({ type: "permission", tool: name, decision: "deny", sensitive: false, reason: routingDenial });
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: routingDenial } };
  }
  const sensitive = classifySensitivity(name, toolInput);
  if (GATE_MODE === "same-as-terminal") {
    emit({ type: "permission", tool: name, decision: "allow", sensitive });
    return {};
  }
  if (sensitive) {
    const id = `perm_${++permissionSeq}_${Date.now()}`;
    emit({ type: "permission_request", id, tool: name, input: toolInput,
      reason: "vibehub SDK driver: sensitive action (rm -rf / force-push / deploy / secret-reads) — waiting for Permitir/Negar in the chat." });
    const { allow, timedOut } = await waitPermission(id);
    emit({ type: "permission", id, tool: name, decision: allow ? "allow" : "deny", sensitive: true, timedOut,
      reason: allow ? "allowed by the human in the chat"
        : timedOut ? "denied: nobody answered the permission request in time"
        : "denied by the human in the chat" });
    if (allow) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: timedOut
        ? "Blocked by vibehub SDK driver: the permission request timed out with no answer."
        : "Blocked by vibehub SDK driver: the human denied this action in the chat." } };
  }
  emit({ type: "permission", tool: name, decision: "allow", sensitive: false });
  return {};
}

/* --------------------------------------------------------------- SDK */

let query;
try {
  ({ query } = await import("@anthropic-ai/claude-agent-sdk"));
} catch (err) {
  emit({ type: "error", message: "could not load @anthropic-ai/claude-agent-sdk in the runner: " + (err && err.message ? err.message : String(err)) });
  process.exit(1);
}

let lastSessionId = INITIAL_RESUME; // resume target for the NEXT stream

/* ----------------------------------------------- streaming input (2026-09-01) */
// ONE long-lived query() fed by an async channel of user messages, instead of one query() per
// turn. The payoff is the TUI's own queue behaviour ("encavalar"): a message sent WHILE a turn is
// running is pushed into the live stream and the CLI FOLDS it into the running turn — the model
// absorbs it at its next step. Verified live on SDK 0.3.246 and again on 0.3.300: a message pushed mid-turn produced
// ONE result whose final answer already honoured it (see docs/sdk-driver.md).

function makeChannel() {
  const buf = [];
  let notify = null;
  let done = false;
  return {
    push(m) {
      buf.push(m);
      if (notify) { const n = notify; notify = null; n(); }
    },
    end() {
      done = true;
      if (notify) { const n = notify; notify = null; n(); }
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (buf.length) yield buf.shift();
        if (done) return;
        await new Promise((resolve) => { notify = resolve; });
      }
    },
  };
}

function userMessage(text) {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

function baseOptions() {
  const opts = {
    cwd: CWD,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    // The REASONING, live. `display: "summarized"` is not optional: on current models the default is
    // "omitted", and then the thinking blocks ARRIVE EMPTY — the driver would forward an empty string and the
    // screen would keep showing only the spinner. Adaptive lets the model decide when (and how much) to think.
    thinking: { type: "adaptive", display: "summarized" },
    // The SAME configuration the card's TUI session loads, so the native chat has the same tools:
    // "user" brings the profile's managed MCPs (vibehub — whose MCP instructions ARE the maestro
    // persona —, navegador over ${PW_CDP_ENDPOINT}, and every registered one) plus the runner
    // settings (status hooks, session persistence); "project"/"local" bring the worktree's own
    // .mcp.json and settings, honoured without a prompt by the runner's enableAllProjectMcpServers.
    // Explicit rather than the SDK default so a future default flip cannot silently strip the tools.
    settingSources: ["user", "project", "local"],
    // The TUI's system prompt (Claude Code's own), which is also what loads CLAUDE.md — the brain
    // at the profile root and the repo's. Without it the driver ran on the bare SDK prompt.
    // NOTHING added on top, in any language: an instruction about the reasoning here was the trigger of
    // Opus's `[reasoning_extraction]` block (card #3684). The reasoning is translated in the BROWSER,
    // only on display — see front/src/features/board/lib/reasoningTranslation.ts.
    systemPrompt: { type: "preset", preset: "claude_code" },
    // Each subagent's "what it is doing now" sentence (`task_progress.summary`, ~30s),
    // the same live line as the terminal's. Small cost: it reuses the subagent's own cache.
    agentProgressSummaries: true,
    hooks: { PreToolUse: [{ hooks: [preToolUse] }] },
    agents: { [CODE_REVIEWER_AGENT_TYPE]: CODE_REVIEWER_AGENT },
    // AskUserQuestion always lands here (every permission mode) — the chat's question card.
    canUseTool,
  };
  if (MODEL) opts.model = MODEL;
  if (currentEffort) opts.effort = currentEffort;
  // external: Options.disallowedTools denies those tools even in bypassPermissions; `mcp__<server>__*` covers every tool of that server (code.claude.com/docs/en/agent-sdk/permissions)
  if (DISALLOWED_TOOLS.length > 0) opts.disallowedTools = DISALLOWED_TOOLS;
  return opts;
}

/* ------------------------------------------- the command catalogue (the chat's "/") */
// What the TUI shows when you press "/": every skill, plugin command, project command and built-in
// this session can run. The CLI already resolved all of it — `init` names the skills, the plugins
// and the terminal-only commands, and `supportedCommands()` adds each one's description and
// argument hint. The driver forwards it RAW; the back normalises and caps it (protocol.ts
// `normalizeSlashCommands`) before any of it reaches a browser.

let lastInit = null; // the newest `init` — where the skill/plugin/terminal-only lists come from
let catalogAnnounced = false; // the catalogue was asked for once; `commands_changed` refreshes it

/** A mid-session change (a skill discovered as the agent walks into a subdirectory). */
function emitCatalogChanged(commands) {
  if (!Array.isArray(commands)) return;
  emit({
    type: "catalog",
    commands,
    skills: lastInit?.skills,
    plugins: lastInit?.plugins,
    hidden: lastInit?.terminal_slash_commands,
  });
}

/** Emit the catalogue for an `init` message. Never throws: a chat without a menu still works. */
async function emitCatalogFrom(init, queryHandle) {
  try {
    const commands = await queryHandle.supportedCommands();
    emit({
      type: "catalog",
      commands,
      skills: init?.skills,
      plugins: init?.plugins,
      hidden: init?.terminal_slash_commands,
    });
  } catch (err) {
    // The list is a convenience, not the conversation — say it in stderr, and let the NEXT init
    // try again (a catalogue that failed once must not leave the chat without a menu forever).
    catalogAnnounced = false;
    process.stderr.write(`catalog unavailable: ${err && err.message ? err.message : String(err)}\n`);
  }
}

/**
 * The options of a THROWAWAY CLI (the warm-up catalog, the /btw): it comes in like the real one, but
 * with no MCP at all and with the status hooks muted — it is not a card turn, and the panel must not
 * hear it as if it were.
 */
function throwawayOptions(abort) {
  applyAuth(); // the throwaway CLI signs in like the real one would
  const options = baseOptions();
  options.env = { ...process.env, VIBEHUB_STATUS_URL: "" };
  options.strictMcpConfig = true;
  options.mcpServers = {};
  options.abortController = abort;
  // None of what only serves a real turn: no tool gate, no question card, no
  // live deltas nor subagent summaries.
  delete options.hooks;
  delete options.canUseTool;
  options.includePartialMessages = false;
  options.agentProgressSummaries = false;
  return options;
}

/**
 * THE "/" MENU BEFORE THE FIRST MESSAGE (production, 26/09/2026: new card, typing "/code-re" offered
 * nothing). The catalog only arrived through `init`, and `init` only exists when a turn starts —
 * that is, on a freshly opened card the menu stayed empty precisely when the person wants to
 * pick a command.
 *
 * The CLI answers `supportedCommands()` without any turn (verified against SDK 0.3.246 before
 * this line existed, and again on 0.3.300), so the driver brings up a THROWAWAY query just to ask that and
 * closes it right after. Three precautions:
 *
 *  - `VIBEHUB_STATUS_URL` goes EMPTY: the runner's status hooks fire on this query's SessionStart,
 *    and a card with no turn at all must not go around sending status to the panel;
 *  - no `resume`: it is a throwaway session, and resuming the real conversation here would load it
 *    for nothing;
 *  - `catalogAnnounced` stays FALSE: this catalog is provisional (without the `init` lists, every
 *    command shows up as "comando"), and the first real `init` replaces it with the right
 *    labels — skill, plugin, and the commands that only make sense in a terminal, hidden.
 *
 * And it is LIGHT (production, 2026-10-20: after a panel restart, a card's resume took 81s just
 * for the CLI to accept the message). Every tab that reconnects brings up a driver, and every driver brought up this CLI
 * with ALL the profile's MCPs — two `npx @playwright/mcp`, the HTTP connections —, ten at once, next to
 * the ten CLIs that were really resuming. Now:
 *  - no MCP (`strictMcpConfig` + empty `mcpServers`): the menu only loses the MCP prompts until the
 *    first `init`, which brings the complete catalog anyway;
 *  - the real message KILLS this query (abort), instead of just closing the input and letting it
 *    finish coming up while competing for CPU with the CLI that is going to answer.
 *
 * It also answers THE ACCOUNT'S DEFAULT REASONING LEVEL (29/10/2026: new card with no pinned level,
 * the pill said only "Opus" until the first answer stamped the transcript). That is why it comes up WITHOUT the
 * card's `--effort`: what it says is what a session with no pinned level uses — the settings'
 * effortLevel, otherwise the model's default —, the same one "Usar a inteligência padrão da conta" picks.
 */
let warmChannel = null;
let warmAbort = null;
async function warmCatalog() {
  if (catalogAnnounced || channel || warmChannel) return;
  const ch = makeChannel();
  warmChannel = ch;
  const abort = new AbortController();
  warmAbort = abort;
  try {
    const options = throwawayOptions(abort);
    delete options.effort;
    const handle = query({ prompt: ch, options });
    // The query only comes alive by being iterated — and nothing it says matters: the only goal is
    // to have a CLI up to answer the questions below.
    void (async () => { try { for await (const _ of handle) { /* descartado */ } } catch { /* idem */ } })();
    const commands = await handle.supportedCommands();
    // A real turn started in the middle of this: its `init` brings the complete catalog, and this
    // one — with no labels — has no reason to go first.
    if (!catalogAnnounced && !channel && Array.isArray(commands)) emit({ type: "catalog", commands });
    await announceDefaultEffort(handle);
  } catch (err) {
    process.stderr.write(`warm catalog unavailable: ${err && err.message ? err.message : String(err)}\n`);
  } finally {
    ch.end(); // closes the input stream: with no more messages, the throwaway CLI exits on its own
    warmChannel = null;
    warmAbort = null;
  }
}

/* ------------------------------------------------- /btw (the side question) */
// The terminal's `/btw`: a question asked with the turn running, answered WITHOUT interrupting it and without
// entering the conversation. In SDK mode the CLI does not offer it, so the driver does the same by hand: a
// separate query that FORKS the session (`resume` + `forkSession` — the whole context, as far as the
// transcript has been written), no tools, no MCP, no status hooks and recording nothing on
// disk (`persistSession: false`). The real turn does not even find out.

/** Cap on a side answer: a hanging query must not leave the question unanswered. */
const BTW_TIMEOUT_MS = 3 * 60_000;

/**
 * What the model reads: the question, with the notice that it is a side one and that there are no tools. And the
 * main session's reasoning level, when known: it is not in the conversation, so "em que nível você
 * está?" right after a switch in the pill went unanswered (production, 10/11/2026). And the main session's live
 * background tasks: resuming the fork, the CLI (SDK 0.3.300) finds no completion record for them and says they may have stopped.
 */
function btwPrompt(question, mainEffort, backgroundTasks) {
  const effortNote = mainEffort ? ` Nível de raciocínio (effort) em que a sessão principal está agora: ${mainEffort}.` : "";
  const backgroundTasksNote = backgroundTasks.length > 0
    ? ` Tarefas em segundo plano vivas agora na sessão principal: ${backgroundTasks.map((task) => `${task.description} (${task.type}, ${task.id})`).join("; ")}.` +
      " Elas seguem rodando no processo dela: se esta conversa disser que uma tarefa ficou sem registro de conclusão ou pode ter" +
      " parado, isso vale só para esta cópia lateral."
    : " A sessão principal não tem tarefa em segundo plano viva agora; o que o turno em andamento roda em primeiro plano não entra nesta conta.";
  return (
    "<system-reminder>Pergunta LATERAL do usuário, feita enquanto você trabalha na tarefa principal. " +
    "Responda curto e direto, só com o que já está nesta conversa. Aqui você NÃO tem ferramentas: não " +
    "tente ler arquivos nem rodar comandos — se o contexto não basta, diga isso. Esta resposta não " +
    "interrompe nem muda a tarefa principal." + effortNote + backgroundTasksNote + "</system-reminder>\n\n" + question
  );
}

/**
 * The main session's level, read INSIDE the effort queue: the way back to the account's level passes
 * through `null` (the model's default), and a read in the middle of it said a level the session was
 * only crossing. What the session itself says first; when it does not say (an SDK without
 * `getSettings`, a read past its deadline), what this driver last wrote: the keyword's level while an
 * ultrathink turn holds it, else the card's pin, which is also what a stream started now would use.
 * Undefined = nobody knows (no pin, and the session silent).
 */
function mainSessionEffort() {
  return inEffortQueue(async () => {
    const said = currentQuery ? await sessionEffort(currentQuery) : undefined;
    if (said) return said;
    if (currentQuery && ultraRaised && "effortLevel" in ultraRaised) return ultraRaised.effortLevel;
    return currentEffort ?? undefined;
  });
}

async function answerBtw(id, question) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), BTW_TIMEOUT_MS);
  const texts = [];
  let failure = null;
  try {
    const options = throwawayOptions(abort);
    options.tools = [];
    options.maxTurns = 1;
    options.persistSession = false;
    if (lastSessionId) {
      options.resume = lastSessionId;
      options.forkSession = true;
    }
    const mainEffort = await mainSessionEffort();
    for await (const msg of query({ prompt: btwPrompt(question, mainEffort, announcedBackgroundTasks.tasks), options })) {
      if (msg.type === "assistant" && !msg.parent_tool_use_id) {
        const text = resultText(msg.message?.content).trim();
        if (text) texts.push(text);
      } else if (msg.type === "result" && msg.is_error && texts.length === 0) {
        failure = typeof msg.result === "string" && msg.result ? msg.result : String(msg.subtype ?? "error");
      }
    }
  } catch (err) {
    failure = err && err.message ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }
  // The deadline expired: the SDK may end the aborted query silently or by throwing — the reason is the deadline.
  if (abort.signal.aborted && texts.length === 0) failure = `sem resposta em ${BTW_TIMEOUT_MS / 60_000} min`;
  const text = texts.join("\n\n");
  if (text) emit({ type: "btw_answer", id, question, text });
  else emit({ type: "btw_answer", id, question, error: failure ?? "resposta vazia" });
}

/**
 * ONE side question at a time: each one brings up a CLI and reads the whole conversation, so five questions
 * in a row become a queue, not five processes competing for the runner's CPU with the real turn.
 */
let btwChain = Promise.resolve();
/** How many side questions fit at once (the one running + the ones waiting). */
const BTW_QUEUE_MAX = 3;
let btwPending = 0;
function queueBtw(id, question) {
  // Beyond the cap, the refusal is immediate: each one may take minutes, and the fifth question of a burst
  // would be answered when nobody remembers it any more.
  if (btwPending >= BTW_QUEUE_MAX) {
    emit({ type: "btw_answer", id, question, error: `fila cheia (${BTW_QUEUE_MAX} perguntas laterais em andamento)` });
    return;
  }
  btwPending += 1;
  // The `catch` is what keeps the queue alive: a rejection (an `emit` on a broken stdout) would leave the
  // chain rejected forever and every later question unanswered.
  btwChain = btwChain
    .then(() => answerBtw(id, question))
    .catch((err) => { process.stderr.write(`btw failed: ${err && err.message ? err.message : String(err)}\n`); })
    .finally(() => { btwPending -= 1; });
}

let currentQuery = null; // the live query() iterator, so an interrupt can reach it mid-turn
let channel = null; // feeds the live query's prompt stream (null = no stream running)
let turnActive = false; // a turn is running, or a message is already fed and about to start one
// The MAIN agent's tools that were called and have no result yet. While there is one, the CLI reads no new
// message at all: one that arrives sits still until it returns (measured on the SDK, 2026-10-20 — 51s blind behind
// a 60s Bash). It is what "Enviar agora" checks to decide whether it needs to interrupt.
const toolsInFlight = new Set();
// Whoever is waiting for the current turn to close (the "Enviar agora" that interrupted): released on the `result`.
let turnEndWaiters = [];
let announcedSessionId = null; // last session id emitted as a `session` event (dedupe)
// The stream (= CLI process) that announced the NON-EMPTY set of background tasks the
// screen is showing now. When THAT process dies, the tasks die with it — and the CLI, dead,
// does not send the empty-set notice: the driver is the one that sends it (see the `finally` of `runStream`).
let backgroundTasksOwner = null;
const announcedBackgroundTasks = { tasks: [] };

function announceBackgroundTasks(tasks, owner) {
  backgroundTasksOwner = tasks.length > 0 ? owner : null;
  announcedBackgroundTasks.tasks = tasks;
  emit({ type: "background_tasks", tasks });
}

/* ------------------------------------------------- what each tool RETURNED */
// The chat only saw the CALL (name + input): the result came in a `user` message the driver
// discarded — no "deu certo", "7 linhas", "erro: …". Here the result goes out CAPPED: enough
// for the back to summarise the screen line; the whole detail is read from the transcript on demand.
const RESULT_TEXT_MAX = 4000;
const RESULT_FIELD_MAX = 2000;

/** The text of a `tool_result` (string or blocks). */
function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n");
}

/** The structured `tool_use_result`, pruned: capped strings, short lists, limited depth. */
function prunedResult(value, depth = 0) {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > RESULT_FIELD_MAX ? value.slice(0, RESULT_FIELD_MAX) : value;
  if (depth >= 4) return null;
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => prunedResult(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = prunedResult(v, depth + 1);
    return out;
  }
  return null;
}

/** How many lines a text has (without the trailing line breaks). */
function lineTotal(t) {
  const s = String(t ?? "").replace(/\s+$/, "");
  return s === "" ? 0 : s.split("\n").length;
}

/** Lines of stdout+stderr of a Bash result, counted before the cut; null if it is not Bash. */
function outputLines(r) {
  if (!r || typeof r !== "object" || (typeof r.stdout !== "string" && typeof r.stderr !== "string")) return null;
  return lineTotal(r.stdout) + lineTotal(r.stderr);
}

function toolResultFrames(msg) {
  const content = msg && msg.message && msg.message.content;
  if (!Array.isArray(content)) return [];
  const parent = remapForkedParentToolUseId(msg);
  const blocks = content.filter((b) => b && b.type === "tool_result" && typeof b.tool_use_id === "string");
  return blocks.map((b) => {
    const text = resultText(b.content);
    const frame = { type: "tool_result", id: b.tool_use_id, isError: b.is_error === true, text: text.slice(0, RESULT_TEXT_MAX), textLength: text.length, outputLines: lineTotal(text) };
    // The structured part belongs to the MESSAGE: it is this block's only when it is the only one.
    if (blocks.length === 1 && msg.tool_use_result !== undefined && msg.tool_use_result !== null) {
      frame.structured = prunedResult(msg.tool_use_result);
      const lines = outputLines(msg.tool_use_result);
      if (lines !== null) frame.outputLines = lines;
    }
    if (parent) frame.parentToolUseId = parent;
    return frame;
  });
}

/* ------------------------------------------------- subagents: start, progress, end */
// task_id → tool_use_id of the call that spawned it: ties the background tray to its card.
const taskTools = new Map();
const runningCommandAgentDescriptions = new Map();
const commandAgentIdsByForkedParent = new Map();
const endedCommandAgents = new Map();

function recordCommandAgentFrame(msg) {
  if (!msg || typeof msg.task_id !== "string") return null;
  // external: SDK 0.3.300 (captured 2026-12-11): a slash command's subagent starts as task_type local_agent with no tool_use_id and description "/<command>", without the arguments; its agentId is the task_id.
  const startsCommand = msg.subtype === "task_started" && msg.task_type === "local_agent" && !msg.tool_use_id
    && typeof msg.description === "string" && msg.description.startsWith("/");
  if (startsCommand) {
    const commandName = msg.description.slice(1);
    runningCommandAgentDescriptions.set(msg.task_id, msg.description);
    // external: CLI 2.1.300 (SDK 0.3.300), measured 2026-12-11: the subagent's messages arrive after its task_notification, with parent_tool_use_id "forked-command-<command>".
    commandAgentIdsByForkedParent.set(`forked-command-${commandName}`, msg.task_id);
    return { type: "command_agent", agentId: msg.task_id, status: "running", description: msg.description };
  }
  const description = runningCommandAgentDescriptions.get(msg.task_id);
  const endsCommand = msg.subtype === "task_notification" && description !== undefined;
  if (endsCommand) {
    runningCommandAgentDescriptions.delete(msg.task_id);
    const endedCommandAgent = { type: "command_agent", agentId: msg.task_id, status: msg.status, description };
    endedCommandAgents.set(msg.task_id, { endedCommandAgent, toolCount: 0 });
    return endedCommandAgent;
  }
  return null;
}

function addCommandAgentToolCount(agentId, toolCount) {
  const countedCommandAgent = endedCommandAgents.get(agentId);
  if (countedCommandAgent) countedCommandAgent.toolCount += toolCount;
}

function takeCountedCommandAgentEnds() {
  const countedEnds = [...endedCommandAgents.values()]
    .filter(({ toolCount }) => toolCount > 0)
    .map(({ endedCommandAgent, toolCount }) => ({ ...endedCommandAgent, toolCount }));
  endedCommandAgents.clear();
  return countedEnds;
}

function remapForkedParentToolUseId(msg) {
  const parent = typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id !== "" ? msg.parent_tool_use_id : null;
  return parent === null ? null : commandAgentIdsByForkedParent.get(parent) ?? parent;
}

/** The frame of a CLI `task_started`/`task_progress`/`task_notification`, or null. PURE (apart from the map). */
function taskFrame(msg) {
  if (!msg || typeof msg.task_id !== "string" || msg.ambient === true || msg.skip_transcript === true) return null;
  const toolUseId = typeof msg.tool_use_id === "string" && msg.tool_use_id !== "" ? msg.tool_use_id : taskTools.get(msg.task_id);
  if (toolUseId) taskTools.set(msg.task_id, toolUseId);
  const base = { taskId: msg.task_id, ...(toolUseId ? { toolUseId } : {}) };
  const usage = msg.usage && typeof msg.usage === "object" ? msg.usage : null;
  const counts = usage ? { toolUses: usage.tool_uses, tokens: usage.total_tokens, durationMs: usage.duration_ms } : {};
  if (msg.subtype === "task_started") {
    return { type: "task_started", ...base, description: String(msg.description ?? ""),
      ...(msg.subagent_type ? { subagentType: String(msg.subagent_type) } : {}),
      ...(msg.task_type ? { taskType: String(msg.task_type) } : {}) };
  }
  if (msg.subtype === "task_progress") {
    return { type: "task_progress", ...base, ...counts,
      ...(msg.last_tool_name ? { lastTool: String(msg.last_tool_name) } : {}),
      ...(typeof msg.summary === "string" && msg.summary.trim() ? { summary: msg.summary.slice(0, 300) } : {}) };
  }
  if (msg.subtype === "task_notification") {
    return { type: "task_notification", ...base, status: String(msg.status ?? "completed"), ...counts,
      ...(typeof msg.summary === "string" ? { summary: msg.summary.slice(0, RESULT_TEXT_MAX) } : {}) };
  }
  return null;
}

/* ------------------------------------------------- rewind (editar = voltar no tempo) */
// Editing a message REWINDS the conversation: the session resumes at the point right before that
// message and everything after it — the half answer, the tools it ran, the message itself — stops
// existing for the model. That is what `resumeSessionAt` does (verified against the SDK before
// this was written: forking at the kept turn's ASSISTANT uuid brings the old answer back, forking
// at the `result` uuid is rejected with `error_during_execution`).
//
// Two things have to be true for a rewind, and when either is not, the driver falls back to the
// SUPERSEDE it always did (a new turn saying "disregard that, this stands") rather than guess:
//
//  - there must BE a point to go back to (an assistant message and a session id);
//  - nothing may have been ABSORBED into the running turn since then. This is the one that would
//    lose data: vibehub lets a second message join a turn already in flight, and a rewind past
//    that point would discard it with no trace and no bubble. The SDK's own `resumeDropsTurn`
//    guard exists for exactly this case; the driver cannot use it (it never sees the prompt uuid
//    of its own sends), so it refuses the rewind instead.

/** The last assistant message's uuid — the only chain entry the CLI accepts as a fork point. */
let lastAssistantUuid = null;
/** Where a rewind of the LAST user message would land: the fork point captured when it was sent. */
let forkPoint = null;
/** The words of the message `forkPoint` belongs to — the memory path only rewinds THAT message. */
let forkText = null;
/** A send joined the turn in flight since `forkPoint` — rewinding past it would drop that message. */
let absorbedSinceFork = false;
/** Set for ONE stream: the chain entry that stream must resume at (and truncate after). */
let pendingResumeAt = null;
/**
 * The stream `endStream` is taking down ON PURPOSE. The SDK ends a closed stream by THROWING — and
 * after an interrupted turn it throws the CLI's own error result verbatim — so without this the
 * rewind's teardown painted a red banner in the chat for a stream the driver itself had just asked
 * to close (production, 2026-10-01).
 */
let closingQuery = null;
/**
 * THE CONVERSATION MOVED OUTSIDE THE CHAT — and the open stream does not know it.
 *
 * The Terminal tab talks to the SAME session through ANOTHER CLI process. Our stream holds the
 * conversation in MEMORY: while it is open, the next message continues from the point it
 * keeps, not from the end of the file — and writes a sibling branch, leaving the terminal's turn ORPHANED.
 * An orphaned message is not on the live branch, so `forkPointFromTranscript` finds no point to go back to
 * and editing it fell into the supersede: the screen showed the message, but editing rewound nothing (César's
 * bug, production 2026-10-05).
 *
 * The mark is LAZY on purpose: knocking down the stream on every line the terminal writes
 * would cost a new CLI per line. It is paid on the next send, which is the only moment when being
 * at the right point matters.
 */
let staleView = false;

/**
 * MAY this edit rewind? The whole safety of the feature is these three lines, so they are a pure
 * function of the three pieces of state that decide it — testable without a session, a CLI or a
 * clock (see driver.test.ts, which runs this very function).
 *
 *  - no session id: there is no conversation on disk to resume, so there is nothing to go back to;
 *  - no fork point: nothing has been answered yet, so the message being edited is the first thing
 *    in the session and a "rewind" would be a resume of nothing;
 *  - not the last: the in-memory point belongs to the LAST message sent; for any other message it
 *    would rewind the wrong one (only the disk — `forkPointFromTranscript` — knows older points);
 *  - absorbed: a message joined the turn in flight AFTER the one being edited. Rewinding past it
 *    would discard it with no bubble, no history row and no way to get it back — and it is a
 *    message a PERSON wrote. Refusing here is the difference between a feature and a data loss.
 *
 * PURE, TOTAL.
 */
function rewindDecision(sessionId, fork, absorbed, isLast) {
  if (!sessionId || !fork || isLast === false) return { rewind: false, reason: "no-fork-point" };
  if (absorbed) return { rewind: false, reason: "absorbed" };
  return { rewind: true };
}

/**
 * WHERE does a rewind of `original` land — read from the session's own transcript on disk.
 *
 * The in-memory `forkPoint` only knows the LAST message sent in THIS process's life: a driver
 * stopped for idleness or a deploy comes back with nothing, and a message further up never had a
 * point at all. Both fell back to the supersede, which drew the edit as a NEW message under the old
 * conversation instead of replacing it (the reported bug). The transcript has the whole chain.
 *
 * Walks the LIVE branch only — from the newest entry up through `parentUuid` — because a previous
 * rewind leaves its dead branch in the same file. The newest user prompt with those words is the
 * message; the first assistant above it is the fork point.
 *
 * `{ found: true, uuid: null }` = the message is the very first of the session: the rewind is a
 * brand-new session. `{ found: false, absent: true }` = the live branch was read WHOLE, down to its
 * root, and the message is not on it: the model never read it (its turn died before the CLI wrote
 * it — the "No conversation found" after an account switch). Only a complete walk may say so. Only claimed when the chain truly ends there — a compaction boundary or a
 * parent missing from the file is NOT the start of the conversation, and treating it as one would
 * throw the whole context away, so those answer `found: false` and the driver keeps its plan B.
 *
 * PURE, TOTAL.
 */
function forkPointFromTranscript(jsonl, original) {
  const fold = (s) => String(s).replace(/\s+/g, " ").trim();
  const target = fold(original ?? "");
  if (target === "") return { found: false };
  const byUuid = new Map();
  let leaf = null;
  for (const raw of String(jsonl ?? "").split("\n")) {
    if (raw.trim() === "") continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (!entry || typeof entry !== "object" || typeof entry.uuid !== "string" || entry.isSidechain === true) continue;
    byUuid.set(entry.uuid, entry);
    leaf = entry;
  }
  // A real prompt's words: a string, or text blocks. A tool_result is the CLI talking, not a person.
  const promptText = (entry) => {
    const content = entry.message && entry.message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content) || content.some((b) => b && b.type === "tool_result")) return null;
    return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  };
  let hit = null;
  let entry = leaf;
  for (let steps = 0; entry && steps <= byUuid.size; steps += 1) {
    if (hit === null) {
      // A message that JOINED a running turn is written as a `queued_command` attachment, not as a
      // user prompt. The same words newer than any prompt = the screen is editing THAT one, which
      // has no fork point of its own: matching an older prompt would cut what the screen keeps.
      const queued = entry.type === "attachment" && entry.attachment && entry.attachment.type === "queued_command"
        ? entry.attachment.prompt : null;
      if (typeof queued === "string" && fold(queued) === target) return { found: false };
      const words = entry.type === "user" ? promptText(entry) : null;
      if (words !== null && fold(words) === target) hit = entry;
    } else if (entry.type === "assistant") {
      return { found: true, uuid: entry.uuid };
    } else if (entry.type === "system" && entry.subtype === "compact_boundary") {
      return { found: false };
    }
    if (entry.parentUuid === null || entry.parentUuid === undefined) {
      return hit ? { found: true, uuid: null } : { found: false, absent: true };
    }
    entry = byUuid.get(entry.parentUuid);
  }
  return { found: false };
}

/** Whitespace-insensitive identity of a message's words (the screen's and the history's folding). */
function foldText(text) {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/** Session ids are UUIDs minted by Claude Code — anything else never becomes a path. */
const SESSION_FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session's transcript (`<config>/projects/<cwd-slug>/<sessionId>.jsonl`), or "" when there is
 * none to read. The slug is not recomputed here — Claude Code's rule for it is its own business —
 * the file is looked for by NAME across the project dirs, which a session id makes unique.
 */
async function readSessionTranscript(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_FILE_ID_RE.test(sessionId)) return "";
  try {
    const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
    for (const dir of await readdir(root)) {
      try {
        return await readFile(join(root, dir, `${sessionId}.jsonl`), "utf8");
      } catch { /* not in this project dir */ }
    }
  } catch { /* no projects dir: nothing to read */ }
  return "";
}

/**
 * Does the session's transcript still exist under `root` (`<config>/projects`)? The CLI deletes
 * transcripts idle for weeks on its own (`cleanupPeriodDays`) while the card keeps its
 * `resumeSessionId` forever — and `--resume` of an id with no file dies with "No conversation found
 * with session ID" on EVERY turn. Only a PROVEN absence answers false: an unreadable root or an id
 * that is not a session id answers true, so the resume goes on exactly as before. Sync on purpose:
 * `runStream` must reach `query()` without yielding (an interrupt in between would miss the stream).
 */
function sessionTranscriptExists(root, sessionId) {
  if (typeof sessionId !== "string" || !SESSION_FILE_ID_RE.test(sessionId)) return true;
  let dirs;
  try { dirs = readdirSync(root); } catch { return true; }
  return dirs.some((dir) => existsSync(join(root, dir, `${sessionId}.jsonl`)));
}

/** At most one `tool_input_progress` per block within this window: the model emits deltas by the dozen per second. */
const TOOL_INPUT_PROGRESS_MS = 500;

/**
 * THE TOOL BEING GENERATED, read from the main agent's stream. The `tool_use` only goes out when the model
 * finishes the whole input — on a large Write, tens of seconds of silent screen. This turns the
 * Messages API's partial events into `tool_use_start` (the block opened) and `tool_input_progress`
 * (bytes generated so far + the file, as soon as the path closes in the partial JSON). The partial JSON is not
 * parsed: only its beginning is kept, until `file_path` shows up.
 *
 * The `input_json_delta` carries only the block's INDEX, so the index→tool map comes from
 * `content_block_start`, and dies on `content_block_stop`, on `message_start` (the indices restart
 * with each message) and on `done(id)` — called when the complete `tool_use` goes out: after it, no
 * progress. PURE (the clock comes in through `now`), self-contained so it can be tested cut out.
 */
function createToolInputTracker(throttleMs) {
  const PATH_HEAD_MAX = 4096;
  const PATH_RE = /"(?:file_path|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/;
  const blocks = new Map();
  const readPath = (raw) => {
    try { return JSON.parse(`"${raw}"`); } catch { return raw; }
  };
  return {
    see(ev, now) {
      if (!ev || typeof ev !== "object") return [];
      if (ev.type === "message_start") { blocks.clear(); return []; }
      if (ev.type === "content_block_stop") { blocks.delete(ev.index); return []; }
      if (ev.type === "content_block_start") {
        const block = ev.content_block;
        if (!block || block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") return [];
        blocks.set(ev.index, { id: block.id, bytes: 0, head: "", filePath: null, lastAt: -Infinity });
        return [{ type: "tool_use_start", id: block.id, name: block.name }];
      }
      if (ev.type !== "content_block_delta" || !ev.delta || ev.delta.type !== "input_json_delta") return [];
      const block = blocks.get(ev.index);
      const chunk = ev.delta.partial_json;
      if (!block || typeof chunk !== "string" || chunk === "") return [];
      block.bytes += Buffer.byteLength(chunk, "utf8");
      let foundPath = false;
      if (block.filePath === null && block.head.length < PATH_HEAD_MAX) {
        block.head += chunk;
        const match = PATH_RE.exec(block.head);
        if (match) {
          block.filePath = readPath(match[1]);
          block.head = "";
          foundPath = true;
        }
      }
      // The freshly found path breaks through the window (once per block): it is what names what is being written.
      if (!foundPath && now - block.lastAt < throttleMs) return [];
      block.lastAt = now;
      return [{ type: "tool_input_progress", id: block.id, bytes: block.bytes, ...(block.filePath !== null ? { filePath: block.filePath } : {}) }];
    },
    done(id) {
      for (const [index, block] of blocks) if (block.id === id) blocks.delete(index);
    },
  };
}

async function runStream() {
  // The sign-in this CLI is born with — the newest one in the profile, read NOW (see `applyAuth`).
  streamAuth = applyAuth();
  streamSignInRefused = false;
  const options = baseOptions();
  const projectsRoot = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  if (lastSessionId && !sessionTranscriptExists(projectsRoot, lastSessionId)) {
    // The conversation is gone from disk: start a NEW session instead of failing every turn. The
    // screen keeps its history (that lives in the panel); the model does not — say so once.
    trace(`transcript of ${lastSessionId} is gone; starting a new session`);
    emit({ type: "local_output", text: `A sessão anterior deste card (${lastSessionId.slice(0, 8)}) não existe mais no runner: o Claude Code apagou o transcript antigo. Esta mensagem abriu uma conversa nova; o histórico continua na tela, mas o modelo não lembra dele.` });
    lastSessionId = null;
  }
  if (lastSessionId) options.resume = lastSessionId;
  if (pendingResumeAt && lastSessionId) {
    // The rewind itself: resume this session only up to that entry. Consumed here — one stream,
    // one truncation; the streams after it continue normally from the new tip.
    options.resumeSessionAt = pendingResumeAt;
  }
  pendingResumeAt = null;
  const myChannel = channel;
  let myQuery = null;
  const toolInput = createToolInputTracker(TOOL_INPUT_PROGRESS_MS);
  try {
    currentQuery = query({ prompt: myChannel, options });
    myQuery = currentQuery;
    for await (const msg of currentQuery) {
      // IDENTITY, again — now in the loop's BODY. A stream `endStream` gave up waiting for
      // was disinherited (see there) and may keep talking next to the one that replaced it: its late
      // `result` closed the NEW turn (the next message stopped being absorbed and the manager was left
      // with one turn too many forever), gave back the new stream's ultrathink effort, and its
      // `assistant` moved the fork point to a dead branch. What it says is only drained.
      if (currentQuery !== myQuery) continue;
      if (msg.type === "system") {
        if (msg.session_id) {
          // Streaming mode delivers MANY system messages per turn (init, hooks…), all carrying the
          // session id — announce it only when it actually changes, not once per hook.
          if (msg.session_id !== announcedSessionId) {
            announcedSessionId = msg.session_id;
            emit({ type: "session", sessionId: msg.session_id });
          }
          lastSessionId = msg.session_id;
        }
        if (msg.subtype === "init") {
          // `init` repeats on EVERY turn; the catalogue is asked for once (a control round-trip per
          // turn would buy nothing) and refreshed by `commands_changed` when it actually moves.
          lastInit = msg;
          if (!catalogAnnounced) {
            catalogAnnounced = true;
            void emitCatalogFrom(msg, currentQuery);
          }
        } else if (msg.subtype === "commands_changed") {
          emitCatalogChanged(msg.commands);
        } else if (msg.subtype === "background_tasks_changed" && Array.isArray(msg.tasks)) {
          // BACKGROUND TASKS (a Bash with run_in_background, a subagent, a monitor): the
          // turn closes and they go on. Without this notice the chat cleared the "Trabalhando…" on the `result` and
          // went silent for minutes — read on the other side as "it stopped" (production, 2026-10-07).
          // It is a LEVEL signal: the whole set on every change, to REPLACE, never add.
          const tasks = msg.tasks
            .filter((t) => t && typeof t.task_id === "string")
            .map((t) => ({
              id: t.task_id,
              type: typeof t.task_type === "string" ? t.task_type : "",
              description: typeof t.description === "string" ? t.description : "",
              ...(taskTools.has(t.task_id) ? { toolUseId: taskTools.get(t.task_id) } : {}),
            }));
          announceBackgroundTasks(tasks, myQuery);
        } else if (msg.subtype === "task_started" || msg.subtype === "task_progress" || msg.subtype === "task_notification") {
          const frame = recordCommandAgentFrame(msg) ?? taskFrame(msg);
          if (frame) emit(frame);
        } else if (msg.subtype === "status") {
          // THE COMPACTION (the /compact, or the automatic one when the window fills up): the CLI spends seconds
          // or minutes summarising the conversation without letting out a word on the stream — without this the chat read
          // that as a stuck turn. The good end comes through `compact_boundary`, with the numbers.
          if (msg.status === "compacting") compactionStarted();
          else if (msg.compact_result === "failed") {
            compactionEnded({ phase: "failed", error: typeof msg.compact_error === "string" && msg.compact_error ? msg.compact_error : "falhou" });
          }
        } else if (msg.subtype === "compact_boundary") {
          compactionEnded(compactionDone(msg.compact_metadata));
        } else if (msg.subtype === "local_command_output" && typeof msg.content === "string") {
          // A command the CLI answers itself (/cost, /usage): no turn, no assistant message — the
          // answer exists ONLY here, and swallowing it makes the command look broken.
          if (msg.content.trim() !== "") emit({ type: "local_output", text: msg.content });
        }
      } else if (msg.type === "rate_limit_event" && msg.rate_limit_info && typeof msg.rate_limit_info === "object") {
        // THE PLAN LIMIT WARNING (the "You've used 91% of your session limit" in the CLI's footer).
        // Passed on raw: the units (fraction, epoch in seconds) are fixed in the back, in rateLimit.ts.
        const info = msg.rate_limit_info;
        emit({
          type: "rate_limit",
          status: info.status,
          window: info.rateLimitType,
          utilization: info.utilization,
          resetsAt: info.resetsAt,
        });
      } else if (msg.type === "conversation_reset") {
        // /clear (or another CLI "new session" flow): the model starts from scratch in a NEW session
        // — the next `system` message carries its id, and the `session` goes out from there. What this driver
        // kept of the old conversation dies here: a fork point from it, used in an edit after
        // the /clear, would rewind the new session into the conversation that has just been erased.
        lastAssistantUuid = null;
        forkPoint = null;
        forkText = null;
        absorbedSinceFork = false;
        // Today the CLI's frame arrives without the reset's cause (no `trigger` field), and every reset becomes
        // "clear" — leaving plan mode included. If the CLI starts sending `trigger`, it is passed on.
        emit({ type: "conversation_reset", trigger: typeof msg.trigger === "string" ? msg.trigger : "clear" });
      } else if (msg.type === "stream_event") {
        // A SUBAGENT's (Agent/Task) stream is not the main agent's speech and stays out of the
        // streaming line. What the subagent does arrives consolidated, marked with `parentToolUseId` (the
        // `assistant` branch).
        if (msg.parent_tool_use_id) continue;
        const ev = msg.event;
        if (ev && ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") {
          emit({ type: "assistant_delta", text: ev.delta.text });
        } else if (ev && ev.type === "content_block_delta" && ev.delta && ev.delta.type === "thinking_delta") {
          // The field is `thinking`, not `text` (the Messages API's ThinkingDelta).
          if (ev.delta.thinking) emit({ type: "thinking_delta", text: ev.delta.thinking });
        } else {
          for (const out of toolInput.see(ev, Date.now())) emit(out);
        }
      } else if (msg.type === "tool_progress") {
        // How long the tool has been running (a two-minute Bash was indistinguishable from a
        // hang). Only the main agent's: a subagent's is not a step the screen draws.
        if (msg.parent_tool_use_id) continue;
        if (typeof msg.tool_use_id === "string" && typeof msg.elapsed_time_seconds === "number") {
          emit({ type: "tool_progress", id: msg.tool_use_id, elapsedSeconds: msg.elapsed_time_seconds });
        }
      } else if (msg.type === "assistant") {
        // The fork point a later rewind will use. Recorded for EVERY assistant message, so the
        // point is always the tip of the last completed answer.
        // A SUBAGENT's message lives on a sidechain: rewinding to its uuid would take the main
        // session to a point that is not its own. Only the main agent moves the fork point.
        const parent = remapForkedParentToolUseId(msg);
        if (msg.uuid && parent === null) lastAssistantUuid = msg.uuid;
        const origin = parent === null ? {} : { parentToolUseId: parent };
        if (msg.error === "authentication_failed") {
          // The CLI's own words still go to the conversation below; this is what tells the screen it is the ACCOUNT.
          streamSignInRefused = true;
          emit({ type: "login_failed", ...origin });
        }
        // external: SDK 0.3.300 SDKAssistantMessageError lists "oauth_org_not_allowed"; CLI 2.1.332 sends it when the account's organization disabled subscription access to Claude Code.
        if (msg.error === "oauth_org_not_allowed") {
          streamSignInRefused = true;
          emit({ type: "subscription_disabled", ...origin });
        }
        // external: CLI 0.3.300 binary: api_error_params.rate_limit_info "says which and when it resets" on a usage-limit refusal.
        if (msg.error === "rate_limit" && parent === null) {
          const rateLimit = msg.api_error_params && msg.api_error_params.rate_limit_info;
          emit({ type: "usage_limited", ...(rateLimit ? { rateLimit } : {}) });
        }
        // Main-agent speech WITHOUT an open turn = the CLI opened a turn on its own (a background
        // task finished, a ScheduleWakeup fired). It becomes the turn in flight: a message
        // now is absorbed into it (`turn_absorbed`), and if the stream drops before the `result` the finally
        // closes it with the aborted it owes — otherwise the manager saw the card working forever.
        if (parent === null && !turnActive) turnActive = true;
        if (parent !== null) addCommandAgentToolCount(parent, msg.message.content.filter((block) => block.type === "tool_use").length);
        for (const block of msg.message.content) {
          if (block.type === "text") emit({ type: "assistant_text", text: block.text, ...origin });
          // `redacted_thinking` does not come in here on purpose: it carries no readable text (only the
          // encrypted payload), so there is nothing to show — emitting an empty line would be worse than
          // nothing. An empty block is discarded too: the spinner already says there is work in progress.
          // A subagent's reasoning stays out: the screen's reasoning line is the main agent's.
          else if (block.type === "thinking") { if (block.thinking && parent === null) emit({ type: "thinking", text: block.thinking }); }
          else if (block.type === "tool_use") {
            if (parent === null) {
              toolInput.done(block.id); // the input is complete: its progress is over
              toolsInFlight.add(block.id);
            }
            emit({ type: "tool_use", id: block.id, name: block.name, input: block.input, ...origin });
          }
        }
        // Each main-agent answer changes the context; on a long turn the meter moves along (with a throttle).
        if (parent === null) void emitContextUsage(myQuery, false);
      } else if (msg.type === "user") {
        // The RESULT of each tool (the main agent's and the subagents') — see `toolResultFrames`.
        for (const frame of toolResultFrames(msg)) {
          if (!frame.parentToolUseId) toolsInFlight.delete(frame.id);
          emit(frame);
        }
      } else if (msg.type === "result") {
        // In streaming input mode the CLI emits ONE result per turn and keeps running — the
        // stream stays open for the next message. Absorbed sends never produce their own result.
        if (msg.session_id) lastSessionId = msg.session_id;
        for (const countedEnd of takeCountedCommandAgentEnds()) emit(countedEnd);
        turnActive = false;
        turnEnded();
        settleCompaction();
        void inEffortQueue(clearUltra); // the keyword was for THIS turn
        // An ABORTED turn is not a failed one: the turn ends because someone stopped it (the stop
        // button, an edit, a deploy), and the conversation already says so in its own words.
        const aborted = wasAborted(msg.terminal_reason);
        emit({ type: "result", subtype: msg.subtype, isError: !!msg.is_error && !aborted,
          sessionId: msg.session_id, result: msg.result, permissionDenials: msg.permission_denials });
        void emitContextUsage(myQuery, true);
      }
    }
  } catch (err) {
    const raw = err && err.message ? err.message : String(err);
    // A stream WE tore down (the rewind closes the old one before resuming elsewhere) dies by our
    // own hand: the SDK reports that death as an error, and it is not news to anybody.
    //
    // `myQuery !== null` is the whole guard, not decoration: `query()` itself throws SYNCHRONOUSLY
    // on a bad option or a missing binary, and at that instant `myQuery` is still null — the same
    // null `closingQuery` sits at when nothing is being torn down. Without it a stream that failed
    // to START would be read as a stream we closed on purpose, and the message that was opening it
    // would vanish with no error, no result and a spinner that never stops.
    if (myQuery !== null && closingQuery === myQuery) trace(`stream closed on purpose: ${raw}`);
    else {
      const detail = humanErrorText(raw);
      if (detail !== "") emit({ type: "error", message: missingCwdError(humanizeSafeguardError(detail)) });
      else trace(`stream error with nothing to tell: ${raw}`);
    }
  } finally {
    // The STREAM died (an SDK error, a teardown mid-stream — never a normal turn end, which keeps
    // the stream open). A turn can therefore END without a result, and the front's "Trabalhando…"
    // only clears on a result/error/ready — a turn that ended silently left it spinning FOREVER (a
    // real incident) — while the backend MANAGER counts turns by their `result` events to know
    // when the driver is idle. Whatever killed the stream, an open turn closes itself here; the
    // NEXT user message starts a fresh stream that resumes the same session (lastSessionId).
    //
    // IDENTITY: only the CURRENT stream closes a turn and drops the handle. `endStream` gives up
    // waiting after 3s, and then the old stream stays alive next to the one that replaced it — these
    // two lines, unguarded, closed the NEW turn and zeroed the LIVE `currentQuery` (and with it the
    // stop button, which becomes a silent no-op). A hazard older than this change; the guard
    // costs one comparison and changes nothing on the normal path.
    const stillOurs = currentQuery === myQuery;
    if (stillOurs) closeTurnAborted();
    // This stream's CLI process ended, and its background tasks with it: the set
    // the screen shows goes back to empty — otherwise the "rodando em segundo plano" stayed lit forever.
    if (backgroundTasksOwner !== null && backgroundTasksOwner === myQuery) announceBackgroundTasks([], null);
    if (channel === myChannel) channel = null;
    if (closingQuery === myQuery) closingQuery = null;
    if (stillOurs) {
      currentQuery = null;
      // The next stream is a NEW CLI process: whatever we pinned in this one's flag layer died with
      // it, so there is nothing left to give back. (A disowned stream ending late must not wipe
      // what its SUCCESSOR pinned — that effort would never be given back.)
      ultraRaised = null;
    }
  }
}

/* ------------------------------------------------------- context usage */

// HOW MUCH OF THE CONTEXT WINDOW THE SESSION ALREADY TAKES — the /context number, for the screen to paint the meter.
// `detail: "summary"` answers from the last response's `usage` + a local estimate, without the "full" mode's
// per-category token counting calls: cheap enough to run on every response.
// Asked at the end of each turn and, during a long turn, at most every CONTEXT_USAGE_EVERY_MS.
const CONTEXT_USAGE_EVERY_MS = 5_000;
const CONTEXT_USAGE_TIMEOUT_MS = Number(process.env.VIBEHUB_CONTEXT_USAGE_TIMEOUT_MS) || 10_000;
let contextUsageAt = 0;
let contextUsageInFlight = false;
let contextUsageAgain = false; // the turn's end arrived with a reading in flight: redo it after that one

/**
 * Asks the live session how full its context window is and emits `context_usage`. Best effort: an
 * SDK without `getContextUsage`, a stream that died in between, an answer without numbers — all end
 * in silence (the meter keeps the last reading). `force` skips the throttle (the end of a turn).
 */
async function emitContextUsage(handle, force) {
  if (!handle || typeof handle.getContextUsage !== "function") return;
  if (contextUsageInFlight) {
    if (force) contextUsageAgain = true;
    return;
  }
  const now = Date.now();
  if (!force && now - contextUsageAt < CONTEXT_USAGE_EVERY_MS) return;
  contextUsageInFlight = true;
  contextUsageAt = now;
  try {
    // With a deadline: a query that never answers must not hold the meter forever (the
    // `contextUsageInFlight` would bar all the following ones).
    let timer;
    const usage = await Promise.race([
      handle.getContextUsage({ detail: "summary" }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${CONTEXT_USAGE_TIMEOUT_MS}ms`)), CONTEXT_USAGE_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    // A stream that was swapped midway speaks of the OLD session: its number no longer counts.
    if (!usage || handle !== currentQuery) return;
    emit({
      type: "context_usage",
      // The model's RAW window (200k, 1M) — the same base as /context's "84k/200k".
      usedTokens: usage.totalTokens,
      maxTokens: usage.rawMaxTokens ?? usage.maxTokens,
      ...(typeof usage.model === "string" ? { model: usage.model } : {}),
    });
  } catch (err) {
    trace(`context usage: ${err && err.message ? err.message : String(err)}`);
  } finally {
    contextUsageInFlight = false;
    if (contextUsageAgain) {
      contextUsageAgain = false;
      void emitContextUsage(currentQuery, true);
    }
  }
}

/**
 * Closes the turn in flight, if any, with the `aborted` result it still owes: the front's
 * "Trabalhando…" clears only on a result, and the manager counts turns by results — a turn that
 * ends without one leaves the driver "busy" forever (no idle stop, the in-flight marker kept).
 */
function closeTurnAborted() {
  for (const countedEnd of takeCountedCommandAgentEnds()) emit(countedEnd);
  turnEnded();
  settleCompaction();
  if (!turnActive) return;
  turnActive = false;
  emit({ type: "result", subtype: "aborted", isError: false, sessionId: lastSessionId });
}

/* ----------------------------------------------------- the conversation's compaction */
// One line per compaction: the CLI repeats the "compacting" status while it works, and the screen only
// needs to know that it started and how it ended.
let compacting = false;
// The person sent `/compact`: the next compaction is theirs ("manual"). The CLI's status does not say the
// trigger — only the END's `compact_boundary` does —, and the bar needs the right title from the start.
let compactRequested = false;

function noteCompactRequest(text) {
  if (/^\/compact(?:\s|$)/.test(String(text).trim())) compactRequested = true;
}

function compactionStarted() {
  if (compacting) return;
  compacting = true;
  emit({ type: "compaction", phase: "started", trigger: compactRequested ? "manual" : "auto" });
}

/** Closes the line. A `done` counts even without `started` (the CLI may compact without announcing the status). */
function compactionEnded(frame) {
  if (!compacting && frame.phase === "failed") return;
  compacting = false;
  compactRequested = false;
  emit({ type: "compaction", ...frame });
}

/** The `done` from the CLI's `compact_metadata` — only the numbers that came. */
function compactionDone(meta) {
  const m = meta && typeof meta === "object" ? meta : {};
  const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
  const frame = { phase: "done" };
  if (m.trigger === "manual" || m.trigger === "auto") frame.trigger = m.trigger;
  if (count(m.pre_tokens) !== undefined) frame.preTokens = count(m.pre_tokens);
  if (count(m.post_tokens) !== undefined) frame.postTokens = count(m.post_tokens);
  if (count(m.duration_ms) !== undefined) frame.durationMs = count(m.duration_ms);
  return frame;
}

/** The turn closed with the compaction still open: the bar must not spin forever. */
function settleCompaction() {
  if (compacting) compactionEnded({ phase: "failed", error: "interrompida" });
}

/* --------------------------------- the reserved words (ultrathink / ultracode) */
// Claude Code treats both as KEYWORDS, not as text: `ultrathink` asks for deeper reasoning on the
// turn it appears in, `ultracode` opts that turn into multi-agent orchestration (the Workflow
// tool). The CLI does that part itself — the driver hands it the text verbatim, keywords included.
//
// What the CLI does NOT do is raise the REASONING LEVEL, and that is what the panel promises when
// it paints the word in the composer. So the driver pins the flag-settings layer to `max` effort
// for the turn the keyword arrived in and clears it again when that turn ends. Flag settings are
// session-scoped and never written to any settings file, so nothing here outlives the driver.
//
// The detection mirrors `front/src/features/board/lib/ultraWords.ts` — the SAME rules, because the
// word only gets painted up there when it will be acted on down here. Keep the two in step.

const ULTRA_CLOSERS = { "`": "`", '"': '"', "<": ">", "{": "}", "[": "]", "(": ")", "'": "'" };
const ULTRA_WORDISH = /[\p{L}\p{N}_]/u;

/** The spans of `text` inside a quote, a bracket or a tag — a keyword in there is being quoted. */
function ultraQuotedSpans(text) {
  const spans = [];
  const wordish = (c) => !!c && ULTRA_WORDISH.test(c);
  let opener = null;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (opener) {
      if (opener === "[" && c === "[") { from = i; continue; }
      if (c !== ULTRA_CLOSERS[opener]) continue;
      if (opener === "'" && wordish(text[i + 1])) continue;
      spans.push({ start: from, end: i + 1 });
      opener = null;
    } else if (
      (c === "<" && i + 1 < text.length && /[a-zA-Z/]/.test(text[i + 1])) ||
      (c === "'" && !wordish(text[i - 1])) ||
      (c !== "<" && c !== "'" && c in ULTRA_CLOSERS)
    ) {
      opener = c;
      from = i;
    }
  }
  return spans;
}

/**
 * Where a slash command's NAME ends — 0 when the message is not one.
 *
 * Mirrors `commandNameEnd` in front/src/features/board/lib/ultraWords.ts, and has to keep
 * mirroring it: this detection is the one that ESCALATES the turn, the screen's only paints the word. The old rule
 * discarded the WHOLE message because of its first letter, and a message that opened with
 * `/superpowers:systematic-debugging` and ended in `ultracode` escalated nothing (production,
 * 2026-09-28). What is a command is the FIRST TOKEN; the rest are arguments, which the command expands
 * into the prompt — prose, where the word counts as it would in any sentence.
 */
function ultraCommandNameEnd(text) {
  if (!text.startsWith("/")) return 0;
  const space = text.search(/\s/);
  return space === -1 ? text.length : space;
}

/** Is this keyword being USED in `text`? Case-insensitive; a path, a flag or a quote does not count. */
function hasUltraKeyword(text, keyword) {
  const source = String(text ?? "");
  const nameEnd = ultraCommandNameEnd(source);
  const spans = ultraQuotedSpans(source);
  const wordish = (c) => !!c && ULTRA_WORDISH.test(c);
  for (const m of source.matchAll(new RegExp(`\\b${keyword}\\b`, "gi"))) {
    if (m.index === undefined) continue;
    const start = m.index;
    const end = start + m[0].length;
    if (start < nameEnd) continue; // inside the command's name: it is the name, not the request
    if (spans.some((s) => start >= s.start && start < s.end)) continue;
    const before = source[start - 1];
    const after = source[end];
    if (before === "/" || before === "\\" || before === "-") continue;
    if (after === "/" || after === "\\" || after === "-" || after === "?") continue;
    if (after === "." && wordish(source[end + 1])) continue;
    return true;
  }
  return false;
}

/** What this message asks for, if anything. */
function ultraKeywords(text) {
  const ultrathink = hasUltraKeyword(text, "ultrathink");
  const ultracode = hasUltraKeyword(text, "ultracode");
  return { ultrathink, ultracode, any: ultrathink || ultracode };
}

/**
 * The keys WE pinned in the flag layer, so the give-back clears exactly those and nothing else.
 * `null` while we have pinned nothing. It matters that this is a record and not a boolean: an
 * `ultrathink` turn must not switch off an `ultracode` the session already had.
 */
let ultraRaised = null;

/**
 * Keyword messages received so far, numbered as they ARRIVE, and the one whose raise `ultraRaised`
 * holds. A raise may run later than its message, behind a slow write in the effort queue, so only
 * these numbers say which message a pinned level belongs to (see setCardEffort).
 */
let keywordMessages = 0;
let ultraRaisedFor = 0;

/** How long the first message of a fresh stream waits for the CLI to boot before going anyway. */
const ULTRA_INIT_TIMEOUT_MS = 10_000;

/**
 * How long each write (or read) of the session's level may take. A control request written into a
 * CLI that is not listening never answers, and without a deadline it would hold the effort queue (and
 * the /btw) until the driver died.
 */
const EFFORT_STEP_TIMEOUT_MS = Number(process.env.VIBEHUB_EFFORT_STEP_TIMEOUT_MS) || 4_000;
const EFFORT_STEP_TIMEOUT_ERROR = `the session did not answer within ${EFFORT_STEP_TIMEOUT_MS} ms`;

/** `promise`, or an error saying `reason` once `ms` go by. */
function withDeadline(promise, ms, reason) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(reason)), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Does this stream's CLI answer control requests yet? A stream that has only just been created has no
 * CLI behind it, and a control request written into nothing is lost: this handshake says it listens.
 */
async function sessionReady(handle) {
  if (typeof handle.initializationResult !== "function") return true;
  try {
    await withDeadline(handle.initializationResult(), ULTRA_INIT_TIMEOUT_MS, "the session did not finish starting");
    return true;
  } catch {
    return false;
  }
}

/**
 * Raise the effort for the turn about to start. Best effort in the literal sense: every step is
 * optional and a failure at any of them must NEVER cost the message — an older CLI without
 * `applyFlagSettings`, an account whose plan caps effort below `max`, a session with dynamic
 * workflows switched off (which is what refuses `ultracode`) all fall through to the next weaker
 * attempt and finally to sending the message exactly as it would have gone anyway. `keyword` is the
 * number of the message that asked for it (keywordMessages).
 */
async function raiseUltra(kinds, waitForInit, keyword) {
  const handle = currentQuery;
  if (!handle || typeof handle.applyFlagSettings !== "function") return;
  // A CLI that never answered the handshake still gets the attempt: the message goes either way.
  if (waitForInit) await sessionReady(handle);
  if (currentQuery !== handle) return; // the stream died while we waited
  // Strongest first. `ultracode` is xhigh PLUS standing workflow orchestration, which is exactly
  // what the keyword means; where the session cannot have it, plain `max` effort still answers
  // "o nível de raciocínio máximo".
  const attempts = kinds.ultracode
    ? [{ effortLevel: "max", ultracode: true }, { effortLevel: "max" }, { effortLevel: "xhigh" }]
    : [{ effortLevel: "max" }, { effortLevel: "xhigh" }];
  claimEffortWrite(); // a give-back still reading the account's level must not land over the keyword's
  for (const settings of attempts) {
    try {
      await withDeadline(handle.applyFlagSettings(settings), EFFORT_STEP_TIMEOUT_MS, EFFORT_STEP_TIMEOUT_ERROR);
      ultraRaised = settings;
      ultraRaisedFor = keyword;
      return;
    } catch { /* try the next, weaker one */ }
  }
  // Every attempt refused, with an earlier keyword's level still pinned (this message joined its
  // turn): the turn goes on at that level for THIS message too, the newest one, whose "high effort"
  // the bar now shows — so a switch that takes the level has to say so.
  if (ultraRaised && "effortLevel" in ultraRaised) ultraRaisedFor = keyword;
}

/** Give the effort back at the end of the turn: the keyword was for THAT turn, not for the session. */
async function clearUltra() {
  const raised = ultraRaised;
  if (!raised) return;
  ultraRaised = null;
  const handle = currentQuery;
  if (!handle || typeof handle.applyFlagSettings !== "function") return;
  const isLatestWrite = claimEffortWrite();
  try {
    // `null` clears the key from the flag layer, so whatever the user's own settings say takes
    // over again — this restores a level, it does not impose one. Only the keys this driver
    // actually set are cleared: an `ultrathink` turn never touches `ultracode`.
    // EXCEPT the card's own level: clearing the flag does NOT bring `--effort` back (measured on
    // the real CLI, SDK 0.3.300: --effort low → flag max → flag null left the session on `medium`).
    // So a card that pinned a level gets that level written back instead of a null. And a card
    // with NO level goes back to the ACCOUNT's (restoreAccountEffort): the null alone lands on the
    // model's default, skipping the settings' effortLevel.
    const { effortLevel: _keywordEffort, ...otherKeys } = raised;
    const give = Object.fromEntries(Object.keys(otherKeys).map((key) => [key, null]));
    const givesEffortBack = "effortLevel" in raised;
    if (givesEffortBack && currentEffort) give.effortLevel = currentEffort;
    if (Object.keys(give).length > 0) await withDeadline(handle.applyFlagSettings(give), EFFORT_STEP_TIMEOUT_MS, EFFORT_STEP_TIMEOUT_ERROR);
    if (givesEffortBack && !currentEffort) await withDeadline(restoreAccountEffort(handle, isLatestWrite), EFFORT_STEP_TIMEOUT_MS, EFFORT_STEP_TIMEOUT_ERROR);
  } catch { /* the stream is gone, and a dead stream has no effort to give back */ }
}

/* ------------------------------------------- the card's reasoning level, switched live */

const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * The level a session with no level pinned runs on (`effort_default`), asked of a CLI that started
 * without `--effort`. `getSettings` is not in the SDK's types but is in 0.3.300's Query; an older
 * SDK without it simply announces nothing, and the pill waits for the first reply as before.
 */
async function announceDefaultEffort(handle) {
  const level = await sessionEffort(handle);
  if (level) emit({ type: "effort_default", effort: level });
}

/**
 * Back to the ACCOUNT's level in the live session. `effortLevel: null` alone is not it: the CLI
 * takes it to the MODEL's default and skips the settings files (measured on the real CLI, SDK
 * 0.3.300, 2026-10-29: settings `high` → flag `xhigh` → null = `medium`). So the settings' own
 * level, when there is one, goes back on top — what a fresh start without `--effort` would read.
 *
 * Several trips, so the last write checks it is still the LATEST write (`isLatestWrite`, see
 * claimEffortWrite): past its deadline the queue moved on, and a slow settings read coming back late
 * wrote the account's level over a switch that was already confirmed — the pill on one level, the
 * session on another.
 */
async function restoreAccountEffort(handle, isLatestWrite) {
  await handle.applyFlagSettings({ effortLevel: null });
  if (typeof handle.getSettings !== "function") return;
  const own = (await handle.getSettings())?.effective?.effortLevel;
  if (!EFFORT_LEVELS.has(own)) return;
  if (!isLatestWrite()) {
    trace(`account effort ${own} not written back: a newer write took the session's level`);
    return;
  }
  await handle.applyFlagSettings({ effortLevel: own });
}

/**
 * The card's intelligence was switched in the pill with this driver up (`set_effort`). It used to
 * wait for a restart that only came once the turn ended — and a turn with subagents in the
 * background never ended in time: the session went on in the old level while the pill promised the
 * new one (production, 2026-10-27). Now the level goes into the live stream's flag layer right away,
 * mid-turn included: the CLI reads the effort per request, so the next call to the model already
 * uses it, and the conversation goes on from exactly where it was.
 *
 * `null` is "Usar a inteligência padrão da conta": the same live switch, onto the account's level
 * (restoreAccountEffort). It used to restart the session — killing whatever the turn was doing.
 *
 * From here on currentEffort is this level: a new stream starts on it, and an `ultrathink` turn gives it
 * back at its end. A switch made WHILE an `ultrathink`/`ultracode` turn runs wins over the keyword:
 * it is the newer choice, and holding `max` until the turn ended left the pill saying one level with
 * the session on another. Once the session took it, the level leaves `ultraRaised`, so the give-back
 * clears only `ultracode`.
 *
 * Answers what goes into the `effort_ack`: `{ effort }` = the level the session says the next call
 * uses (absent when nobody knows), `{ error }` = it was not applied, and nothing changed here: currentEffort
 * only takes the level on the paths that applied it. `switching.abandoned` = its start deadline
 * already answered for it (queueEffortSwitch); `switching.writing` = past that point, it finishes.
 */
async function setCardEffort(level, switching) {
  if (level !== null && !EFFORT_LEVELS.has(level)) return { error: `unknown effort level: ${level}` };
  if (switching.abandoned) return { error: EFFORT_SWITCH_START_ERROR };
  const handle = currentQuery;
  // No stream: the next one starts with `effort: currentEffort` (baseOptions), so the switch holds.
  const nextStreamTakesIt = () => {
    currentEffort = level;
    return { effort: currentEffort ?? undefined };
  };
  // The stream went away while the switch waited on its CLI (a rewind, a new sign-in, the CLI
  // exiting). With none in its place, the next one takes the level. One that took its place in the
  // meantime was born on the OLD level, read outside this queue: the switch never reached it, so it
  // is answered as not applied and the back falls back to restarting on the card's level (review of
  // PR #259, f11: it was confirmed, "já valendo" with the session on the old level).
  const streamChanged = () =>
    currentQuery === null ? nextStreamTakesIt() : { error: "a new session started during the switch, on the previous level" };
  if (!handle || typeof handle.applyFlagSettings !== "function") return nextStreamTakesIt();
  const ready = await sessionReady(handle);
  // Already answered as not applied: it touches nothing from here, the level kept for a next stream
  // included.
  if (switching.abandoned) return { error: EFFORT_SWITCH_START_ERROR };
  if (currentQuery !== handle) return streamChanged();
  // Written into a CLI that is not listening, the switch would be lost and the session would stay
  // on the `--effort` it was born with.
  if (!ready) return { error: "the session has not finished starting" };
  const isLatestWrite = claimEffortWrite();
  switching.writing = true;
  try {
    const effortWrite = level === null ? restoreAccountEffort(handle, isLatestWrite) : handle.applyFlagSettings({ effortLevel: level });
    await withDeadline(effortWrite, EFFORT_STEP_TIMEOUT_MS, EFFORT_STEP_TIMEOUT_ERROR);
  } catch (err) {
    if (currentQuery !== handle) return streamChanged();
    const reason = err && err.message ? err.message : String(err);
    trace(`could not apply effort ${level ?? "default"} to the live session: ${reason}`);
    return { error: reason };
  }
  if (currentQuery !== handle) return streamChanged();
  currentEffort = level;
  if (ultraRaised && "effortLevel" in ultraRaised) {
    const { effortLevel: _keywordEffort, ...keywordRest } = ultraRaised;
    ultraRaised = Object.keys(keywordRest).length > 0 ? keywordRest : null;
    // The chat's bar says "high effort" for the newest keyword message; only the driver knows whether
    // the switch came before or after the keyword, so it is the driver that tells the bar the keyword
    // lost its level. Only when the level replaced IS the newest message's: an older one still pinned
    // (its give-back queued behind this switch) belongs to a turn the bar no longer shows, and the
    // newer message's raise is still to come, behind this switch (review do PR #259, f12: the notice
    // switched off the bar of a message that ran on `max` right after).
    if (ultraRaisedFor === keywordMessages) emit({ type: "keyword_effort_replaced" });
  }
  return { effort: (await sessionEffort(handle)) ?? currentEffort ?? undefined };
}

/**
 * The level the next call to the model will use, as the session ITSELF says (`getSettings`, untyped
 * in SDK 0.3.300). Undefined when it does not say: an SDK without the query, or a query that failed
 * or ran out of time.
 */
async function sessionEffort(handle) {
  if (typeof handle.getSettings !== "function") return undefined;
  try {
    const level = (await withDeadline(handle.getSettings(), EFFORT_STEP_TIMEOUT_MS, EFFORT_STEP_TIMEOUT_ERROR))?.applied?.effort;
    return EFFORT_LEVELS.has(level) ? level : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ONE WRITER of the session's level. Three things write it: the ultrathink raise at the start of
 * a turn, its give-back at the end, and the switch in the pill. The give-back and the way back to the
 * account's level take several trips to the CLI, and a write from outside landing between them was
 * undone by the last trip (the pill saying one level, the session on another). Here they go one at a
 * time, in arrival order, and every trip to the CLI has a deadline, so none holds the ones behind it.
 *
 * With the queue empty the task starts RIGHT AWAY, synchronously up to its first await: the
 * ultrathink of a live stream writes its control request before the message is pushed.
 *
 * A deadline frees the queue but cannot stop a trip already sent: see claimEffortWrite.
 */
let effortWrites = Promise.resolve();
let effortWritesPending = 0;
function inEffortQueue(task) {
  const run = effortWritesPending === 0 ? task() : effortWrites.then(() => task());
  effortWritesPending += 1;
  effortWrites = run
    .catch((err) => { trace(`effort write failed: ${err && err.message ? err.message : String(err)}`); })
    .finally(() => { effortWritesPending -= 1; });
  return run;
}

/**
 * A deadline frees the queue but cannot stop a trip already sent, and the way back to the account's
 * level reads the settings BEFORE its last write. So every write claims the session's level as it
 * starts, and a write that comes after an await only goes out while its claim is still the latest.
 * Only WRITES claim: a /btw read, a switch refused or abandoned before writing and a give-back with
 * nothing to give left the level as it was, and the write they overtook still has the last word —
 * counting them skipped the account's level in silence (review do PR #259, f10).
 */
let effortWriteClaims = 0;
function claimEffortWrite() {
  const claim = ++effortWriteClaims;
  return () => claim === effortWriteClaims;
}

/**
 * How long a pill switch may wait, from its arrival, for its turn in the queue and for the CLI to
 * boot. The back gives up on an answer after a fixed time (EFFORT_ACK_TIMEOUT_MS in manager.ts) and
 * goes the restart way; a switch stuck behind a slow write used to be applied seconds after that,
 * a level nobody was told about. Past this deadline the switch is answered as not applied, and it
 * never writes afterwards. Once writing started it finishes on its own trips' deadlines.
 */
const EFFORT_SWITCH_START_DEADLINE_MS = Number(process.env.VIBEHUB_EFFORT_SWITCH_START_DEADLINE_MS) || 12_000;
const EFFORT_SWITCH_START_ERROR = `the switch did not start within ${EFFORT_SWITCH_START_DEADLINE_MS} ms`;

/**
 * The pill's switch, ANSWERED (`effort_ack`) exactly once: with the level the session says it will
 * use, or with the error of whoever refused it — at the latest by its start deadline. The back only
 * says "já valendo" holding this answer.
 */
function queueEffortSwitch(id, level) {
  const switching = { abandoned: false, writing: false };
  let answered = false;
  const answer = (outcome) => {
    if (answered) return;
    answered = true;
    emit({ type: "effort_ack", id, ...outcome });
  };
  const startDeadline = setTimeout(() => {
    if (switching.writing) return;
    switching.abandoned = true;
    answer({ error: EFFORT_SWITCH_START_ERROR });
  }, EFFORT_SWITCH_START_DEADLINE_MS);
  inEffortQueue(() => setCardEffort(level, switching))
    .catch((err) => ({ error: err && err.message ? err.message : String(err) }))
    .then((outcome) => {
      clearTimeout(startDeadline);
      answer(outcome);
    })
    .catch((err) => { trace(`effort switch failed: ${err && err.message ? err.message : String(err)}`); });
}

function sendUser(text) {
  const ultra = ultraKeywords(text);
  const cliMessage = userMessage(routeCodeReviewCommand(text, ALLOW_BUILTIN_CODE_REVIEW));
  const fresh = !channel;
  if (fresh) {
    // The catalog's throwaway query (if it is still up) has no reason to exist any more —
    // and leaving it alive would spend a whole CLI next to the one that is really going to answer.
    if (warmChannel) warmChannel.end();
    if (warmAbort) warmAbort.abort();
    channel = makeChannel();
    void runStream();
  }
  const myChannel = channel;
  const absorbed = turnActive;
  turnActive = true;
  // Where a rewind of THIS message would land, captured now: the tip of the last finished answer.
  // A message that JOINS a turn already running shares that turn's fork point, and arms the guard
  // — from here on a rewind would take it down with the message being edited.
  if (absorbed) absorbedSinceFork = true;
  else { forkPoint = lastAssistantUuid; forkText = text; absorbedSinceFork = false; }
  if (!ultra.any) {
    myChannel.push(cliMessage);
  } else if (!fresh) {
    // A live CLI: with the effort queue empty (the usual case) the raise starts right away and its
    // control frame is written before the push below, so the effort is pinned by the time the
    // message reaches the model. With a write in flight (a switch, the previous turn's give-back) the
    // raise waits its turn and may land with the turn already under way: a deliberate trade.
    // Holding the push for it would let the NEXT message, pushed at once, overtake this one. The
    // wait is bounded by the deadlines of whatever is ahead in the queue, and the keyword's level
    // holds from when the raise lands, unless a later switch in the pill replaces it.
    const keyword = ++keywordMessages;
    void inEffortQueue(() => raiseUltra(ultra, false, keyword));
    myChannel.push(cliMessage);
  } else {
    // The FIRST message of a fresh stream has to wait for the CLI to exist. The push moves into
    // the continuation — `finally`, so no failure up there can ever swallow the message.
    const keyword = ++keywordMessages;
    void (async () => {
      try {
        await inEffortQueue(() => raiseUltra(ultra, true, keyword));
      } finally {
        myChannel.push(cliMessage);
      }
    })();
  }
  // Tell the SURVIVING side what happened to this send: absorbed = it folds into the turn already
  // running (or coalesces with a queued one) and will NOT produce its own result — the manager
  // takes back this send's +1 on its turn count, and the front labels the bubble ("entrou no
  // turno em andamento"). Emitted AFTER the push so a result racing past can never precede it.
  if (absorbed) emit({ type: "turn_absorbed" });
}

/** The current turn ended (result or dead stream): no tool keeps running, and whoever was waiting is released. */
function turnEnded() {
  toolsInFlight.clear();
  const waiters = turnEndWaiters;
  turnEndWaiters = [];
  for (const resolve of waiters) resolve();
}

/** How long "Enviar agora" waits for the interrupted turn to close before sending the message anyway. */
const SEND_NOW_TIMEOUT_MS = 10_000;

/**
 * The queue's "ENVIAR AGORA". With a main-agent tool running, pushing the message is not enough:
 * the CLI only reads it when the tool returns — and a stuck vibehub_deliver left the person talking
 * to themselves for 24 min. So it interrupts (what the terminal's Esc does), waits for the interrupted turn to
 * close and sends the message as a NEW turn, with its own result. With no tool running the model reads
 * the message on the next step, in seconds: it folds into the turn like any other, cutting nothing.
 * The wait's cap never holds the message: once it expires, it goes the normal way.
 */
async function sendUserNow(text) {
  if (turnActive && toolsInFlight.size > 0 && currentQuery && typeof currentQuery.interrupt === "function") {
    const closed = new Promise((resolve) => { turnEndWaiters.push(resolve); });
    // A pending question or permission belongs to the turn being cut.
    denyPendingPermissions();
    for (const id of [...pendingQuestions.keys()]) resolveQuestion(id, null);
    currentQuery.interrupt().catch(() => { /* a turn that has already ended is not interrupted — and that is fine */ });
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, SEND_NOW_TIMEOUT_MS))]);
  }
  sendUser(text);
}

/** How long the teardown waits for the CLI to acknowledge an interrupt before closing the channel anyway. */
const INTERRUPT_TIMEOUT_MS = 3_000;

/**
 * Stops the live stream so the next one can resume somewhere else. Interrupts a running turn,
 * closes the prompt channel and waits for `runStream` to let go of the query — without that wait
 * the new stream would race the old one onto the same session.
 */
async function endStream() {
  const dying = currentQuery;
  const ch = channel;
  if (!dying) return;
  // Claimed BEFORE the first thing that can kill it: whatever this stream throws from here on is
  // the teardown talking, not a problem the person needs to read about.
  closingQuery = dying;
  // A turn parked on a permission card is being killed: deny it first, like the stop button does.
  // The CLI answers the interrupt only after the hook it is waiting on returns, so without this
  // the edit (and every message queued behind it) waited for the 5-minute permission timeout.
  denyPendingPermissions();
  try {
    if (typeof dying.interrupt === "function") {
      // Bounded: an interrupt the CLI never answers must not hold the teardown — the channel is
      // closed below and the wait for the stream to let go has its own ceiling anyway.
      await Promise.race([
        dying.interrupt(),
        new Promise((resolve) => setTimeout(resolve, INTERRUPT_TIMEOUT_MS)),
      ]);
    }
  } catch { /* a turn that was not running cannot be interrupted, and that is fine */ }
  if (ch) ch.end();
  for (let i = 0; i < 120 && currentQuery === dying; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (currentQuery === dying) {
    // GAVE UP waiting: the stream outlived the teardown, and from here the rewind proceeds alongside
    // it. It is DISOWNED now — `runStream` only drains what it still says — so the turn it carried
    // is closed here, with the result the manager is owed (its own late result would no longer
    // count). The quiet claim is released with the wait: a stream still alive after we stopped
    // owning its death may yet hit a REAL failure, and that one has to reach the person.
    currentQuery = null;
    ultraRaised = null; // pinned in that CLI's flag layer, which is no longer ours to give back
    closeTurnAborted();
    // Its background tasks also stop being ours: whatever it still announces is only
    // drained (including the `[]` from when they end), and its `finally` may never run — a
    // hanging process left the strip lit and the driver "busy" forever.
    if (backgroundTasksOwner === dying) announceBackgroundTasks([], null);
    if (closingQuery === dying) closingQuery = null;
    trace("stream did not let go within the teardown window — disowned, its errors are news again");
  }
  if (channel === ch) channel = null;
}

/**
 * EDIT = REWIND. Takes the conversation back to just before the message being edited and sends the
 * corrected one in its place, so the model never saw the original — the behaviour of every chat
 * the user has ever used.
 *
 * `fallback` is the same edit written as a SUPERSEDE (the manager builds it): the text used when a
 * rewind is not safe, which keeps this operation total — an edit ALWAYS reaches the model, as one
 * or as the other. The `rewound` event says which happened, because the screen has to agree with
 * the model about what is still in the conversation.
 */
/**
 * Reconnects the conversation at the file's REAL END, when it moved outside (see `staleView`).
 *
 * Knocking down the stream is all it takes: without `pendingResumeAt`, the next `runStream` opens with
 * `resume: lastSessionId` and the CLI resumes from the end of the transcript — which already includes what the terminal
 * wrote. The in-memory fork point dies with it: it points to a timeline that is no longer
 * the current one, and using it would rewind to the wrong place.
 *
 * One of OUR turns in flight outranks the mark: it IS the end of the conversation, and knocking it down would lose the
 * answer being written. The mark stays for the next send. If the teardown fails, the mark
 * ALSO stays — reconnecting on the next one is better than going on thinking it already reconnected.
 */
async function reanchorIfStale() {
  if (!staleView || turnActive) return;
  if (!currentQuery) { staleView = false; return; } // no open stream: the next stream is already born from the end of the file
  try {
    await endStream();
  } catch {
    return; // the old stream survived — try again on the next send
  }
  staleView = false;
  forkPoint = null;
  forkText = null;
  absorbedSinceFork = false;
}

/* ------------------------------------------------------------- auth */

/**
 * WHICH SIGN-IN the next CLI uses — the same rule as `oauthTokenGuard` (accounts/profiles.ts), which
 * the spawn command applies once at boot: the profile's `.oauth-token` (setup-token) is used UNLESS a
 * `.credentials.json` NEWER than it carries a refresh token (a `/login` made after the token).
 *
 * The spawn command decides only once, and the CLI process keeps the environment it was born with —
 * so a login made while the driver ran was ignored until someone clicked "Reiniciar" (production,
 * 2026-10-19: the person logged in again and the chat kept answering "OAuth token revoked"). The
 * driver re-reads the profile itself: before every stream (here) and before every send
 * (`reauthIfChanged`). PURE: the file facts come in, the decision comes out.
 */
function decideAuth({ token, tokenMtimeMs, credsMtimeMs, credsHasRefresh }) {
  if (!token) return { token: null };
  if (credsMtimeMs !== null && credsMtimeMs > tokenMtimeMs && credsHasRefresh) return { token: null };
  return { token };
}

/** The profile this driver signs in from: CLAUDE_CONFIG_DIR, or the default one. */
function profileDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** Reads the two files that decide the sign-in. Never throws: a missing file is a missing file. */
function readAuthFacts() {
  const dir = profileDir();
  let token = null;
  let tokenMtimeMs = 0;
  let credsMtimeMs = null;
  let credsHasRefresh = false;
  try {
    const file = join(dir, ".oauth-token");
    token = readFileSync(file, "utf8").trim() || null;
    tokenMtimeMs = statSync(file).mtimeMs;
  } catch { token = null; }
  try {
    const file = join(dir, ".credentials.json");
    credsMtimeMs = statSync(file).mtimeMs;
    const oauth = JSON.parse(readFileSync(file, "utf8")).claudeAiOauth;
    credsHasRefresh = !!(oauth && typeof oauth.refreshToken === "string" && oauth.refreshToken !== "");
  } catch { /* no login file, or one that cannot be read: it cannot win */ }
  return { token, tokenMtimeMs, credsMtimeMs, credsHasRefresh };
}

/**
 * Sets (or clears) CLAUDE_CODE_OAUTH_TOKEN for the NEXT CLI, and returns the fingerprint of the
 * sign-in it chose — what `reauthIfChanged` compares. The fingerprint carries the login file's age
 * too: a new `/login` (another account, or the same one again) is a different sign-in even when the
 * decision is "login" both times. Neither value is ever logged or emitted.
 */
function applyAuth() {
  const facts = readAuthFacts();
  const { token } = decideAuth(facts);
  if (token) process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
  else delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  return authFingerprint(facts, token);
}

function authFingerprint(facts, token) {
  return token ? `token:${facts.tokenMtimeMs}:${token.length}:${token.slice(-6)}` : `login:${facts.credsMtimeMs ?? "none"}`;
}

/** The sign-in the OPEN stream's CLI was born with (null = no stream yet). */
let streamAuth = null;

// eslint-disable-next-line no-restricted-syntax -- live state of the open CLI: set when its sign-in is refused, reset by runStream for each new CLI
let streamSignInRefused = false;

/**
 * A SIGN-IN CHANGED since the open stream started (someone logged in, or saved a new token): the
 * stream is closed so this send opens a fresh CLI on the new sign-in — resuming the SAME session, so
 * the conversation does not notice. The background "Reiniciar" the person used to have to click.
 *
 * Never with a turn in flight (killing it would lose the work; the message joins it as always) nor
 * with background tasks running (they die with the CLI) — the next send checks again. The exception is
 * a CLI whose login already FAILED: its tasks cannot reach the API either, and keeping it alive for them
 * pinned the card to the dead login after the person logged in again (production, 2026-11-17).
 */
async function reauthIfChanged() {
  if (!currentQuery || turnActive) return;
  if (backgroundTasksOwner !== null && !streamSignInRefused) return;
  const facts = readAuthFacts();
  if (authFingerprint(facts, decideAuth(facts).token) === streamAuth) return;
  try {
    await endStream();
  } catch {
    return; // the old stream survived — the next send tries again
  }
  trace("the profile's sign-in changed — the next message opens a new CLI on it");
}

async function rewindAndSend(text, fallback, original, releaseQuestions = () => {}, first = false) {
  const supersede = (reason) => {
    emit({ type: "rewound", ok: false, reason });
    sendUser(typeof fallback === "string" && fallback !== "" ? fallback : text);
    releaseQuestions(); // same order as a plain send: the words are in, THEN the cards let go
  };
  // The DISK knows where any message of the live branch forks — after a restart, and for a message
  // that is not the last. Whatever sat below it (an absorbed send included) is cut on the screen
  // too, which is exactly what editing a message above it means. Only when the disk has no answer
  // does the in-memory point decide — and only for the message it belongs to (the last one sent).
  // Decided BEFORE any teardown: an edit that ends as a supersede keeps the live CLI, as it always
  // did. (The front sends an edit only after the interrupted turn reported its end, so the
  // transcript already holds the message being edited.)
  //
  // The FIRST message of the conversation needs no search at all: nothing before it is kept, so the
  // answer is always "start over". Searching by words was the bug — a message re-sent after an error
  // has the same words, the newest copy matched, and editing the first message rewound to the
  // second (production, 2026-10-19).
  const disk = first
    ? { found: true, uuid: null }
    : lastSessionId ? forkPointFromTranscript(await readSessionTranscript(lastSessionId), original) : { found: false };
  if (disk.absent) {
    // The model never read the original: there is nothing to correct and nothing to rewind. The
    // edit is simply the message — the CLEAN words, as a normal turn (the supersede wrapper would
    // tell the model to "disregard" a message it has never seen).
    emit({ type: "rewound", ok: false, reason: "not-delivered" });
    sendUser(text);
    releaseQuestions();
    return;
  }
  let at;
  if (disk.found) {
    at = disk.uuid;
  } else {
    const decision = rewindDecision(lastSessionId, forkPoint, absorbedSinceFork, foldText(original) === foldText(forkText));
    if (!decision.rewind) {
      supersede(decision.reason);
      return;
    }
    at = forkPoint;
  }
  // A turn parked on a question card is about to be killed by the teardown — let the card go first,
  // or the interrupt could wait on a callback nobody will ever answer.
  releaseQuestions();
  try {
    await endStream();
  } catch {
    // Tearing the old stream down failed — but the edit is a MESSAGE, and a message that does not
    // arrive is the worst outcome available. Give up on the rewind, keep the words.
    supersede("no-fork-point");
    return;
  }
  if (at === null) {
    // The very first message was edited: there is nothing before it to keep, so the conversation
    // starts over as a new session.
    lastSessionId = null;
    pendingResumeAt = null;
  } else {
    pendingResumeAt = at;
  }
  // The rewind erases what came after this point, so nothing is absorbed into it any more and the
  // next answer becomes the new fork point.
  forkPoint = null;
  forkText = null;
  absorbedSinceFork = false;
  lastAssistantUuid = at;
  // `originalText` tells the screen WHICH message this rewind cut back to (the newest row with those
  // words) — a supersede-edited row further down must not be mistaken for it.
  emit(at === null
    ? { type: "rewound", ok: true, originalText: original }
    : { type: "rewound", ok: true, uuid: at, originalText: original });
  sendUser(text);
}

/**
 * Runs a user/edit control IN ORDER behind a rewind still in flight. A rewind awaits (the transcript
 * read, the stream teardown); a message landing in that window would open a stream of its own at
 * the old tip and the edit would fold into it — no rewind for the model, a stale `pendingResumeAt`
 * for the next stream. With no rewind running, `fn` runs right now, synchronously, as always.
 */
let rewindInFlight = null;
function serialized(fn) {
  const run = rewindInFlight ? rewindInFlight.then(fn) : fn();
  if (!run || typeof run.then !== "function") return;
  const tracked = Promise.resolve(run).catch(() => { /* rewindAndSend never throws; a chain must not die */ });
  rewindInFlight = tracked;
  void tracked.then(() => { if (rewindInFlight === tracked) rewindInFlight = null; });
}

/* ------------------------------------------------------------- stdin */

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let control;
  try {
    control = JSON.parse(trimmed);
  } catch {
    emit({ type: "error", message: "driver received a non-JSON control line" });
    return;
  }
  if (control && control.type === "user" && typeof control.text === "string") {
    // ORDER MATTERS: the message enters the stream BEFORE the card is released. Releasing first
    // frees the turn, which may go on and answer the question without ever having seen the new message —
    // exactly the opposite of what the person asked for by writing. And BEFORE both things, reconnect at the
    // file's real end: a message sent from a stale point orphans what the terminal wrote.
    serialized(async () => {
      await reanchorIfStale();
      await reauthIfChanged();
      noteCompactRequest(control.text);
      if (control.now === true) await sendUserNow(control.text);
      else sendUser(control.text);
      // The late answer to an already closed card (the back marks it) does not take the next question along.
      if (control.keepQuestions !== true) supersedePendingQuestions();
    });
    return;
  }
  if (control && control.type === "edit_user" && typeof control.text === "string") {
    // Same ORDER as a plain user message: the message is on its way before the pending question
    // cards are released, so a turn parked on a question never answers without having read it.
    // rewindAndSend releases them itself, at the right moment of whichever path it takes.
    // Reconnect BEFORE deciding: a supersede written on the old stream orphans the terminal's turn
    // again, and the in-memory point the decision would consult belongs to an expired timeline.
    serialized(async () => {
      await reanchorIfStale();
      await reauthIfChanged();
      await rewindAndSend(control.text, control.fallback, control.original, supersedePendingQuestions, control.first === true);
    });
    return;
  }
  if (control && control.type === "btw" && typeof control.id === "string" && typeof control.question === "string") {
    // OUTSIDE the `serialized` queue: the side question waits for nothing and holds nothing.
    queueBtw(control.id, control.question);
    return;
  }
  if (control && control.type === "set_effort" && typeof control.id === "string" && (typeof control.effort === "string" || control.effort === null)) {
    // OUTSIDE the `serialized` queue: the switch applies to the turn already running, it does not wait for it.
    queueEffortSwitch(control.id, control.effort);
    return;
  }
  if (control && control.type === "reanchor") {
    // The back saw the transcript move outside the chat (the Terminal tab's mirror). It only marks — see `staleView`.
    staleView = true;
    return;
  }
  if (control && control.type === "permission_decision" && typeof control.id === "string") {
    if (!resolvePermission(control.id, control.allow === true)) {
      emit({ type: "error", message: `no pending permission request with id ${control.id}` });
    }
    return;
  }
  if (control && control.type === "question_answer" && typeof control.id === "string" && Array.isArray(control.answers)) {
    if (!resolveQuestion(control.id, control.answers, Array.isArray(control.forModel) ? control.forModel : undefined)) {
      emit({ type: "error", message: `no pending question with id ${control.id}` });
    }
    return;
  }
  if (control && control.type === "interrupt") {
    // Deny anything still waiting for a click (the turn it belongs to is being killed), then
    // interrupt the SDK. With streaming input every send is already IN the CLI (no driver-side
    // queue): the interrupt aborts the running turn; a send still queued CLI-side (pushed in the
    // last instant, not yet folded in) can survive it and run as its own turn — its result is one
    // more `result` frame, which the manager's floor-at-zero accounting absorbs.
    denyPendingPermissions();
    for (const id of [...pendingQuestions.keys()]) resolveQuestion(id, null);
    if (currentQuery && typeof currentQuery.interrupt === "function") {
      currentQuery.interrupt().catch((err) => {
        emit({ type: "error", message: "interrupt failed: " + (err && err.message ? err.message : String(err)) });
      });
    }
    return;
  }
});
rl.on("close", () => process.exit(0));

emit({ type: "ready", resume: INITIAL_RESUME });

// The "/" menu does not wait for the first message: as soon as the driver is up, it asks the CLI
// which commands this session has. It never blocks the boot — if it fails, the chat goes on without a menu until the
// first `init`, which is exactly the old behaviour.
void warmCatalog();
