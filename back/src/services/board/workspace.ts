import { spawn } from "node:child_process";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  hostExecutor, shQuote, assertSafeRemotePath, HostExecError, containerScriptCommand,
} from "../../runtime/host.js";
import { config } from "../../config/env.js";
import { runnerSettingsJson, statusUrl } from "../../runtime/runner.js";
import { gitAuthHeaderFor, tokenFor } from "../github/client.js";
import { resolveIdentity, type EffectiveIdentity } from "../github/identity.js";
import { assertGitName, assertGitEmail } from "../../auth/userGit.js";
import type { PublicUser } from "../../auth/users.js";
import { guestLinkService } from "../../auth/guestLink.service.js";
import { identityPersonService } from "../github/identityPerson.service.js";
import {
  getCard, getCardWithProject, getProject, applyOpenTerminal, markPrepared, pauseCard as registryPauseCard,
  listGithubConnections,
  hibernateCard as registryHibernateCard,
  listAllCards, markCardActivity, assertBranchName, assertSessionId, effectiveAccountSlug, modelPin, isValidEffort, hasLiveSession,
  markRestartPending, cardRegistry,
  type Card, type CardStatus, type Project, type RestartReason,
} from "./registry.js";
import { getSettings } from "../settings/settings.js";
import { CLAUDE_PROFILES_DIR, DEFAULT_CLAUDE_DIR, DEFAULT_CLAUDE_JSON, accountConfigDir, profileDirFor, oauthTokenGuard } from "../accounts/profiles.js";
import { firstRunSeedCommand } from "../accounts/firstRun.js";
import { carryTranscriptsCommand } from "../accounts/carryTranscripts.js";
import { resolveAccountToken, writeTokenLines, writeGhTokenLines, removeGhTokenLines } from "../accounts/token.js";
import {
  CARD_CREDENTIAL_KEY, cardCredentialHelper, cardGitConfigPath, cardGitEnv, installGhWrapperLines,
  writeCardGitConfigLines,
} from "../github/runnerIdentity.js";
import { cardBrowserPorts, cardCdpEndpoint } from "../browser/ports.js";
import { claudeProjectsDirName } from "../import/import.js";
import { mcpInjectLines, resolveMcpInjections, type McpInjection } from "../mcp/mcp.js";
import { pluginInstallLines, enabledPlugins } from "../plugins/plugins.js";
import { autoCompactExport } from "../../runtime/autoCompact.js";
import {
  brainInjectLines, resolveBrainText, projectBrainWriteLines, resolveProjectBrainText, brainService,
  PROJECT_BRAIN_FILE,
} from "../brain/brain.js";
import { logger } from "../../utils/logger.js";
import { testWorkerTmuxArgs } from "../../runtime/testWorkers.js";
import { installNodeWrapperLines } from "../../runtime/testQueue.script.js";
import { CARD_ID_RE } from "./cardId.js";
import { killCardProcessLines } from "./cardProcess.script.js";
import { CREATE_CARD_TMPDIR, cardTmpDir, cardTmpEnv } from "./cardTmp.js";
import { applyLiveEffort, cardDriverActivity } from "./agentState.js";
import { recordMessage } from "../events/cardEvents.js";

export { CLAUDE_PROFILES_DIR, DEFAULT_CLAUDE_DIR, accountConfigDir };

/**
 * A CARD'S WORKSPACE inside the runner: the repository clone, the card's own git worktree, and the
 * tmux session with Claude Code running in it.
 *
 * SECURITY INVARIANT: NOTHING the user typed reaches a shell raw. Every value that enters a script
 * is DERIVED or validated in the backend (worktreeSlug / tmuxSession come from the board, the branch
 * is validated, the repo directory is extracted from a validated clone URL) and is shell-quoted on
 * top of that.
 *
 * GITHUB CREDENTIAL (private repositories): EPHEMERAL. The token travels INSIDE the script over
 * STDIN (never argv, which is world-readable in `ps`) as an http header, applied per-command through
 * `GIT_CONFIG_*` on the clone/fetch processes only. The remote URL stays CLEAN: no credential is
 * ever persisted in `/work/<repo>/.git/config`, which any process in the container can read —
 * including the resident Claude Code agent, which processes untrusted repository content and has
 * network egress.
 *
 * ONE RUNNER: the original panel resolved a runner app per server and threaded a server IP through
 * every call. vibehub has exactly one runner (`config.runner.container`) reached through one host
 * executor, so the IP parameter and the per-server lookup are gone.
 */

/** Heredoc delimiters — reserved words, never derived from user input. */
const OPEN_DELIM = "VIBEHUB_OPEN";

/**
 * How long a card's OPEN script may run: cloning a big repository takes minutes (the rest of the
 * script is fast). ONE number for both clocks — the Node one (runScript) and the one the script
 * carries INTO the container (containerScriptCommand), because only the latter really stops a clone
 * before the provisioning lock lets the next open in.
 */
const OPEN_TIMEOUT_MS = 600_000;

export interface SessionCommandOpts {
  /** true = the card HAS had a session before (openedAt): resume the last conversation (`claude -c`). */
  resume?: boolean;
  /** IMPORTED session (validated uuid): try `claude --resume <id>` first. */
  resumeSessionId?: string;
  /**
   * Directory of the session's EFFECTIVE profile (/root/.claude or the account's) — where the
   * long-lived token's `.oauth-token` lives. Absent = /root/.claude.
   */
  profileDir?: string;
  /**
   * The card's Claude model (one of CLAUDE_MODELS, or a versioned id an older vibehub pinned): when
   * VALID, Claude starts with `--model <alias>`. Absent/invalid = the account default (no flag at all).
   * Checked against the whitelist (modelPin) — raw input never reaches the shell.
   */
  model?: string;
  /** The card's reasoning level (one of CLAUDE_EFFORTS): `--effort <level>`. Same whitelist rule. */
  effort?: string;
  mcpDenyRules?: readonly string[];
}

const MCP_DENY_RULE_RE = /^mcp__[A-Za-z0-9_-]{2,40}__\*$/;

export function assertMcpDenyRules(rules: readonly string[] | undefined): readonly string[] {
  const invalid = (rules ?? []).filter((rule) => !MCP_DENY_RULE_RE.test(rule));
  if (invalid.length > 0) throw new Error(`invalid MCP deny rule: '${invalid[0]}'`);
  return rules ?? [];
}

/**
 * The command a card's tmux session runs (a string executed by tmux's `sh -c`, so the token prefix
 * runs in the session's SHELL, not in tmux's argv).
 *
 * Conditional prefix: if the profile holds an `.oauth-token` (long-lived token from
 * `claude setup-token`), export CLAUDE_CODE_OAUTH_TOKEN read FROM THE FILE — Claude then starts
 * already logged in, no `/login`. With no file nothing changes (the profile's normal login), and a
 * `/login` NEWER than the token wins over it (see `oauthTokenGuard`).
 *
 * Then the FIRST-RUN seed (see accounts/firstRun.ts): the profile's `.claude.json` gets
 * `hasCompletedOnboarding` and the worktree's trust, so a card never opens on the setup wizard or on
 * the trust dialog. Idempotent, and never fatal.
 *
 * Then Claude itself: `resumeSessionId` (imported session) → `claude --resume <id> || claude -c ||
 * claude`; else `resume` (the card already had a session: pause, runner restart) → `claude -c ||
 * claude` — the transcript survives in the profile (CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1); else
 * plain `claude`.
 *
 * The trailing `exec bash` is deliberate: when Claude exits the pane must keep a shell instead of
 * dying. It used to be a bare `bash`, and quitting Claude took the tmux window down with it.
 * PURE.
 */
export function sessionCommand(opts: SessionCommandOpts | boolean): string {
  const o: SessionCommandOpts = typeof opts === "boolean" ? { resume: opts } : opts;
  const profileDir = o.profileDir ?? DEFAULT_CLAUDE_DIR;
  assertSafeRemotePath(profileDir);
  // IS_SANDBOX=1: the runner is root inside an isolated container; without it Claude refuses to run
  // without permission prompts ("cannot be used with root"). Belt for runners provisioned before the
  // container environment carried the flag.
  // NO `GH_TOKEN` here, on purpose: a token exported when the session is born is frozen there, and
  // after the next change of author it pushed and opened PRs as the PREVIOUS person, silently. The
  // card's git and gh read the card's token FILE on every call instead (github/runnerIdentity.ts).
  const guard =
    CREATE_CARD_TMPDIR +
    `export IS_SANDBOX=1; ` +
    autoCompactExport() +
    oauthTokenGuard(profileDir) +
    // Claude's first-run walls (setup wizard + trust dialog) taken down for THIS profile and THIS
    // worktree. It lives in the session command — not in the open script — because the websocket's
    // attach-or-create also creates sessions, and a card born that way used to land on the wizard.
    // `$PWD` is the session's cwd (tmux new-session -c <worktree>), resolved when the line runs.
    `${firstRunSeedCommand(profileDir, '"$PWD"')}; ` +
    // The card's conversation, wherever it was written: an account switch restarts Claude on a
    // profile that never saw it, and `claude -c` would open on nothing (see carryTranscripts.ts).
    `${carryTranscriptsCommand(profileDir, '"$PWD"')}; `;
  // The pin is a COMMAND-LINE flag, not `ANTHROPIC_DEFAULT_MODEL`: that variable is only the default
  // for when nothing else says anything, and the profile's own settings.json (`"model"`, written by
  // any `/model` typed in ANY card sharing that account profile) beat it — a card pinned to Opus
  // would boot on whatever the last `/model` left behind. `--model` wins over both. Only when the id
  // is VALID (CLAUDE_MODELS whitelist): safe charset, never raw input. `--effort` rides along under
  // the same rule.
  const pin = modelPin(o.model);
  const denyRules = assertMcpDenyRules(o.mcpDenyRules);
  // external: `--disallowedTools` takes space-separated rules and `mcp__<server>__*` denies every tool of that server, bypass mode included (code.claude.com/docs/en/cli-reference, /docs/en/permissions)
  const denyFlag = denyRules.length > 0 ? ` --disallowedTools ${denyRules.map(shQuote).join(" ")}` : "";
  const pinFlags = (pin ? ` --model ${pin}` : "") + (isValidEffort(o.effort) ? ` --effort ${o.effort}` : "") + denyFlag;
  let claude: string;
  if (o.resumeSessionId) {
    claude = `claude${pinFlags} --resume ${assertSessionId(o.resumeSessionId)} || claude${pinFlags} -c || claude${pinFlags}`;
  } else if (o.resume) claude = `claude${pinFlags} -c || claude${pinFlags}`;
  else claude = `claude${pinFlags}`;
  return `${guard}${claude}; exec bash`;
}

const REPO_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

/** The project's effective clone URL: the explicit one, or derived from repoFullName. PURE. */
export function effectiveCloneUrl(project: Pick<Project, "repoFullName" | "cloneUrl">): string | undefined {
  if (project.cloneUrl?.trim()) return project.cloneUrl.trim();
  if (project.repoFullName?.trim()) return `https://github.com/${project.repoFullName.trim()}.git`;
  return undefined;
}

/**
 * Directory name of the clone under /work: "owner--repo", from the two segments of repoFullName or
 * of the clone URL. The OWNER is part of the name because two owners can have repositories with the
 * same name — with just the repo name they would share one clone and every open would rewrite the
 * other's origin. Validated (safe charset) — THROWS when it does not yield a sane name.
 * undefined = a project with no repository. PURE.
 */
export function repoDirName(project: Pick<Project, "repoFullName" | "cloneUrl">): string | undefined {
  let owner: string | undefined;
  let name: string | undefined;
  if (project.repoFullName?.trim()) {
    [owner, name] = project.repoFullName.trim().split("/");
  } else if (project.cloneUrl?.trim()) {
    const m = /github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?$/.exec(project.cloneUrl.trim());
    owner = m?.[1];
    name = m?.[2];
  }
  if (owner === undefined || name === undefined) return undefined;
  name = name.replace(/\.git$/, "");
  const dir = `${owner}--${name}`;
  if (!REPO_DIR_RE.test(owner) || !REPO_DIR_RE.test(name) || name === "." || name === "..") {
    throw new Error(`invalid repository name: '${dir}'`);
  }
  return dir;
}

export interface CardPaths {
  /** cwd of the card's tmux session (the repo worktree, or the scratch directory). */
  cwd: string;
  /** Main clone directory under /work (absent = project with no repository). */
  repoDir?: string;
}

/** The card's paths INSIDE the runner. Derived from the board — never from the request. PURE. */
export function cardWorkPaths(project: Project, card: Pick<Card, "worktreeSlug">): CardPaths {
  if (!SLUG_RE.test(card.worktreeSlug)) throw new Error(`invalid worktreeSlug: '${card.worktreeSlug}'`);
  const repo = repoDirName(project);
  if (repo) return { repoDir: `/work/${repo}`, cwd: `/work/${repo}-worktrees/${card.worktreeSlug}` };
  return { cwd: `/work/scratch/${card.worktreeSlug}` };
}

/**
 * Applies an identity to a card — the whole reason the author can change MID-CARD, under a session
 * that is already running and must not be restarted for it.
 *
 * A process's environment is frozen when it is born, so nothing here leans on it. Everything the
 * card's git and gh consult is a FILE, read at call time and rewritten here:
 *
 *  - the token file — what the credential helpers and the gh wrapper hand to GitHub;
 *  - the WORKTREE's `--worktree` config: the commit author, and a credential helper that cats the
 *    token file. The helper list is RESET first (`''`): git asks every helper it collected, in
 *    config order, and the runner's own `gh auth git-credential` would answer with the org login.
 *    Keyed to github.com: the generic key handed the PAT to any host that asked for a credential;
 *  - the card's git INCLUDE (github/runnerIdentity.ts), which every card process is born including
 *    at command scope — the same author and helper for any OTHER repository the card touches;
 *  - the `gh` wrapper itself, installed here as well: a runner provisioned before it gets it on the
 *    first open or author switch, without anybody re-running the runner setup.
 *
 * Name and e-mail are RE-VALIDATED here even though the route validated them: they are interpolated
 * into bash, and this is the last gate before that. PURE.
 */
export function buildIdentityScript(opts: {
  containerName: string; cardId: string; cwd: string; identity: EffectiveIdentity; token?: string;
}): string {
  const { containerName, cardId, cwd, identity, token } = opts;
  assertSafeRemotePath(cwd);
  const name = assertGitName(identity.name);
  const email = assertGitEmail(identity.email);
  const git = `git -C ${shQuote(cwd)} config --worktree`;
  const body = [
    "set -e",
    "umask 077",
    ...(token ? writeGhTokenLines(cardId, token) : removeGhTokenLines(cardId)),
    // `--worktree`, NEVER `--local`. Every card of a project is a WORKTREE OF THE SAME CLONE, and
    // worktrees SHARE `.git/config` — a `--local` write here would hand this person's identity to
    // every other card of that project, including the ones somebody else is working. The scope only
    // exists once the repository opts in, hence the extension flag first (idempotent, repo-wide).
    `git -C ${shQuote(cwd)} config --local extensions.worktreeConfig true || true`,
    // `|| true`: the worktree may not exist yet on a card whose clone is still running. The open
    // applies the identity again right after the clone, so a miss here is never the last word.
    `${git} user.name ${shQuote(name)} || true`,
    `${git} user.email ${shQuote(email)} || true`,
    // The GENERIC helper earlier versions wrote here answered every host: it goes, or it keeps doing so.
    `${git} --unset-all credential.helper || true`,
    // RESET first, then install ours — see the note above about helper order. Worktree scope is read
    // after system, global and local, so the reset here clears the whole list.
    //
    // `--unset-all` BEFORE the reset: this script runs again on every open and on every author
    // switch, and a plain `--add` appended one more copy of the helper each time (seen in
    // production with three identical entries). Unset-all makes the whole block idempotent.
    `${git} --unset-all ${CARD_CREDENTIAL_KEY} || true`,
    // No token = no reset either: a reset plus a helper with no file to read left the push with no
    // credential at all, instead of the login the install already has.
    ...(token
      ? [
          `${git} --add ${CARD_CREDENTIAL_KEY} '' || true`,
          `${git} --add ${CARD_CREDENTIAL_KEY} ${shQuote(cardCredentialHelper(cardId))} || true`,
        ]
      : []),
    ...writeCardGitConfigLines(cardId, identity, !!token),
    // LAST and never fatal: everything above already holds without it.
    ...installGhWrapperLines(),
    ...installNodeWrapperLines(),
  ];
  const DELIM = "VIBEHUB_IDENTITY";
  return ["set -e", `docker exec -i ${shQuote(containerName)} bash -s <<'${DELIM}'`, ...body, DELIM].join("\n");
}

export interface OpenScriptOpts {
  containerName: string;
  tmuxSession: string;
  cardId: string;
  statusUrl: string;
  /** Final cwd of the session (worktree or scratch). */
  cwd: string;
  /**
   * CLAUDE_CONFIG_DIR of the card's EFFECTIVE account profile (/root/.claude-profiles/<slug>).
   * ABSENT = the default account (the runner's /root/.claude) — nothing changes in the session env.
   */
  accountConfigDir?: string;
  /** true = the card already had a session (openedAt): the new one resumes it (`claude -c`). */
  resume?: boolean;
  /** Imported session (uuid): the session is born with `claude --resume <id>`. */
  resumeSessionId?: string;
  /** The card's Claude model: Claude starts with `--model <id>`. Absent = account default. */
  model?: string;
  /** The card's reasoning level: Claude starts with `--effort <level>`. Absent = account default. */
  effort?: string;
  mcpDenyRules?: readonly string[];
  /**
   * The effective account's long-lived token (from the vault): SEEDED into the profile
   * (<profile>/.oauth-token, mode 600) inside the script — over STDIN, never argv. Absent = nothing
   * is written.
   */
  oauthToken?: string;
  /**
   * The GitHub token of the identity in force (from the vault) — written to the per-card gh-token
   * file (mode 600) inside the script, over STDIN, never argv. The card's credential helpers and the
   * gh wrapper read that file on every call. Absent = the file is REMOVED (kept in sync), so the
   * card falls back to the runner's ambient `gh` login.
   */
  ghToken?: string;
  /** Managed MCPs (JSON already resolved) to inject into the card's effective profile. */
  mcps?: McpInjection[];
  /**
   * The OFFICIAL PLUGINS this install wants (names in Anthropic's marketplace), installed into the
   * card's effective profile. Idempotent by signature (a `.plugins-<sig>` marker), so only the
   * first open after the set changes pays for it — and a profile created later (a new Claude
   * account) gets the same plugins on its first card without anybody pressing a button.
   */
  plugins?: string[];
  /**
   * The BRAIN (global instructions, markdown) to seed as CLAUDE.md at the root of the card's
   * effective profile. Idempotent by signature (a `.brain-<sig>` marker): the open only rewrites it
   * when the text changed.
   */
  brain?: string;
  /**
   * The PROJECT brain, written as CLAUDE.local.md at the ROOT of the card's worktree — Claude Code
   * loads it natively as project memory in both the TUI and the SDK driver. Written on EVERY open
   * (a cat over stdin costs nothing next to the clone/fetch) so the file can never go stale; empty
   * string = removed. `undefined` = do not touch it.
   */
  projectBrain?: string;
  /** Present = the project has a repository: clone/fetch/worktree before tmux. */
  repo?: {
    dir: string;
    /** The card's branch (card/<worktreeSlug>, or the card's own when set). */
    branch: string;
    /** Base branch (without the origin/ prefix). */
    base: string;
    prTarget?: string;
    /** CLEAN clone URL (no token) — this is what stays persisted as the clone's remote. */
    cloneUrl: string;
    /**
     * http auth header ("AUTHORIZATION: basic <b64>") for a PRIVATE repository — an EPHEMERAL
     * credential: it goes over STDIN inside the script and only onto the clone/fetch commands,
     * NEVER persisted in the clone.
     */
    authHeader?: string;
  };
}

/**
 * Rewrites ONLY the keys vibehub owns in a settings.json (argv[1]) — the status `hooks` and the
 * transcript retention `cleanupPeriodDays` — with this build's values (argv[2], JSON), and only when
 * they differ: an unchanged reopen writes nothing. Same rules as the purge's `.claude.json` edit:
 * an unreadable file is left alone, and the write is atomic (tmp + rename).
 */
const SYNC_OWNED_KEYS_JS = [
  'const fs=require("fs"),f=process.argv[1],o=JSON.parse(process.argv[2]);',
  'let c;try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){process.exit(0)}',
  "const k=Object.keys(o).filter((k)=>JSON.stringify(c[k])!==JSON.stringify(o[k]));if(!k.length){process.exit(0)}",
  "for(const n of k)c[n]=o[n];",
  'const t=f+".vibehub-hooks-tmp";fs.writeFileSync(t,JSON.stringify(c,null,2),{mode:0o600});fs.renameSync(t,f)',
].join("");

/** The shell line that re-syncs vibehub's keys of a profile's settings.json (see SYNC_OWNED_KEYS_JS). */
function syncOwnedKeysLine(settingsPath: string): string {
  const { hooks, cleanupPeriodDays } = JSON.parse(runnerSettingsJson()) as { hooks: unknown; cleanupPeriodDays: number };
  return `  node -e ${shQuote(SYNC_OWNED_KEYS_JS)} ${settingsPath} ${shQuote(JSON.stringify({ hooks, cleanupPeriodDays }))} >/dev/null 2>&1 || true`;
}

export const BASE_REPLACED_MARKER = "vibehub:base-replaced";
const BASE_MISSING_MARKER = "VIBEHUB_BASE_MISSING";

/**
 * The card's OPEN script (runs on the HOST through the host executor over stdin; the body runs
 * INSIDE the runner via `docker exec -i … bash -s` with a heredoc, under an in-container deadline —
 * see containerScriptCommand). Idempotent: clone only when
 * missing, worktree only when missing, tmux session only when missing (the `has-session ||` guard —
 * `new-session -A` without a tty turns into an attach and FAILS once the session exists).
 * PURE/testable.
 *
 * Credential (private repo): an EPHEMERAL per-command http header (GIT_CONFIG_* on clone/fetch only
 * — a per-command assignment never leaks into the shell environment nor into the tmux server). The
 * remote is always re-pointed at the CLEAN URL — besides picking up a changed project URL, that
 * REMOVES any token an older clone may have persisted in .git/config.
 */
export function buildOpenScript(opts: OpenScriptOpts): string {
  const inner: string[] = ["set -e"];
  if (opts.repo) {
    const branch = assertBranchName(opts.repo.branch);
    const base = assertBranchName(opts.repo.base);
    const prTarget = opts.repo.prTarget === undefined ? undefined : assertBranchName(opts.repo.prTarget);
    const fromPrTarget = prTarget
      ? [
          `  elif git -C "$REPO_DIR" show-ref --verify --quiet ${shQuote(`refs/remotes/origin/${prTarget}`)}; then`,
          `    git -C "$REPO_DIR" worktree add "$WT" -b ${shQuote(branch)} ${shQuote(`origin/${prTarget}`)}`,
          `    echo ${shQuote(`${BASE_REPLACED_MARKER} ${prTarget}`)}`,
        ]
      : [];
    // git with the ephemeral credential ONLY on the network commands (clone/fetch); no header = plain git.
    const gitAuthed = opts.repo.authHeader
      ? `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="$GIT_AUTH" git`
      : "git";
    inner.push(
      `CLONE_URL=${shQuote(opts.repo.cloneUrl)}`,
      `REPO_DIR=${shQuote(opts.repo.dir)}`,
      `WT=${shQuote(opts.cwd)}`,
    );
    if (opts.repo.authHeader) inner.push(`GIT_AUTH=${shQuote(opts.repo.authHeader)}`);
    inner.push(
      `if [ ! -d "$REPO_DIR/.git" ]; then ${gitAuthed} clone "$CLONE_URL" "$REPO_DIR"; fi`,
      // The remote ALWAYS goes back to the clean URL — this fixes a stale URL AND scrubs a legacy
      // credential (cheap: it does not touch the network).
      `git -C "$REPO_DIR" remote set-url origin "$CLONE_URL"`,
      // Fetch ONLY when the worktree does not exist yet (that is when the base must be fresh). On a
      // REOPEN — the hot "instant open" path — the idempotent open pays no network round trip: the
      // fetch on every reopen used to be the bulk of the latency.
      `if [ ! -d "$WT" ]; then`,
      `  ${gitAuthed} -C "$REPO_DIR" fetch --prune origin`,
      `  if git -C "$REPO_DIR" show-ref --verify --quiet ${shQuote(`refs/heads/${branch}`)}; then`,
      `    git -C "$REPO_DIR" worktree add "$WT" ${shQuote(branch)}`,
      // The branch already exists on the remote (imported session/branch, or a recreated card):
      // start FROM IT, not from the base — otherwise `-b` would fail or the worktree would be born
      // diverged from what was already published.
      `  elif git -C "$REPO_DIR" show-ref --verify --quiet ${shQuote(`refs/remotes/origin/${branch}`)}; then`,
      `    git -C "$REPO_DIR" worktree add "$WT" -b ${shQuote(branch)} ${shQuote(`origin/${branch}`)}`,
      `  elif git -C "$REPO_DIR" show-ref --verify --quiet ${shQuote(`refs/remotes/origin/${base}`)}; then`,
      `    git -C "$REPO_DIR" worktree add "$WT" -b ${shQuote(branch)} ${shQuote(`origin/${base}`)}`,
      ...fromPrTarget,
      ...(opts.resume
        ? [
          `  else`,
          `    ${gitAuthed} -C "$REPO_DIR" remote set-head origin --auto >/dev/null`,
          `    echo ${BASE_MISSING_MARKER}`,
          `    git -C "$REPO_DIR" worktree add "$WT" -b ${shQuote(branch)} origin/HEAD`,
        ]
        : [
          `  else`,
          `    echo ${shQuote(`the card's base branch '${base}' no longer exists on origin`)} >&2`,
          `    exit 1`,
        ]),
      `  fi`,
      `fi`,
    );
  } else {
    inner.push(`WT=${shQuote(opts.cwd)}`, `mkdir -p "$WT"`);
  }
  if (opts.accountConfigDir) {
    // The ACCOUNT profile in the runner, guaranteed BEFORE tmux: mkdir plus a settings.json seeded
    // from the default account — the STATUS HOOKS (the board's green/amber dot) live in that
    // settings.json; without the copy a new account is born without hooks and the mirror dies. The
    // copy is only the FIRST time (the -f guard): from then on the profile owns its settings (the
    // account's own login/tweaks are never overwritten) — EXCEPT the keys vibehub owns (`hooks`,
    // `cleanupPeriodDays`), which are re-synced on every open FROM THIS BUILD (not from /root/.claude, which is only rewritten
    // when somebody re-provisions the runner). Without that, a hook changed in a release never
    // reached an account that already existed (the card-reopened notice, 2026-10-30).
    inner.push(
      `CLAUDE_CFG=${shQuote(opts.accountConfigDir)}`,
      `mkdir -p "$CLAUDE_CFG"`,
      `if [ ! -f "$CLAUDE_CFG/settings.json" ] && [ -f ${DEFAULT_CLAUDE_DIR}/settings.json ]; then`,
      `  cp ${DEFAULT_CLAUDE_DIR}/settings.json "$CLAUDE_CFG/settings.json"`,
      `fi`,
      `if [ -f "$CLAUDE_CFG/settings.json" ]; then`,
      syncOwnedKeysLine(`"$CLAUDE_CFG/settings.json"`),
      `fi`,
    );
  } else {
    // The default account reads /root/.claude directly: same re-sync, so a release reaches it too.
    inner.push(
      `if [ -f ${DEFAULT_CLAUDE_DIR}/settings.json ]; then`,
      syncOwnedKeysLine(`${DEFAULT_CLAUDE_DIR}/settings.json`),
      `fi`,
    );
  }
  const profileDir = opts.accountConfigDir ?? DEFAULT_CLAUDE_DIR;
  // The account's long-lived token (vault): seeded into the profile on every open (idempotent; keeps
  // the runner current when the token was replaced in the UI before a runner/project existed).
  if (opts.oauthToken) inner.push(...writeTokenLines(profileDir, opts.oauthToken));
  // GitHub token file, kept in SYNC with the project's connection: written when present, removed
  // otherwise, so a card can never export a stale token from a connection that was cleared.
  inner.push(
    ...(opts.ghToken ? writeGhTokenLines(opts.cardId, opts.ghToken) : removeGhTokenLines(opts.cardId)),
  );
  // Managed MCPs into the card's effective profile (remove-before + add-json, JSON in a heredoc).
  if (opts.mcps?.length) inner.push(...mcpInjectLines([opts.accountConfigDir], opts.mcps));
  // The brain (global CLAUDE.md) seeded into the card's effective profile — idempotent by signature,
  // so reopening a card rewrites nothing; new text is picked up on the next open.
  if (opts.brain) inner.push(...brainInjectLines([opts.accountConfigDir], opts.brain));
  // The official plugins, same idempotency rule. A plugin whose clone fails must never stop a card
  // from opening — the Plugins screen is where it is seen — and it leaves no marker, so the next
  // open tries again.
  if (opts.plugins?.length) inner.push(...pluginInstallLines([opts.accountConfigDir], opts.plugins));
  // The PROJECT brain, as CLAUDE.local.md at the worktree root (project memory for both the TUI and
  // the SDK driver). Kept OUT of git through the clone's info/exclude — shared by every worktree of
  // the clone, and added idempotently even when the project has no brain yet, so a text saved while
  // a card is already open never shows up as an untracked file.
  if (opts.repo) {
    inner.push(
      `if [ -d "$REPO_DIR/.git" ] && ! grep -qxF ${shQuote(PROJECT_BRAIN_FILE)} "$REPO_DIR/.git/info/exclude" 2>/dev/null; then`,
      `  mkdir -p "$REPO_DIR/.git/info" && echo ${shQuote(PROJECT_BRAIN_FILE)} >> "$REPO_DIR/.git/info/exclude"`,
      `fi`,
    );
  }
  if (opts.projectBrain !== undefined) inner.push(...projectBrainWriteLines(opts.cwd, opts.projectBrain));
  inner.push(
    // With no tty (bash -s through docker exec -i), `new-session -A` on an existing session becomes
    // an attach and exits with "open terminal failed" — the guard creates the session ONLY when it
    // does not exist yet (reopening is a no-op).
    // The tmux SERVER is born on the first new-session — through a non-interactive `docker exec`
    // (which does not read .profile) it would inherit the C locale and accented characters would
    // degrade to "_" (seen in production). The per-command prefix pins UTF-8 on the server; the
    // `-e LANG` below only covers the environment INSIDE the session. (A fresh runner already has
    // LANG/LC_ALL in the container env — this is the belt for older ones.)
    `tmux has-session -t ${shQuote(opts.tmuxSession)} 2>/dev/null ||` +
      ` LANG=C.UTF-8 LC_ALL=C.UTF-8 tmux new-session -d -s ${shQuote(opts.tmuxSession)} -c "$WT"` +
      ` -e VIBEHUB_CARD_ID=${shQuote(opts.cardId)} -e VIBEHUB_STATUS_URL=${shQuote(opts.statusUrl)}` +
      // CDP endpoint of the card's live browser: the repo's `.mcp.json` points the Playwright MCP at
      // ${PW_CDP_ENDPOINT} (--cdp-endpoint) so Claude drives the SAME Chromium the user watches on
      // the noVNC canvas. Derived from the id (never raw input).
      ` -e PW_CDP_ENDPOINT=${shQuote(cardCdpEndpoint(opts.cardId))}` +
      // Explicit UTF-8 in the session: .profile covers login shells, but tmux decides the encoding
      // from the environment it is given — without this, accents become "_" (seen in production).
      ` -e LANG=C.UTF-8 -e LC_ALL=C.UTF-8` +
      // The card's git include: every git of the session — any repository — acts as the card's
      // author, read from a file the author switch rewrites (github/runnerIdentity.ts).
      [...cardGitEnv(opts.cardId), ...cardTmpEnv(opts.cardId)].map(([name, value]) => ` -e ${shQuote(`${name}=${value}`)}`).join("") +
      // Test runners share the runner's cores with every other card: cap their workers.
      ` ${testWorkerTmuxArgs().join(" ")}` +
      // Non-default account: the session's Claude uses the account profile (isolated credentials/state).
      (opts.accountConfigDir ? ` -e CLAUDE_CONFIG_DIR=${shQuote(opts.accountConfigDir)}` : "") +
      ` ${shQuote(sessionCommand({ resume: !!opts.resume, resumeSessionId: opts.resumeSessionId, profileDir, model: opts.model, effort: opts.effort, mcpDenyRules: opts.mcpDenyRules }))}`,
  );
  return [
    "set -e",
    `${containerScriptCommand(opts.containerName, OPEN_TIMEOUT_MS)} <<'${OPEN_DELIM}'`,
    ...inner,
    OPEN_DELIM,
  ].join("\n");
}

export interface CardAttachOpts {
  cardId: string;
  statusUrl: string;
  /** CLAUDE_CONFIG_DIR of the EFFECTIVE account profile; absent = the runner's default account. */
  accountConfigDir?: string;
  /** true = the card already had a session (openedAt): if the attach has to CREATE, resume with `claude -c`. */
  resume?: boolean;
  /** Imported session (uuid): if the attach has to CREATE, it is born with `claude --resume <id>`. */
  resumeSessionId?: string;
  /** The card's Claude model: Claude starts with `--model <id>`. Absent = account default. */
  model?: string;
  /** The card's reasoning level: Claude starts with `--effort <level>`. Absent = account default. */
  effort?: string;
  mcpDenyRules?: readonly string[];
  /**
   * true = the EXTRA plain-shell terminal (the "Shell" button): a SEPARATE tmux session
   * `<tmuxSession>-sh`, same cwd, `exec bash` with no claude. The suffix is derived HERE — never
   * taken from input.
   */
  shell?: boolean;
}

/**
 * argv of the card TERMINAL's remote command: `tmux new-session -A` = a COMPLETE attach-or-create —
 * it carries the SAME environment and command the open gives the session (VIBEHUB_CARD_ID /
 * VIBEHUB_STATUS_URL for the status hooks, the UTF-8 locale, the account's CLAUDE_CONFIG_DIR,
 * `claude; exec bash`). If the runner restarted and the session vanished, the attach recreates an
 * IDENTICAL one — it used to create one with no environment and the status mirror died silently.
 * Thanks to that, on an already-open card the websocket alone is enough (the /open call becomes
 * background work). Everything is derived from the board. PURE.
 */
export function terminalRemoteArgs(containerName: string, tmuxSession: string, cwd: string, opts: CardAttachOpts): string[] {
  const session = opts.shell ? `${tmuxSession}-sh` : tmuxSession;
  return [
    "docker", "exec", "-it", containerName,
    // `env LANG/LC_ALL` BEFORE tmux: if it is this attach that starts the tmux server (restarted
    // runner), the server is born in UTF-8 — the `-e LANG` only applies inside the session.
    "env", "LANG=C.UTF-8", "LC_ALL=C.UTF-8",
    "tmux", "new-session", "-A", "-s", session, "-c", cwd,
    "-e", `VIBEHUB_CARD_ID=${opts.cardId}`, "-e", `VIBEHUB_STATUS_URL=${opts.statusUrl}`,
    // CDP endpoint of the card's live browser (see buildOpenScript) — a session created by the
    // websocket's attach-or-create needs the variable for the card's Playwright MCP too.
    "-e", `PW_CDP_ENDPOINT=${cardCdpEndpoint(opts.cardId)}`,
    "-e", "LANG=C.UTF-8", "-e", "LC_ALL=C.UTF-8",
    // The card's git include (see buildOpenScript) — the Shell tab's manual git included.
    ...[...cardGitEnv(opts.cardId), ...cardTmpEnv(opts.cardId)].flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    ...testWorkerTmuxArgs(),
    ...(opts.accountConfigDir ? ["-e", `CLAUDE_CONFIG_DIR=${opts.accountConfigDir}`] : []),
    opts.shell
      ? `${CREATE_CARD_TMPDIR}exec bash`
      : sessionCommand({
          resume: !!opts.resume,
          resumeSessionId: opts.resumeSessionId,
          profileDir: opts.accountConfigDir ?? DEFAULT_CLAUDE_DIR,
          model: opts.model,
          effort: opts.effort,
          mcpDenyRules: opts.mcpDenyRules,
        }),
  ];
}

/**
 * The websocket attach argv for a card, RESOLVED from the board: the worktree cwd, the effective
 * account (card → project → default) and the shell variant. This is what the terminal route uses.
 */
export function cardAttachArgs(
  containerName: string,
  project: Project,
  card: Card,
  opts: { shell?: boolean; mcpDenyRules?: readonly string[] } = {},
): string[] {
  const { cwd } = cardWorkPaths(project, card);
  const slug = effectiveAccountSlug(card, project);
  const dir = slug ? accountConfigDir(slug) : undefined;
  if (dir) assertSafeRemotePath(dir);
  return terminalRemoteArgs(containerName, card.tmuxSession, cwd, {
    cardId: card.id,
    statusUrl: statusUrl(),
    accountConfigDir: dir,
    // The card was opened before (INCLUDING a paused one — its session was killed on purpose): the
    // attach-or-create, when it creates, comes back to the SAME conversation. This is the websocket's
    // instant path, with no /open gate.
    resume: !!card.openedAt,
    resumeSessionId: card.resumeSessionId,
    model: card.model,
    effort: card.effort,
    shell: opts.shell,
    mcpDenyRules: opts.mcpDenyRules,
  });
}

/**
 * A single shell line for the card terminal, ready for `hostExecutor().ptyCommand()`: the argv,
 * quoted element by element (ssh concatenates argv and re-parses it remotely, so the quoting has to
 * be in the string already). PURE.
 */
export function cardTerminalCommandLine(
  containerName: string,
  project: Project,
  card: Card,
  opts: { shell?: boolean; mcpDenyRules?: readonly string[] } = {},
): string {
  return cardAttachArgs(containerName, project, card, opts).map(shQuote).join(" ");
}

/**
 * argv the websocket route spawns for a card terminal, resolved through the host executor —
 * `bash -lc …` when Docker is local, `ssh … <command>` when it is across a hop.
 */
export function cardTerminalCommand(
  project: Project,
  card: Card,
  opts: { shell?: boolean; mcpDenyRules?: readonly string[] } = {},
): { file: string; args: string[] } {
  return hostExecutor().ptyCommand(cardTerminalCommandLine(config.runner.container, project, card, opts));
}

/** The card worktree's branch: its own (validated) or the derived `card/<worktreeSlug>`. PURE. */
export function cardBranch(card: Pick<Card, "branch" | "worktreeSlug">): string {
  return card.branch ? assertBranchName(card.branch) : `card/${card.worktreeSlug}`;
}

/** Turns a host failure into a message that names the host and tells the user where to look. */
function runnerUnreachable(err: unknown): Error {
  const detail = err instanceof HostExecError ? err.message : String((err as Error)?.message ?? err);
  return new Error(`the runner on ${hostExecutor().label} could not run the command: ${detail}`);
}

/**
 * In-memory LOCK, keyed by the CLONE the script is going to touch: the pre-provisioning (on
 * creation) and the open (on click) run the SAME script in the runner, and everything it does to a
 * repository — `git clone` into the directory, `fetch --prune`, `worktree add` — is a write to ONE
 * shared clone under /work. Two of those at once do not merely race: a second clone into a
 * half-populated directory dies with "destination path already exists", and a fetch that overlaps
 * another fetch or a worktree add dies on `index.lock`/`cannot lock ref`. `set -e` then fails the
 * whole script, so what the user sees is a card that refuses to open — and, because the clone that
 * came first carries on, the same card opening fine a couple of minutes later.
 *
 * A per-CARD key would not cover that: the cards that collide are DIFFERENT cards of the SAME
 * project, which is exactly what creating two cards in a row does. So the key is the clone
 * directory, and cards with no repository (scratch projects, which touch nothing shared) fall back
 * to their own id and never queue behind anyone.
 *
 * The cost is small: the script is idempotent, so a card that waited for a neighbour's clone only
 * pays for the verification (tenths of a second, no network — the fetch only runs when the worktree
 * is missing). One backend process = a Map is enough (no other process touches this runner).
 */
const provisionLocks = new Map<string, Promise<unknown>>();

async function withProvisionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = provisionLocks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  provisionLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (provisionLocks.get(key) === tail) provisionLocks.delete(key);
  }
}

/**
 * The lock key for a card: the project's clone directory when it has a repository (shared with
 * every other card of that project), the card itself otherwise. PURE.
 */
export function provisionLockKey(project: Project, card: Card): string {
  return cardWorkPaths(project, card).repoDir ?? `card:${card.id}`;
}

/** Result of provisioning: the loaded card/project and the effective account (for the audit line). */
interface ProvisionResult {
  card: Card;
  project: Project;
  accountSlug?: string;
}

/**
 * A teardown that fails (typically the runner that just failed the script) is logged, not thrown:
 * the answer is still "this card is gone", and the files are what `sweepOrphanCardData` collects.
 */
async function tearDownIfDeleted(card: Card, project: Project): Promise<void> {
  if (await getCard(card.id)) return;
  try {
    await purgeCardWorkspace(card, { project, by: "provision.orphaned" });
  } catch (err) {
    logger.warn(
      { card: card.worktreeSlug, detail: (err as Error).message },
      "card deleted during provisioning: its runner leftovers could not be torn down now (the orphan sweep will)",
    );
  }
  throw new Error("card not found (deleted while its workspace was being provisioned)");
}

/**
 * Guarantees the card's WORKSPACE in the runner: clone + worktree + tmux session with Claude Code
 * (an idempotent script, under the card's lock). It does NOT touch the board — the caller decides
 * what to stamp (open → applyOpenTerminal; prepare → markPrepared). The card is read INSIDE the
 * lock: the state the script uses (openedAt/pausedAt/account) is the one in force after any earlier
 * provisioning.
 */
async function provisionWorkspace(cardId: string, actingUser?: PublicUser | null): Promise<ProvisionResult> {
  // The KEY is resolved before the queue is entered (it names the clone this script will write to);
  // the card and the project are read AGAIN inside, because what matters to the script is the state
  // in force after whoever was ahead in the queue has finished.
  const { card: pending, project: pendingProject } = await getCardWithProject(cardId);

  return withProvisionLock(provisionLockKey(pendingProject, pending), async () => {
    const { card, project } = await getCardWithProject(cardId);

    const paths = cardWorkPaths(project, card);
    let repo: OpenScriptOpts["repo"];
    const cloneUrl = effectiveCloneUrl(project);
    if (cloneUrl && paths.repoDir) {
      // Private repository: an EPHEMERAL credential (http header) built in the backend — it travels
      // over STDIN inside the script, never in argv, and is NEVER embedded in the remote URL (no
      // token in .git/config inside the runner). The credential is the one of THIS PROJECT's GitHub
      // account (`githubConnectionId`; absent = the first connected account). GitHub not connected =
      // no header (a public repo clones without a credential).
      let authHeader: string | undefined;
      try {
        authHeader = await gitAuthHeaderFor(project);
      } catch {
        /* no GitHub integration → public repository */
      }
      const prTarget = card.prs?.find((pr) => pr.branch === card.base)?.base;
      repo = { dir: paths.repoDir, branch: cardBranch(card), base: card.base, cloneUrl, authHeader, ...(prTarget ? { prTarget } : {}) };
    }

    // The card's EFFECTIVE account (card → project default → runner default). The slug comes from
    // the BOARD and is re-validated while deriving the path; assertSafeRemotePath is the extra belt.
    const accountSlug = effectiveAccountSlug(card, project);
    const accountDir = accountSlug ? accountConfigDir(accountSlug) : undefined;
    if (accountDir) assertSafeRemotePath(accountDir);
    assertSafeRemotePath(profileDirFor(accountSlug));

    // The account's long-lived token (vault) — seeded into the profile inside the script (stdin).
    const oauthToken = await resolveAccountToken(accountSlug);
    // BEST-EFFORT: a missing/unconfigured connection must not stop a card from opening — absent
    // means the token file is removed and only then does the card fall back to the ambient login.
    const identity = await cardIdentity(card, project, actingUser);
    let ghToken: string | undefined;
    try {
      // Passed even when undefined: `tokenFor` owns the LAST resort ("the first connected account"),
      // and routing that through here instead would be the same rule written twice.
      if (!identity.ownConnectionRequired) ghToken = await tokenFor(identity.connectionId);
    } catch (e) {
      logger.warn({ card: card.worktreeSlug, detail: (e as Error).message }, "GitHub connection token not resolved on open (ambient gh login)");
    }
    // The reads below are independent and each one BEST-EFFORT on open: they run together, and a
    // failure is logged and leaves its value absent instead of stopping the card from opening.
    const [mcps, brain, plugins, resolvedProjectBrain, mcpDenyRules] = await Promise.all([
      // Managed MCPs: PER MCP (a missing secret must not take the built-ins and the other MCPs down
      // with it — the "apply" button in the UI is the path that fails loudly and names what is missing).
      resolveMcpInjections((name, e) => {
        logger.warn({ card: card.worktreeSlug, mcp: name, detail: e.message }, "managed MCP skipped on open (continuing)");
      }).catch((e: Error): McpInjection[] => {
        logger.warn({ card: card.worktreeSlug, detail: e.message }, "managed MCPs not injected on open (continuing)");
        return [];
      }),
      // The brain (global CLAUDE.md): malformed text must not stop a card from opening — the UI's
      // save is the path that validates and fails loudly.
      resolveBrainText().catch((e: Error) => {
        logger.warn({ card: card.worktreeSlug, detail: e.message }, "brain not seeded on open (continuing)");
        return undefined;
      }),
      // The plugins this install wants: a store that cannot be read must not stop a card from opening.
      enabledPlugins().catch((e: Error) => {
        logger.warn({ card: card.worktreeSlug, detail: e.message }, "plugins not installed on open (continuing)");
        return undefined;
      }),
      // The PROJECT brain (CLAUDE.local.md in the worktree): same rule as the global one.
      resolveProjectBrainText(project.id).catch((e: Error) => {
        logger.warn({ card: card.worktreeSlug, detail: e.message }, "project brain not seeded on open (continuing)");
        return undefined;
      }),
      guestLinkService.ownerMcpDenyRules(card.id),
    ]);
    // A LOCKED card carries its rule INTO the session: the notice goes above the project's own text,
    // so the agent reads "this card only opens a PR against <base>" as project memory instead of
    // discovering it when the delivery refuses to merge. Skipped when the resolve above FAILED
    // (undefined): writing only the notice there would wipe the project brain already on disk.
    const projectBrain = resolvedProjectBrain !== undefined ? brainService.brainTextForCard(resolvedProjectBrain, card) : undefined;

    const script = buildOpenScript({
      containerName: config.runner.container,
      tmuxSession: card.tmuxSession,
      cardId: card.id,
      statusUrl: statusUrl(),
      cwd: paths.cwd,
      accountConfigDir: accountDir,
      resume: !!card.openedAt,
      resumeSessionId: card.resumeSessionId,
      model: card.model,
      effort: card.effort,
      mcpDenyRules,
      oauthToken,
      ghToken,
      mcps,
      brain,
      plugins,
      projectBrain,
      repo,
    });
    const openOutput = await hostExecutor().runScript(script, { timeoutMs: OPEN_TIMEOUT_MS }).catch(async (err: unknown) => {
      // A script that failed or timed out may have created half of it before dying: same rule.
      await tearDownIfDeleted(card, project);
      throw runnerUnreachable(err);
    });
    await tearDownIfDeleted(card, project);
    if (repo?.prTarget && openOutput.stdout.split("\n").includes(`${BASE_REPLACED_MARKER} ${repo.prTarget}`)) {
      await recordMessage({
        cardId: card.id, type: "info", severity: "warning", idempotencyKey: `base-replaced:${card.base}`,
        text: `A branch ${card.base} foi apagada no GitHub; a pasta do card foi recriada a partir de ${repo.prTarget}.`,
      });
    }
    if (openOutput.stdout.includes(BASE_MISSING_MARKER)) {
      logger.warn(
        { audit: true, action: "card.workspace.base_missing", card: card.worktreeSlug, base: card.base },
        "the card's base branch no longer exists on origin — worktree created from origin's default branch",
      );
    }
    // The worktree exists NOW, so the author and the credential helper can be written into it. Kept
    // out of the open script on purpose: the exact same call re-runs on every author switch, and one
    // code path for both is one behaviour for both. It RESOLVES AGAIN, inside the card's identity
    // queue: a first clone takes minutes, and a message sent meanwhile switched the author.
    await syncCardIdentity(card.id, { onlyIfOpened: false });
    return { card, project, accountSlug };
  });
}

/**
 * OPENS the card (POST /api/cards/:id/open — idempotent): guarantees clone + worktree + a tmux
 * session with Claude Code in the runner, then applies the open rule (backlog → waiting; done stays
 * done). If the pre-provisioning from card creation is still running, it WAITS for it (the card
 * lock) instead of racing — and the idempotent script that runs afterwards only confirms what is
 * already there.
 */
export async function openCard(cardId: string, by?: string, actingUser?: PublicUser | null): Promise<Card> {
  const { card, accountSlug } = await provisionWorkspace(cardId, actingUser);
  const updated = (await applyOpenTerminal(card.id)) ?? card;
  logger.info(
    {
      audit: true, action: "card.open", card: card.worktreeSlug, session: card.tmuxSession,
      account: accountSlug ?? "default", by,
    },
    "card opened in the runner",
  );
  return updated;
}

/**
 * PRE-PROVISIONS the card in the background (fired by card creation): the SAME script as the open
 * (clone, worktree, tmux with Claude, token/MCPs) but WITHOUT applying the open rule — the card
 * stays in the backlog with no status and no `openedAt`; only `preparedAt` is stamped at the end.
 * That way, when the user clicks, the websocket connects immediately and the open merely confirms.
 * A failure here is best-effort (the caller logs a warning): a normal open covers it later.
 */
export async function prepareCard(cardId: string, by?: string): Promise<Card> {
  const { card, accountSlug } = await provisionWorkspace(cardId);
  const updated = (await markPrepared(card.id)) ?? card;
  logger.info(
    {
      audit: true, action: "card.prepare", card: card.worktreeSlug, session: card.tmuxSession,
      account: accountSlug ?? "default", by,
    },
    "card workspace pre-provisioned in the runner",
  );
  return updated;
}

/** Probes whether the card's worktree directory exists in the runner: prints `present`/`missing`. PURE. */
export function buildWorkspaceProbeScript(containerName: string, cwd: string): string {
  assertSafeRemotePath(cwd);
  const DELIM = "VIBEHUB_WS_PROBE";
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${DELIM}'`,
    `if [ -d ${shQuote(cwd)} ]; then echo present; else echo missing; fi`,
    DELIM,
  ].join("\n");
}

/**
 * THE CARD'S FOLDER VANISHED UNDER IT (production, 2026-10-19): asked to "merge and delete the
 * branch", the card's own agent ran `git worktree remove` on the directory it lived in. Every
 * message after that died spawning the CLI (cwd missing), behind the SDK's misleading libc error.
 *
 * Run before a driver is spawned: a missing worktree is provisioned again by the SAME idempotent
 * open script (branch if it survives, else the base; identity and credential re-applied), and the
 * conversation goes on. The board is not touched — the card keeps its column. Never throws: a
 * runner that cannot be probed is the connect's next step to report. Returns whether it rebuilt.
 */
export async function restoreMissingWorkspace(cardId: string): Promise<boolean> {
  try {
    const card = await getCard(cardId);
    const project = card ? await getProject(card.projectId) : undefined;
    if (!card || !project) return false;
    const { cwd } = cardWorkPaths(project, card);
    const { stdout } = await hostExecutor().runScript(buildWorkspaceProbeScript(config.runner.container, cwd), { timeoutMs: 15_000 });
    if (stdout.trim() !== "missing") return false;
    await provisionWorkspace(cardId);
    logger.warn({ audit: true, action: "card.workspace.restored", card: card.worktreeSlug }, "card worktree was missing — provisioned again");
    return true;
  } catch (err) {
    logger.warn({ card: cardId, detail: (err as Error).message }, "could not check/restore the card worktree");
    return false;
  }
}

export async function provisionMissingWorktree(cardId: string): Promise<void> {
  const { card, project } = await getCardWithProject(cardId);
  const { cwd } = cardWorkPaths(project, card);
  const { stdout } = await hostExecutor().runScript(buildWorkspaceProbeScript(config.runner.container, cwd), { timeoutMs: 15_000 });
  if (stdout.trim() !== "missing") return;
  const { card: provisioned } = await provisionWorkspace(cardId);
  await killCardSessionOrThrow(provisioned);
  logger.info({ audit: true, action: "card.worktree.provisioned", card: card.worktreeSlug }, "worktree provisioned for a card that never opened");
}

export const UPLOAD_MAX_BYTES = 1024 ** 3;
export const UPLOAD_SERVE_MAX_BYTES = 10 * 1024 * 1024;
export const UPLOAD_STALL_MS = 60_000;

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The shape of a sanitized upload name — what `sanitizeUploadName` returns and what the read side
 * (UPLOAD_FILE_RE) accepts after the stamp. One pattern for both: a written name the read refused
 * came back as "upload not found" for a file the server had just stored.
 */
const UPLOAD_NAME_SOURCE = "[a-z0-9][a-z0-9._-]*\\.[a-z0-9]+";
const UPLOAD_NAME_RE = new RegExp(`^${UPLOAD_NAME_SOURCE}$`);

/**
 * Sanitizes an uploaded file name: lower case, only [a-z0-9._-], no `..` (assertSafeRemotePath would
 * reject it), never starting with `.`/`-`/`_` (no dotfiles, no flags), at most 80 characters before
 * the extension check (keeping the END — that is where the extension lives). Empty after the cleanup
 * → "image". A name still without an extension (`README`) gets `.bin`: an unknown type, served as a
 * download and opened by its path in the runner. PURE.
 */
export function sanitizeUploadName(name: string): string {
  let s = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/[.-]+$/, "");
  if (s.length > 80) s = s.slice(-80).replace(/^[._-]+/, "");
  s ||= "image";
  return UPLOAD_NAME_RE.test(s) ? s : `${s}.bin`;
}

export interface UploadCommandOpts {
  containerName: string;
  destDir: string;
  destPath: string;
  bytes: number;
}

export function buildUploadCommand(opts: UploadCommandOpts): string {
  if (!Number.isSafeInteger(opts.bytes) || opts.bytes < 1) throw new Error("invalid upload size");
  const partPath = shQuote(`${opts.destPath}.part`);
  const writeWhole = [
    `mkdir -p ${shQuote(opts.destDir)}`,
    `cat > ${partPath}`,
    `[ "$(stat -c %s ${partPath})" = ${opts.bytes} ]`,
    `mv ${partPath} ${shQuote(opts.destPath)}`,
  ].join(" && ");
  const inside = `${writeWhole} || { rm -f ${partPath}; exit 1; }`;
  return `docker exec -i ${shQuote(opts.containerName)} sh -c ${shQuote(inside)}`;
}

async function streamUploadIntoRunner(command: string, body: Readable, declaredBytes: number): Promise<void> {
  const { file, args } = hostExecutor().pipeCommand(command);
  const child = spawn(file, args, { stdio: ["pipe", "ignore", "pipe"] });
  const stderrChunks: string[] = [];
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderrChunks.push(chunk));
  const exited = new Promise<{ code: number | null; spawnError?: Error }>((resolve) => {
    child.once("error", (spawnError) => resolve({ code: null, spawnError }));
    child.once("close", (code) => resolve({ code }));
  });

  const progress = { receivedBytes: 0, clientFailed: false };
  body.once("error", () => { progress.clientFailed = true; });
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      progress.receivedBytes += chunk.length;
      stallTimer.refresh();
      done(null, chunk);
    },
  });
  const stallTimer = setTimeout(() => {
    progress.clientFailed = true;
    meter.destroy(new Error("upload stalled"));
    child.kill("SIGKILL");
  }, UPLOAD_STALL_MS);
  const pipeError = await pipeline(body, meter, child.stdin).then(
    () => null,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
  const { code, spawnError } = await exited;
  clearTimeout(stallTimer);

  if (spawnError) throw runnerUnreachable(spawnError);
  if (pipeError && progress.clientFailed) throw pipeError;
  if (code !== 0) throw runnerUnreachable(new HostExecError(stderrChunks.join("").trim() || `command exited with code ${code}`));
  if (pipeError) throw pipeError;
  if (progress.receivedBytes !== declaredBytes) throw new Error("upload ended before the whole file arrived");
}

export async function uploadCardFile(
  cardId: string,
  originalName: string | undefined,
  body: Readable,
  declaredBytes: number,
  by?: string,
): Promise<{ path: string }> {
  const { card } = await getCardWithProject(cardId);
  if (!originalName) throw new Error("file name is required");
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 1) throw new Error("file size is required");
  if (declaredBytes > UPLOAD_MAX_BYTES) throw new Error("file is larger than 1 GB");

  const name = sanitizeUploadName(originalName);
  const destDir = `/work/.uploads/${card.id}`;
  const destPath = `${destDir}/${Date.now()}-${name}`;
  assertSafeRemotePath(destPath);

  await streamUploadIntoRunner(
    buildUploadCommand({ containerName: config.runner.container, destDir, destPath, bytes: declaredBytes }),
    body,
    declaredBytes,
  );
  logger.info(
    { audit: true, action: "card.upload", card: card.worktreeSlug, file: name, bytes: declaredBytes, by },
    "file uploaded into the card workspace",
  );
  return { path: destPath };
}

/* ------------------------------------------------- reading an upload back out of the runner */

/**
 * What the panel serves an upload back as, by extension.
 *
 * An upload goes INTO the runner and the message carries its path — which is all Claude needs, and
 * nothing at all for the person who attached it: the bubble read `/work/.uploads/…/shot.png` and
 * there was no way to look at what had just been sent. Images were the first case; documents (a
 * DP admission with seven PDFs, 2026-11-04) were the second — the bubble printed seven paths.
 *
 * This table is what keeps serving them boring: only these types open IN the browser, each with the
 * type it actually is, none of them able to run anything in the panel's origin. Every other
 * extension still comes back, but as `application/octet-stream` + attachment (see
 * `uploadServedInline`): a download, never a page — an `.html` or `.svg` attached to a card cannot
 * become a script on the panel's origin.
 */
const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  csv: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  json: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  // Audio plays in the chat's <audio>; none of these types executes anything on the panel's origin.
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  webm: "audio/webm",
  flac: "audio/flac",
};

/** Anything not in the table: bytes to save, never something the browser renders. */
const UPLOAD_DOWNLOAD_TYPE = "application/octet-stream";

const UPLOAD_FILE_RE = new RegExp(`^\\d+-${UPLOAD_NAME_SOURCE}$`);

/**
 * The content type for an upload name, or `null` when the name is not one this server writes. A
 * well-formed name with an extension outside the table is a download (`application/octet-stream`).
 * PURE, TOTAL.
 */
export function uploadContentType(file: string): string | null {
  const name = String(file ?? "");
  if (!UPLOAD_FILE_RE.test(name) || name.includes("..")) return null;
  const ext = name.slice(name.lastIndexOf(".") + 1);
  return UPLOAD_CONTENT_TYPES[ext] ?? UPLOAD_DOWNLOAD_TYPE;
}

/** Whether a served type opens in the tab (`inline`) or is saved (`attachment`). PURE, TOTAL. */
export function uploadServedInline(contentType: string): boolean {
  return contentType !== UPLOAD_DOWNLOAD_TYPE;
}

/**
 * What a `Range` header asks of an upload, before anyone knows its size: from `start` to `end`
 * (open when `end` is null), or the last `suffix` bytes. `null` = serve the whole file with 200.
 *
 * Why the route speaks Range at all: an attached voice note came back as `0:00 / 0:00` with a dead
 * seek bar, and Safari would not play it. An Ogg has no duration in its header — the browser reads
 * it from the LAST page, asking for it with a suffix range (`bytes=-N`); answered with the whole file
 * it gives up on the duration, and Safari refuses media that is not served by range at all.
 *
 * Only one range is honoured; a multi-range request, another unit, an inverted range (`9-3`) or a
 * number past 2^53 is ignored, and the whole file goes with 200 — which RFC 9110 §14.2 allows for
 * any range it does not understand. The numbers go into the read script as bare digits. PURE, TOTAL.
 */
export type UploadRangeRequest = { start: number; end: number | null } | { suffix: number };

export function parseUploadRange(header: string | undefined): UploadRangeRequest | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  const [first, last] = [m[1] === "" ? null : Number(m[1]), m[2] === "" ? null : Number(m[2])];
  if ([first, last].some((n) => n !== null && !Number.isSafeInteger(n))) return null;
  if (first === null) return { suffix: last as number };
  if (last !== null && last < first) return null;
  return { start: first, end: last };
}

/** Heredoc delimiter of the upload-read script — a reserved word, never derived from input. */
const READ_DELIM = "VIBEHUB_READ";

/**
 * The part of the upload-read script that runs inside the runner, separate so a test can run it
 * against a real file. It answers a first line `<size> <start> <end>` (or `<size> -` when the range
 * falls outside the file) and then the slice as base64 — the transport is a text stdout, so the bytes
 * travel encoded.
 *
 * The slice is cut HERE, not in the panel: reading the whole file to answer the few KB the player
 * asks for would run a full `base64` of up to 10 MB in the shared runner for every range (§8). The
 * size has to be known to clamp the range, so `stat` comes first in the same exec. `test -f` makes a
 * missing file a non-zero exit rather than an empty answer. PURE/testable.
 */
export function buildUploadReadBody(remotePath: string, range: UploadRangeRequest | null): string[] {
  assertSafeRemotePath(remotePath);
  const path = shQuote(remotePath);
  const clamp =
    range === null
      ? ["start=0", "end=$((size - 1))"]
      : "suffix" in range
        ? [
            `n=${range.suffix}`,
            `if [ "$n" -eq 0 ] || [ "$size" -eq 0 ]; then echo "$size -"; exit 0; fi`,
            "start=$(( size > n ? size - n : 0 ))",
            "end=$((size - 1))",
          ]
        : [
            `start=${range.start}`,
            range.end === null ? "end=$((size - 1))" : `end=$(( ${range.end} < size - 1 ? ${range.end} : size - 1 ))`,
            `if [ "$start" -ge "$size" ]; then echo "$size -"; exit 0; fi`,
          ];
  return [
    "set -e",
    `test -f ${path}`,
    `size=$(stat -c %s ${path})`,
    ...clamp,
    'echo "$size $start $end"',
    `tail -c +$((start + 1)) ${path} | head -c $((end - start + 1)) | base64 -w0`,
  ];
}

/** The whole upload-read script, run on the host: the body above inside the runner container. PURE. */
export function buildReadUploadScript(
  containerName: string,
  remotePath: string,
  range: UploadRangeRequest | null = null,
): string {
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${READ_DELIM}'`,
    ...buildUploadReadBody(remotePath, range),
    READ_DELIM,
  ].join("\n");
}

/**
 * One upload (image, document, audio), back out of the runner, for the chat to show, open or play —
 * whole, or the slice a `Range` asked for. `range` in the answer is what was served: `null` for the
 * whole file, `{ start, end }` for a slice, `"unsatisfiable"` for a range past the end (416). The card
 * is resolved first so the path can only ever be built from a card that exists — the id in the URL
 * never reaches the filesystem as text.
 */
export async function readCardUpload(
  cardId: string,
  file: string,
  rangeRequest: UploadRangeRequest | null = null,
): Promise<{
  body: Buffer;
  contentType: string;
  size: number;
  range: { start: number; end: number } | "unsatisfiable" | null;
}> {
  const contentType = uploadContentType(file);
  if (!contentType) throw new Error("upload not found");
  const card = await getCard(cardId);
  if (!card) throw new Error("card not found");

  const remotePath = `/work/.uploads/${card.id}/${file}`;
  let stdout: string;
  try {
    ({ stdout } = await hostExecutor().runScript(
      buildReadUploadScript(config.runner.container, remotePath, rangeRequest),
      { timeoutMs: 30_000 },
    ));
  } catch (err) {
    // A file that is not there is the ordinary case (a deleted card, a cleaned-up runner), not an
    // outage: the chat falls back to printing the path, and nothing is worth a 502 here.
    throw new Error("upload not found", { cause: err });
  }
  const newline = stdout.indexOf("\n");
  const head = /^(\d+) (?:(\d+) (\d+)|-)$/.exec((newline < 0 ? stdout : stdout.slice(0, newline)).trim());
  if (!head) throw new Error("upload not found");
  const size = Number(head[1]);
  if (size === 0 || size > UPLOAD_SERVE_MAX_BYTES) throw new Error("upload not found");
  if (head[2] === undefined) return { body: Buffer.alloc(0), contentType, size, range: "unsatisfiable" };

  const b64 = stdout.slice(newline + 1).replace(/\s+/g, "");
  if (!b64 || !B64_RE.test(b64)) throw new Error("upload not found");
  const body = Buffer.from(b64, "base64");
  const [start, end] = [Number(head[2]), Number(head[3])];
  if (body.length !== end - start + 1) throw new Error("upload not found");
  return { body, contentType, size, range: rangeRequest ? { start, end } : null };
}

/* ------------------------------------------------------- the uploads sweep */

/**
 * How long an attached image is kept.
 *
 * SIX MONTHS is not a guess at what matters — it is the number that makes this sweep free to turn
 * on. Measured on the install the day it was written: 103 MB of uploads, 206 files, NOTHING older
 * than sixty days, on a disk with 226 GB free — and the repository clones and worktrees next door
 * were sixty times larger. So the sweep deletes nothing today and will not for months; it exists
 * to cap a number that only ever grows, not to reclaim one that hurts.
 *
 * What is lost when it finally fires is the THUMBNAIL of a months-old conversation: the bubble
 * falls back to printing the path (see `UploadedImage`), which is still what was attached. That is
 * the whole reason the fallback was built before this was.
 */
export const UPLOAD_RETENTION_DAYS = 180;

/** Heredoc delimiter of the uploads sweep — a reserved word, never derived from input. */
const SWEEP_DELIM = "VIBEHUB_SWEEP";

/**
 * Script that deletes uploads older than `days` and then the directories left empty.
 *
 * `-mtime +N` is whole days, which is what a retention measured in months wants. The `|| true` on
 * the whole thing is deliberate: a runner mid-restart, a directory being written to as we walk it
 * — none of that is worth an error, the next pass gets it. PURE/testable.
 */
export function buildUploadSweepScript(containerName: string, days: number): string {
  if (!Number.isInteger(days) || days < 1) throw new Error(`invalid retention: ${days}`);
  return [
    "set -e",
    `docker exec -i ${shQuote(containerName)} bash -s <<'${SWEEP_DELIM}'`,
    "if [ -d /work/.uploads ]; then",
    `  find /work/.uploads -mindepth 2 -type f -mtime +${days} -delete 2>/dev/null || true`,
    "  find /work/.uploads -mindepth 1 -maxdepth 1 -type d -empty -delete 2>/dev/null || true",
    "fi",
    SWEEP_DELIM,
  ].join("\n");
}

/**
 * Deletes the uploads nobody can have wanted for six months. Best-effort and silent about it: a
 * runner that is down means the sweep waits for the next pass, which is a day away and fine.
 */
export async function sweepCardUploads(days: number = UPLOAD_RETENTION_DAYS): Promise<void> {
  try {
    await hostExecutor().runScript(buildUploadSweepScript(config.runner.container, days), {
      timeoutMs: 120_000,
    });
  } catch (err) {
    logger.warn({ detail: (err as Error).message }, "the uploads sweep did not run this pass");
  }
}

/** Heredoc delimiter of the kill script — a reserved word, never derived from input. */
const KILL_DELIM = "VIBEHUB_KILL";
/**
 * What the kill script prints, followed by the session name, once that session is gone (killed, or
 * already absent). A run cut short — a timeout halfway through a big batch — still says how far it
 * got, instead of leaving the caller to guess between "all" and "none".
 */
const SESSION_ENDED_MARKER = "vibehub-session-ended";

/* ----------------------------------------------------- session-kill hooks */

/**
 * Listeners told whenever a card's session is being ENDED (pause, hibernate, restart, delete,
 * model/account switch — every caller of `killCardSession`). Registration instead of an import so
 * the SDK driver manager can hang its per-card driver's life on the same rule without a
 * workspace → sdk → chat → maestro → workspace import cycle.
 */
type CardSessionKillListener = (cardId: string) => void;
const cardSessionKillListeners = new Set<CardSessionKillListener>();

/** Register a listener for card-session kills. Returns the unsubscribe. */
export function onCardSessionKill(listener: CardSessionKillListener): () => void {
  cardSessionKillListeners.add(listener);
  return () => cardSessionKillListeners.delete(listener);
}

/* ------------------------------------------------------- in-use probes */

/**
 * Probes that answer "someone is USING this card right now, do not hibernate it".
 *
 * The incident (production, 2026-09-17): a card whose whole conversation lives in the NATIVE CHAT
 * never touches tmux, so nothing refreshed its `statusAt`/`openedAt` — and `openedAt` is stamped
 * on the FIRST open and never re-stamped. The idle sweep therefore read a card the person was
 * typing into as "sem sinal de vida há 3 horas" and hibernated it, killing the SDK driver under a
 * live conversation, every five minutes. Registered (not imported) for the same reason the
 * session-kill hook is: the sdk manager must not create an import cycle.
 */
type CardInUseProbe = (cardId: string) => boolean;
const cardInUseProbes = new Set<CardInUseProbe>();

/** Register a probe that vetoes hibernating a card. Returns the unsubscribe. */
export function onCardInUseProbe(probe: CardInUseProbe): () => void {
  cardInUseProbes.add(probe);
  return () => cardInUseProbes.delete(probe);
}

/** Is any registered probe claiming this card? A probe that throws is ignored, never fatal. */
export function isCardInUse(cardId: string): boolean {
  for (const probe of cardInUseProbes) {
    try {
      if (probe(cardId)) return true;
    } catch (err) {
      logger.warn({ card: cardId, detail: (err as Error).message }, "card in-use probe failed (continuing)");
    }
  }
  return false;
}

/** Tell every listener a card's session is being ended. Best-effort: a listener cannot break the kill. */
export function notifyCardSessionKill(cardId: string): void {
  for (const listener of cardSessionKillListeners) {
    try {
      listener(cardId);
    } catch (err) {
      logger.warn({ card: cardId, detail: (err as Error).message }, "card-session kill listener failed (continuing)");
    }
  }
}

/**
 * Script that ends tmux sessions AND the whole process tree of their panes.
 *
 * `tmux kill-session` alone is how `claude` processes leaked in production: it hands the pane a
 * SIGHUP, and a process that survives it (or a descendant in another process group) is reparented
 * to PID 1 and keeps running — the runner accumulated ~180 orphaned `claude` processes that ran
 * for days. So every path that ends or replaces a card terminal (pause, hibernate, restart,
 * restart-all, delete, model/account switch) goes through this: collect every DESCENDANT of each
 * pane (one `ps` snapshot walked in awk — pgrep is not guaranteed in the image), SIGTERM the tree,
 * kill the sessions, then SIGKILL whatever survived the grace second.
 *
 * Best-effort by construction: a session that is already gone, a pane with no children or a pid
 * that died mid-way are all fine (`2>/dev/null` + `|| true` + the final `true`). Session names come
 * from the BOARD (derived from the card id) and are shell-quoted on top of that. PURE/testable.
 */
export function buildKillSessionScript(containerName: string, sessions: string[]): string {
  return [
    `docker exec -i ${shQuote(containerName)} bash -s <<'${KILL_DELIM}'`,
    ...killSessionLines(sessions),
    "true",
    KILL_DELIM,
  ].join("\n");
}

/**
 * The body of {@link buildKillSessionScript}, to run INSIDE the container — shared with the purge
 * script, which ends the card's sessions in its own exec right before erasing (see
 * {@link purgeCardWorkspace}). Every line is `|| true`-shaped. PURE.
 */
function killSessionLines(sessions: readonly string[]): string[] {
  return [
    // Every pid whose ancestry reaches a pane pid, panes included. One ps snapshot per pane; awk
    // walks each pid up the ppid chain (pgrep is not guaranteed in the image). A pid whose chain
    // ends elsewhere (0/1) is not printed.
    'PIDS=""',
    ...sessions.map(
      (s) =>
        `for pane in $(tmux list-panes -s -t ${shQuote(s)} -F '#{pane_pid}' 2>/dev/null); do ` +
        `PIDS="$PIDS $(ps -eo pid=,ppid= 2>/dev/null | awk -v r="$pane" '{pp[$1]=$2} END {for (p in pp) {q=p; while ((q in pp) && q != r) q=pp[q]; if (q == r) print p}; print r}')"; ` +
        "done",
    ),
    // TERM first (graceful, while the tree still exists as captured), then the sessions...
    '[ -n "$PIDS" ] && kill -TERM $PIDS 2>/dev/null || true',
    ...sessions.map((s) => `tmux kill-session -t ${shQuote(s)} 2>/dev/null || true; echo ${SESSION_ENDED_MARKER} ${shQuote(s)}`),
    // ...then KILL whatever ignored both the TERM and tmux's HUP (claude did, in production).
    'if [ -n "$PIDS" ]; then sleep 1; kill -KILL $PIDS 2>/dev/null || true; fi',
  ];
}

/**
 * A stdout reader for the kill script: calls `onEnded` with each session the script reports gone
 * (see SESSION_ENDED_MARKER). Chunks arrive cut anywhere, so a partial line waits for the rest.
 */
function sessionEndedReader(onEnded: (session: string) => void): (chunk: string) => void {
  let partial = "";
  const prefix = `${SESSION_ENDED_MARKER} `;
  return (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith(prefix)) onEnded(line.slice(prefix.length));
  };
}

/** One card or several, as a list. PURE. */
function cardList(cards: Card | readonly Card[]): readonly Card[] {
  return "tmuxSession" in cards ? [cards] : cards;
}

export interface KillSessionOpts {
  /** Also the `-sh` session of the Shell button. */
  includeShell?: boolean;
  /**
   * Told each session as the runner reports it gone — DURING the run, so a batch that fails halfway
   * (a timeout after ending part of it) still says which ones it did end.
   */
  onSessionEnded?: (session: string) => void;
}

/**
 * Kills the tmux session of one card — or of SEVERAL, in ONE docker exec — and THROWS when the
 * runner could not be told to. Session names come from the BOARD (derived from the id), never from
 * input. `includeShell` also kills the `-sh` session of the Shell button (the suffix is derived
 * HERE). The whole PROCESS TREE of each pane dies with the session (see buildKillSessionScript).
 *
 * Several cards go in one script on purpose: "restart everything" used to fire one `docker exec`
 * per card at the runner simultaneously — thirty of them for thirty cards, each with its own
 * one-second grace — which is the burst the purge's sequential loop exists to avoid.
 */
export async function killCardSessionOrThrow(
  cards: Card | readonly Card[],
  opts: KillSessionOpts = {},
): Promise<void> {
  const list = cardList(cards);
  if (list.length === 0) return;
  // FIRST the listeners: the SDK driver manager ends the card's driver here, so every pause /
  // hibernate / restart / delete / switch that kills the tmux session kills the driver too.
  for (const card of list) notifyCardSessionKill(card.id);
  const sessions = list.flatMap((card) =>
    opts.includeShell ? [card.tmuxSession, `${card.tmuxSession}-sh`] : [card.tmuxSession],
  );
  // The per-pane walk is a `ps` + awk each: a big batch gets headroom instead of a fixed ceiling.
  const timeoutMs = Math.max(30_000, sessions.length * 2_000);
  const onChunk = opts.onSessionEnded ? sessionEndedReader(opts.onSessionEnded) : undefined;
  await hostExecutor().runScript(buildKillSessionScript(config.runner.container, sessions), { timeoutMs, onChunk });
}

/**
 * {@link killCardSessionOrThrow}, BEST-EFFORT — pause, hibernate, restart, model/account switch: a
 * runner that is missing or a host that is down is logged and ignored, because the session it would
 * have killed is just as unreachable. Resolves `false` when the run did not complete — which, for a
 * batch, may be HALFWAY: a caller that counts uses {@link restartCardSessions} instead.
 */
export async function killCardSession(
  cards: Card | readonly Card[],
  opts: KillSessionOpts = {},
): Promise<boolean> {
  try {
    await killCardSessionOrThrow(cards, opts);
    return true;
  } catch (e) {
    const slugs = cardList(cards).map((c) => c.worktreeSlug);
    logger.warn({ cards: slugs, detail: (e as Error).message }, "kill-session failed (best-effort, continuing)");
    return false;
  }
}

/* ------------------------------------------------------------------ probe */

/**
 * What the runner says about a card's tmux session RIGHT NOW:
 *  - `busy`: Claude is generating (the pane footer carries its "esc to interrupt" hint);
 *  - `idle`: the session is there but nothing is running — a prompt, a menu (the "Resume from
 *    summary" screen), a permission dialog, or a bare shell after Claude exited;
 *  - `gone`: no such tmux session (the runner restarted, or something killed it);
 *  - `unknown`: the runner could not be reached — the caller decides what to do with that.
 */
export type SessionState = "busy" | "idle" | "gone" | "unknown";

/**
 * The marker Claude Code prints in the pane footer WHILE it is generating ("· esc to interrupt ·").
 * It is absent from every idle screen — the plain prompt, the resume menu, a permission question —
 * which is exactly the distinction the board needs and the status hooks cannot always give it: a
 * card parked on the resume menu never fires a Stop hook, so its dot stays green forever.
 */
const BUSY_MARKER = "esc to interrupt";

/** How many lines of the pane bottom to look at: the footer, not the conversation. PURE. */
const PANE_TAIL_LINES = 12;

/** Parses one `<session> <state>` line of the probe output. PURE. */
export function parseProbeOutput(stdout: string): Map<string, SessionState> {
  const out = new Map<string, SessionState>();
  for (const line of String(stdout ?? "").split("\n")) {
    const m = /^(\S+) (busy|idle|gone)$/.exec(line.trim());
    if (m?.[1] && m[2]) out.set(m[1], m[2] as SessionState);
  }
  return out;
}

/**
 * Script that asks the runner what each tmux session is DOING: `gone` when tmux does not know it,
 * `busy` when the bottom of the pane carries Claude's "esc to interrupt" footer, `idle` otherwise.
 * Read-only (has-session + capture-pane) — it never touches the session. Session names come from
 * the BOARD (derived from the card id) and are shell-quoted on top of that. PURE/testable.
 */
export function buildSessionProbeScript(containerName: string, sessions: string[]): string {
  const inner =
    'for s in "$@"; do ' +
    'if tmux has-session -t "$s" 2>/dev/null; then ' +
    `if tmux capture-pane -p -t "$s" 2>/dev/null | tail -n ${PANE_TAIL_LINES} | grep -qi ${shQuote(BUSY_MARKER)}; then ` +
    'echo "$s busy"; else echo "$s idle"; fi; ' +
    'else echo "$s gone"; fi; done';
  return `docker exec ${shQuote(containerName)} sh -c ${shQuote(inner)} _ ${sessions.map(shQuote).join(" ")}`;
}

/**
 * PROBES several sessions in ONE round trip to the runner. A host/runner failure is NOT an error
 * here: every session comes back `unknown` and the caller keeps the conservative behaviour (a card
 * the board believes is working stays a PENDING pause instead of being cut off).
 */
export async function probeSessions(sessions: string[]): Promise<Map<string, SessionState>> {
  const names = sessions.filter((s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s));
  if (names.length === 0) return new Map();
  try {
    const { stdout } = await hostExecutor().runScript(
      buildSessionProbeScript(config.runner.container, names),
      { timeoutMs: 30_000 },
    );
    return parseProbeOutput(stdout);
  } catch (e) {
    logger.warn({ detail: (e as Error).message, sessions: names.length }, "session probe failed (treated as unknown)");
    return new Map();
  }
}

/** The state of ONE card's session, `unknown` when the runner could not answer. */
export async function probeCardSession(card: Pick<Card, "tmuxSession">): Promise<SessionState> {
  return (await probeSessions([card.tmuxSession])).get(card.tmuxSession) ?? "unknown";
}

function nativeChatTurnRunning(cardId: string): boolean {
  return cardDriverActivity(cardId) === "turn";
}

/**
 * PURE decision: does this pause have to take effect RIGHT NOW, ignoring the dot the board is
 * showing? Yes whenever the runner CONTRADICTS a `working` dot — the session is idle (parked on a
 * menu, a permission prompt or a bare shell) or gone. `busy` and `unknown` keep the polite
 * behaviour: let Claude finish and pause afterwards. PURE/testable.
 */
export function pauseMustBeEffective(status: CardStatus | null | undefined, state: SessionState): boolean {
  if (status !== "working") return true; // idle by the board's own reckoning
  return state === "idle" || state === "gone";
}

async function decidePauseEffective(cardId: string, before: Card | undefined): Promise<boolean | undefined> {
  if (nativeChatTurnRunning(cardId)) return false;
  if (before?.status !== "working" || !hasLiveSession(before)) return undefined;
  const sessionState = await probeCardSession(before);
  return pauseMustBeEffective(before.status, sessionState) && !nativeChatTurnRunning(cardId);
}

/**
 * PAUSES the card (POST /api/cards/:id/pause and the drag into the "paused" column): the board goes
 * first (registryPauseCard — a card that does not exist or was never opened THROWS before the host
 * is touched), and the tmux session only dies NOW if the pause was EFFECTIVE (idle card → `pausedAt`
 * stamped): both sessions are killed (claude and shell), the Claude process dies, zero consumption.
 * A card that is GENUINELY working is a PENDING pause (registryPauseCard does not stamp `pausedAt`):
 * the session stays ALIVE and the status hook ends it when Claude finishes — "let it finish, then
 * pause", so work in progress is never interrupted.
 * Resuming is just opening the card (see `resumeCard`): the attach recreates the session with
 * `claude -c` and comes back to the same conversation.
 */
export async function pauseCard(cardId: string, by?: string): Promise<Card> {
  const before = await getCard(cardId);
  const effective = await decidePauseEffective(cardId, before);
  const card = await registryPauseCard(cardId, { effective });
  if (card.pausedAt) {
    // EFFECTIVE pause (the card was idle): end the sessions right away.
    await killCardSession(card, { includeShell: true });
    logger.info(
      { audit: true, action: "card.pause", card: card.worktreeSlug, session: card.tmuxSession, forced: effective === true, by },
      "card paused — tmux sessions ended in the runner",
    );
  } else {
    // PENDING pause (working card): the session lives on until Claude finishes; the hook ends it.
    logger.info(
      { audit: true, action: "card.pause.pending", card: card.worktreeSlug, session: card.tmuxSession, by },
      "card moved to paused as a pending pause — the session runs until Claude finishes",
    );
  }
  return card;
}

/**
 * RESUMES a paused card — the drag OUT of the "paused" column, and anything else that means "work
 * on this again". It is exactly an open (the workspace script is idempotent: the clone and the
 * worktree are already there, so it only recreates the tmux session with `claude -c`, back in the
 * same conversation) and `applyOpenTerminal` clears `pausedAt`, which is what makes the card live
 * again for the board, for restart-all and for the maestro.
 *
 * It does NOT force a column: the caller has already moved the card where the user dropped it, and
 * `columnAfterOpen` leaves every column except `backlog`/`paused` alone.
 */
export async function resumeCard(cardId: string, by?: string): Promise<Card> {
  const card = await openCard(cardId, by);
  logger.info(
    { audit: true, action: "card.resume", card: card.worktreeSlug, session: card.tmuxSession, by },
    "card resumed — the tmux session is back in the runner",
  );
  return card;
}

/**
 * HIBERNATES the card (the idle sweep, and POST /api/cards/:id/hibernate): the board goes first
 * (`registryHibernateCard` refuses anything that is not an IDLE live session and answers undefined),
 * then both tmux sessions die — Claude and the Shell — so the card stops costing a process.
 *
 * It is deliberately NOT a pause: the column and the position are untouched. A card you abandoned in
 * "Waiting" stays in Waiting, where you left it, and only loses its dot. Reopening it is enough to
 * bring it back — the attach recreates the session with `claude -c`, in the same conversation.
 *
 * Returns the card when it hibernated, or undefined when there was nothing to hibernate (never
 * opened, already paused/hibernated, or `working`, which is a task in flight).
 */
export async function hibernateCard(cardId: string, by?: string): Promise<Card | undefined> {
  const card = await registryHibernateCard(cardId);
  if (!card) return undefined;
  await killCardSession(card, { includeShell: true });
  logger.info(
    { audit: true, action: "card.hibernate", card: card.worktreeSlug, session: card.tmuxSession, by },
    "card hibernated — tmux sessions ended in the runner, the card stayed where it was on the board",
  );
  return card;
}

/**
 * PURE selection of the PENDING pauses the runner contradicts: cards sitting in `paused` with a
 * session still alive whose probe says `idle` or `gone`. `busy` (Claude really is generating) and
 * `unknown` (the runner did not answer) are left alone — the pause stays pending, which is the
 * conservative side of the trade. PURE/testable.
 */
export function overduePauses<T extends Pick<Card, "tmuxSession">>(
  pending: T[],
  states: Map<string, SessionState>,
): T[] {
  return pending.filter((c) => {
    const state = states.get(c.tmuxSession) ?? "unknown";
    return state === "idle" || state === "gone";
  });
}

/**
 * RECONCILES the pending pauses — the loop the status hooks cannot close on their own.
 *
 * A pending pause is carried out by the Stop hook (applyCardStatus). But a session can stop being
 * busy WITHOUT ever firing that hook: Claude parked on the "Resume from summary" menu, on a
 * permission question nobody answered, killed by a restart, or gone with the runner. Those cards sit
 * in `paused` — the column that means "not running" — with a live session and a green dot, forever.
 *
 * So every tick this asks the runner about them in ONE round trip and finishes the pause for the
 * ones that are no longer working: stamps `pausedAt`, clears the dot, kills both tmux sessions.
 * Best-effort by construction (a runner that is down answers `unknown` and nothing is touched).
 * Returns how many pauses it carried out.
 */
export async function reconcilePausedCards(): Promise<number> {
  const pending = (await listAllCards()).filter(
    (card) => card.column === "paused" && hasLiveSession(card) && !nativeChatTurnRunning(card.id),
  );
  if (pending.length === 0) return 0;
  const states = await probeSessions(pending.map((c) => c.tmuxSession));
  const overdue = overduePauses(pending, states).filter((card) => !nativeChatTurnRunning(card.id));
  for (const card of overdue) {
    try {
      const paused = await registryPauseCard(card.id, { effective: true });
      if (paused.pausedAt) await killCardSession(paused, { includeShell: true });
      logger.info(
        {
          audit: true, action: "card.pause.reconciled", card: card.worktreeSlug,
          session: card.tmuxSession, state: states.get(card.tmuxSession),
        },
        "pending pause carried out by the reconciler — the session was not working any more",
      );
    } catch (e) {
      logger.warn(
        { card: card.worktreeSlug, detail: (e as Error).message },
        "could not carry out a pending pause (best-effort, will retry next tick)",
      );
    }
  }
  return overdue.length;
}

/** How often the reconciler looks at the pending pauses. */
export const PAUSE_RECONCILE_MS = 60_000;

/**
 * Starts the pending-pause reconciler and returns the function that stops it. The timer is
 * `unref`'d so it never keeps the process (or a test run) alive, and one tick never overlaps the
 * next. Called from the server's entry point — not from `buildServer`, so importing the app in a
 * test does not start background work.
 */
export function startPauseReconciler(intervalMs: number = PAUSE_RECONCILE_MS): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await reconcilePausedCards();
    } catch (e) {
      logger.warn({ detail: (e as Error).message }, "pause reconciler tick failed (continuing)");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * When a card was last ALIVE: the newest of the last hook report, the last time a PERSON typed into
 * it (terminal keystrokes AND native-chat messages both stamp `humanActiveAt`) and the first open.
 * Not `updatedAt` — renaming a card or dragging it between columns is something a HUMAN did to the
 * board, not a sign that the conversation is warm, and counting it would keep a dead terminal
 * looking busy.
 *
 * `humanActiveAt` is in here because of the hibernation incident: `openedAt` is stamped ONCE, on
 * the first open ever, and the native chat never moves the hook-reported `statusAt` — so a card
 * someone had been chatting with all afternoon measured as idle since the day it was created. PURE.
 */
export function lastActivityAt(card: Pick<Card, "statusAt" | "openedAt" | "humanActiveAt" | "activityAt">): number {
  return Math.max(card.statusAt ?? 0, card.openedAt ?? 0, card.humanActiveAt ?? 0, card.activityAt ?? 0);
}

/**
 * PURE selection for the idle sweep: live sessions that are NOT `working` and whose last sign of
 * life is older than `idleMs`. `working` is excluded whatever the clock says — a long task is not an
 * abandoned one, and the hooks stop talking while Claude thinks.
 *
 * `idleMs <= 0` selects no OPEN card: that is how the setting spells "never hibernate". Cards in `done`
 * follow `DONE_HIBERNATE_MS` instead. PURE/testable.
 */
export function cardsToHibernate<
  T extends Pick<Card, "id" | "openedAt" | "pausedAt" | "hibernatedAt" | "status" | "statusAt" | "humanActiveAt" | "activityAt" | "central"> & { column?: Card["column"] },
>(
  cards: T[],
  now: number,
  idleMs: number,
  inUse: (cardId: string) => boolean = () => false,
): T[] {
  return cards.filter((c) => {
    if (cardRegistry.isCentralCard(c)) return false;
    if (!hasLiveSession(c)) return false;
    const silentFor = now - lastActivityAt(c);
    // A FINISHED card is put to sleep on its own, short clock — whatever the idle setting says, and
    // even with a `working` status: an agent that concludes its own card does it mid-turn, and the
    // status the board kept can be the last `working` that never got its idle report. Silence is
    // what counts: every hook of a really running turn moves `statusAt`. Without this, concluded
    // cards kept a Claude (two, with the native chat) alive in the runner for days. The native-chat
    // veto does not apply either: the driver of a finished card is exactly what is being collected,
    // and a message typed into it moves `humanActiveAt`, which restarts this clock.
    if (c.column === "done") return silentFor >= DONE_HIBERNATE_MS;
    return idleMs > 0 && c.status !== "working" && !inUse(c.id) && silentFor >= idleMs;
  });
}

/** How long a card in `done` may stay silent before its session is put to sleep. */
export const DONE_HIBERNATE_MS = 60 * 60_000;

/** True while a {@link sweepIdleCards} pass is on its way through the cards. */
let idleSweepRunning = false;

/**
 * THE IDLE SWEEP (a timer in `index.ts`, every few minutes): hibernates every card whose terminal has
 * been silent for longer than `idleHibernateMinutes`. Best-effort per card — a runner that is down
 * must not stop the rest — and it reads the setting on EVERY pass, so changing it takes effect at the
 * next sweep instead of at the next restart. Returns how many cards went cold.
 *
 * ONE PASS AT A TIME: the timer is a plain `setInterval`, and a pass hibernates card by card — with
 * a slow runner it can outlast the interval. A tick that lands mid-pass does nothing (returns 0):
 * a second pass would select the same cards and race the first onto the same runner.
 */
export async function sweepIdleCards(now: number = Date.now()): Promise<number> {
  if (idleSweepRunning) return 0;
  idleSweepRunning = true;
  try {
    return await sweepIdleCardsOnce(now);
  } finally {
    idleSweepRunning = false;
  }
}

async function sweepIdleCardsOnce(now: number): Promise<number> {
  const { idleHibernateMinutes } = await getSettings();
  const idleMs = Math.max(0, Number(idleHibernateMinutes) || 0) * 60_000;
  if (idleMs <= 0) return 0;
  // `isCardInUse` is the veto a LIVE native chat casts (the sdk manager registers it): hibernating
  // a card kills its driver, and killing the driver under someone who is mid-conversation is what
  // ate their message. The driver's own idle stop (DRIVER_IDLE_MS) releases the veto later.
  const candidates = cardsToHibernate(await listAllCards(), now, idleMs, isCardInUse);
  if (candidates.length === 0) return 0;
  // The board's clocks say "silent"; ASK THE RUNNER before killing anything. The status hooks are a
  // network call from the runner back to us, and when they cannot reach the back (a public URL on a
  // dead blue/green port — production, 21/10/2026) a Claude in the middle of a task looks exactly like
  // an abandoned one. A pane showing Claude generating (`busy`) or a runner that did not answer
  // (`unknown`) is spared; only `idle`/`gone` go to sleep. One round trip for the whole list.
  const states = await probeSessions(candidates.filter((c) => c.column !== "done").map((c) => c.tmuxSession));
  const spared = candidates.filter((c) => {
    if (c.column === "done") return false;
    const state = states.get(c.tmuxSession) ?? "unknown";
    return state === "busy" || state === "unknown";
  });
  for (const c of spared) {
    logger.warn(
      { card: c.worktreeSlug, session: c.tmuxSession, state: states.get(c.tmuxSession) ?? "unknown", status: c.status ?? null },
      "idle sweep spared a card the board saw as silent: the runner says it is busy (or could not tell) — status hooks may not be reaching the back",
    );
    await markCardActivity(c.id).catch(() => undefined);
  }
  const target = candidates.filter((c) => !spared.includes(c));
  if (target.length === 0) return 0;
  // ONE CARD AT A TIME, like the purge: a background timer has no one waiting on it, and firing a
  // docker exec per cold card at the runner at once is a burst for nothing. Best-effort per card.
  let hibernated = 0;
  for (const c of target) {
    try {
      if (await hibernateCard(c.id, "idle-sweep")) hibernated += 1;
    } catch (err) {
      logger.warn({ card: c.worktreeSlug, detail: (err as Error).message }, "idle sweep could not hibernate a card (continuing)");
    }
  }
  logger.info(
    { audit: true, action: "card.sweepIdle", idleMinutes: idleHibernateMinutes, candidates: candidates.length, spared: spared.length, hibernated },
    "idle sweep — terminals with no sign of life were hibernated (columns untouched)",
  );
  return hibernated;
}

/**
 * PURE selection of the cards to restart in a "restart everything": the IDLE ones with a live
 * session. Idle = live session (openedAt and not paused) and NOT `working` — restarting a `working`
 * card would INTERRUPT Claude mid-task, so it is left out (only `waiting`/no-status qualify).
 * `preparedAt` alone does not count: the workspace was pre-provisioned but the card was never
 * opened — there is no conversation in progress. PURE/testable.
 */
export function cardsToRestart<T extends Pick<Card, "openedAt" | "pausedAt" | "status">>(cards: T[]): T[] {
  return cards.filter((c) => hasLiveSession(c) && c.status !== "working");
}

/**
 * RESTARTS the card's session (POST /api/cards/:id/restart): kills Claude's tmux session in the
 * runner — it does NOT change the column or the status and does not touch the board. The next
 * terminal connection (attach-or-create) recreates the session with `claude -c`, resuming the SAME
 * conversation — and it is on that start that Claude re-reads the MCPs and the model from the
 * profile (they are only read at startup). An unknown card THROWS (→ 404).
 */
export async function restartCard(cardId: string, by?: string): Promise<Card> {
  const card = await getCard(cardId);
  if (!card) throw new Error("card not found");
  await killCardSession(card);
  logger.info(
    { audit: true, action: "card.restart", card: card.worktreeSlug, session: card.tmuxSession, by },
    "card restarted — tmux session ended in the runner (reopens with claude -c)",
  );
  return card;
}

/**
 * Ends the sessions of SEVERAL cards in one docker exec (best-effort, like {@link restartCard}) and
 * answers how many were restarted — the truth even when the run fails halfway: a completed run
 * ended them all, a cut-short one ended the sessions the runner reported before it was cut. Each
 * card that was restarted gets the same `card.restart` audit line {@link restartCard} writes.
 */
async function restartCardSessions(cards: readonly Card[], by?: string): Promise<number> {
  const reported = new Set<string>();
  const completed = await killCardSession(cards, { onSessionEnded: (session) => reported.add(session) });
  const restarted = completed ? cards : cards.filter((card) => reported.has(card.tmuxSession));
  for (const card of restarted) {
    logger.info(
      { audit: true, action: "card.restart", card: card.worktreeSlug, session: card.tmuxSession, by },
      "card restarted — tmux session ended in the runner (reopens with claude -c)",
    );
  }
  return restarted.length;
}

/**
 * What a model/account switch did to the LIVE session, so the screen can say the truth instead of
 * promising a switch that never reached Claude. `live` = the native chat's driver took the new
 * reasoning level in place: nothing restarted, and the turn in flight goes on already on it.
 */
export type SessionChange = "none" | "restarted" | "pending" | "live";

/**
 * Carries a card's model/account switch INTO the running session.
 *
 * Both are read by Claude only when the PROCESS STARTS (`--model` on the command line, the account's
 * CLAUDE_CONFIG_DIR in the session's environment). Recording the change on the card is therefore
 * only half of it: the terminal reattaches to the very same tmux session (`new-session -A`) and goes
 * on talking to the old model on the old account — which is exactly the bug where a card read "Opus"
 * in the bar while every reply came from Fable.
 *
 * So the session is ended here, the same way `restartCard` does it: the reattach recreates it with
 * the new flag/profile and `claude -c`, in the SAME conversation. A card that is `working` is NOT
 * interrupted — it is flagged (`config`) and the status hook restarts it the moment it goes idle,
 * mirroring what a brain/MCP change does. Nothing to do when the card has no live session: the pin
 * already IS what the next start will use.
 */
export async function applySessionChange(before: Card | undefined, after: Card, by?: string): Promise<SessionChange> {
  const changed =
    (before?.model ?? null) !== (after.model ?? null) ||
    (before?.effort ?? null) !== (after.effort ?? null) ||
    (before?.accountSlug ?? null) !== (after.accountSlug ?? null);
  if (!before || !changed || !hasLiveSession(after)) return "none";
  // ONLY THE INTELLIGENCE changed, on a card whose conversation runs in the native chat: the driver
  // applies it to the live session (`applyFlagSettings`) — no restart, no waiting for the turn to
  // end. The pending restart was the bug (production, 2026-10-27, card review-prs-albert-ee7c): Alto
  // picked mid-turn, the toast said it would apply when Claude finished, and with subagents running
  // in the background the turn never "finished" — the session went on in `medium` and the pill fell
  // back to Médio. A level cleared back to the account default goes live as well (null): the driver
  // clears its flag and puts the account's own level back (restoreAccountEffort in sdk-driver.mjs).
  const effortOnly =
    (before.model ?? null) === (after.model ?? null) &&
    (before.accountSlug ?? null) === (after.accountSlug ?? null);
  const level = after.effort ?? null;
  if (effortOnly && (level === null || isValidEffort(level)) && (await applyLiveEffort(after.id, level))) {
    logger.info(
      { audit: true, action: "card.config.live", card: after.worktreeSlug, effort: level ?? "account-default", by },
      "intelligence switched — applied to the live native chat session, no restart",
    );
    return "live";
  }
  // The driver's answer can take seconds, and a message may have started a turn meanwhile; `after`
  // is a stale copy once the store reloaded the document (the other back of a blue/green deploy).
  // Restarting on that copy killed the turn that just began. A card deleted during the wait took its
  // session with it: nothing left to restart.
  const current = await getCard(after.id);
  if (!current) return "none";
  if (current.status === "working") {
    await markRestartPending(after.id, "config");
    logger.info(
      { audit: true, action: "card.config.pending", card: after.worktreeSlug, model: after.model ?? null, effort: after.effort ?? null, account: after.accountSlug ?? null, by },
      "model/account switched while Claude was working — the session restarts onto it once the card goes idle",
    );
    return "pending";
  }
  await restartCard(after.id, by);
  logger.info(
    { audit: true, action: "card.config.applied", card: after.worktreeSlug, model: after.model ?? null, effort: after.effort ?? null, account: after.accountSlug ?? null, by },
    "model/account switched — the session was ended so the reattach starts Claude with it (claude -c)",
  );
  return "restarted";
}

export async function restartToApplyMcpScope(cardId: string, by?: string): Promise<SessionChange> {
  const card = await getCard(cardId);
  if (!card || !hasLiveSession(card)) return "none";
  if (card.status === "working") {
    await markRestartPending(cardId, "config");
    return "pending";
  }
  await restartCard(cardId, by);
  return "restarted";
}

/**
 * RESTARTS EVERY card with a live session (POST /api/cards/restart-all): kills the tmux sessions of
 * every selected card in ONE docker exec. Best-effort: a host that is down resolves instead of
 * throwing, and the count is what the runner reported ended (see restartCardSessions) — none for a
 * host that was never reached, part of the batch for a run cut short. Used by "apply and restart"
 * for MCP changes, so a change takes effect on what is already running without visiting each card.
 */
export async function restartAllCards(by?: string): Promise<{ restarted: number; skipped: number }> {
  const live = (await listAllCards()).filter(hasLiveSession);
  const target = cardsToRestart(live);
  // Skipped = live sessions that are `working` (not restarted, so the task is not interrupted).
  const skipped = live.length - target.length;
  const restarted = await restartCardSessions(target, by);
  logger.info(
    { audit: true, action: "card.restartAll", total: target.length, restarted, skipped, skipReason: "working", by },
    "restart all — idle sessions ended in the runner (working cards preserved)",
  );
  return { restarted, skipped };
}

/**
 * STAGGERED RESTART after the brain/MCPs have been APPLIED to the runner (called by the save that
 * auto-applies, in routes/agent.ts). Rewriting the files is not enough: Claude only re-reads the brain
 * and the MCPs when a session STARTS. So every card with a live session is staggered, precisely so the
 * change never gets in the way of somebody working:
 *  - IDLE (status != "working", via `cardsToRestart`) -> session killed NOW, all of them in one
 *    docker exec: it reopens with `claude -c`, already reading the new brain/MCPs, and resumes the
 *    SAME conversation.
 *  - WORKING -> `markRestartPending`: NOT interrupted; the status hook (POST /api/runner/status)
 *    restarts the card once it goes idle (shouldRestartOnStatus). One single flag serves both reasons
 *    (brain and MCP) — `reason` is only the badge label.
 * Best-effort: a dead host or a card that vanished mid-sweep must not take the rest down (a session
 * that is already gone is fine for the kill script, and the flags are settled per card). Returns
 * {restarted (idle cards whose sessions were ended now), pending (working cards flagged), failed
 * (idle cards the runner could not be told to restart)}. `failed` is never a session that was
 * already gone — the kill script counts that one as ended — only a runner that was not reached: a
 * caller that must not settle on a half-done sweep (the post-deploy restart) reads it.
 */
export async function restartStaggered(
  reason: RestartReason,
  by?: string,
  opts: { projectId?: string } = {},
): Promise<{ restarted: number; pending: number; failed: number }> {
  // `projectId` scopes the sweep (a PROJECT brain save only concerns that project's cards — bouncing
  // every other project's terminals for it would be noise). Absent = the whole board, as before.
  const live = (await listAllCards()).filter(
    (c) => hasLiveSession(c) && (!opts.projectId || c.projectId === opts.projectId),
  );
  const idle = cardsToRestart(live); // live session and NOT working
  const working = live.filter((c) => c.status === "working"); // live session AND working
  const restarted = await restartCardSessions(idle, by);
  const failed = idle.length - restarted;
  await Promise.allSettled(working.map((c) => markRestartPending(c.id, reason)));
  logger.info(
    {
      audit: true, action: "card.restartStaggered", reason, restarted, failed, pending: working.length,
      cards: idle.map((c) => c.worktreeSlug), by,
    },
    "staggered restart after applying the brain/MCPs — idle cards restarted now, working cards flagged as pending",
  );
  return { restarted, pending: working.length, failed };
}

export async function applyProjectBrainEverywhere(
  projectId: string,
  by?: string,
): Promise<{ cards: number; bytes: number }> {
  const project = await getProject(projectId);
  if (!project) throw new Error("project not found");
  const text = await resolveProjectBrainText(projectId);
  const bytes = Buffer.byteLength(text);
  const cards = (await listAllCards()).filter((c) => c.projectId === projectId);
  if (cards.length) {
    const lines = ["set -e", `docker exec -i ${shQuote(config.runner.container)} bash -s <<'${OPEN_DELIM}'`];
    for (const card of cards) {
      // Per card, not once: a LOCKED card's file keeps its notice — the sweep must not be the thing
      // that strips the lock from the session until the next open.
      lines.push(...projectBrainWriteLines(cardWorkPaths(project, card).cwd, brainService.brainTextForCard(text, card)));
    }
    lines.push(OPEN_DELIM);
    try {
      await hostExecutor().runScript(lines.join("\n"), { timeoutMs: 300_000 });
    } catch (err) {
      throw runnerUnreachable(err);
    }
  }
  logger.info(
    { audit: true, action: "brain.project.apply", project: projectId, cards: cards.length, bytes, by },
    "project brain applied to the project's worktrees",
  );
  return { cards: cards.length, bytes };
}

/** Heredoc delimiter of the purge script — a reserved word, never derived from input. */
const PURGE_DELIM = "VIBEHUB_PURGE";

/**
 * The node program that removes ONE cwd's entry from a profile's `.claude.json`.
 *
 * That entry is not just the trust flag the first-run seed writes: Claude Code keeps the PROMPT
 * HISTORY typed in that directory under `projects[<cwd>]`. A deleted card whose entry stayed behind
 * left its conversation's questions readable in the profile forever. One line, DOUBLE quotes only
 * (it travels inside a single-quoted shell argument), atomic write through a temp file + rename.
 */
const CLAUDE_JSON_PURGE_JS = [
  'const fs=require("fs"),f=process.argv[1],w=process.argv[2];',
  'let c={};try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){process.exit(0)}',
  "if(!c||!c.projects||!Object.prototype.hasOwnProperty.call(c.projects,w)){process.exit(0)}",
  "delete c.projects[w];",
  'const t=f+".vibehub-purge-tmp";fs.writeFileSync(t,JSON.stringify(c,null,2),{mode:0o600});fs.renameSync(t,f)',
].join("");

export interface CardPurgeScriptOpts {
  containerName: string;
  /** The card's id — names its uploads directory and its gh-token file. */
  cardId: string;
  /** cwd of the card (the git worktree or the scratch directory). */
  cwd: string;
  /** Main clone directory (absent = a project with no repository). */
  repoDir?: string;
  /**
   * The card's branch in the clone, deleted WITH the card. `git worktree remove` only unregisters
   * the worktree: the branch and its commits stayed in /work/<repo> forever, and a new card born on
   * the same slug would open ON TOP of the deleted card's work. Nothing is touched on the remote —
   * a branch or PR already pushed to GitHub is outside this machine (see the deletion docs).
   */
  branch?: string;
  /** Chromium user-data-dir of the card's live browser (cookies, logins, history, cache). */
  browserDataDir: string;
  /** The card's tmux sessions, ended — whole process tree — before anything is erased. */
  sessions: string[];
}

/**
 * The ONLY branch namespace a card delete may ever touch. Everything vibehub creates for a card
 * lives under it; everything a person made (`dev`, `prod`, `main`, `feat/...`) does not.
 */
export const CARD_BRANCH_PREFIX = "card/";

/**
 * The branch the card OWNS — the derived `card/<worktreeSlug>` and nothing else.
 *
 * A card can be pointed at a branch that already existed (an imported session, a card opened on
 * `feat/pdv`): that branch is not the card's work, it is work the card visited, and deleting the
 * card must not delete it. So the purge only ever drops the branch it created itself. `undefined` =
 * leave every branch alone. PURE.
 */
export function ownBranch(card: Pick<Card, "branch" | "worktreeSlug">): string | undefined {
  const derived = `${CARD_BRANCH_PREFIX}${card.worktreeSlug}`;
  return cardBranch(card) === derived ? derived : undefined;
}

/**
 * THE CARD PURGE SCRIPT: everything the card left on the runner's disk, in one pass.
 *
 * Deliberately WITHOUT `set -e` inside the container: a purge must attempt every line. One missing
 * directory (a card that never opened) or one git that refuses must not leave the next artifact
 * behind — which is exactly how a delete ends up half done. Every line is `|| true`-shaped and the
 * script ends with `true`.
 *
 * It FIRST ends the card's sessions (the kill script's body), so no `claude` is left writing into —
 * or running in — what is about to be erased.
 *
 * What it erases, and why each one is part of the card:
 *  - the git worktree, its directory and the card's branch — the code the card wrote;
 *  - `/work/.uploads/<cardId>` — the images the user attached to the conversation;
 *  - `/tmp/vibehub/<cardId>` — the card's TMPDIR (cardTmp.ts), and the Claude Code task outputs a
 *    session wrote to `/tmp/claude-<uid>/<cwd-sanitized>` before it had one — after every process
 *    born with the card's VIBEHUB_CARD_ID (a server detached from the pane, a test mongod) is killed;
 *  - `/root/.vibehub/gh/<cardId>.token` — the card's GitHub token (a live credential), and its git
 *    include `/root/.vibehub/git/<cardId>.gitconfig` (who worked it);
 *  - the Chromium user-data-dir — cookies and logged-in sessions of the card's browser;
 *  - `<profile>/projects/<cwd-sanitized>` in EVERY account profile — the Claude Code TRANSCRIPTS:
 *    the whole conversation, message by message, tool call by tool call. This is the leak that made
 *    "deleted" a lie: the card vanished from the board and its transcript stayed on disk, readable,
 *    and resumable by any new session opened on the same path;
 *  - `<profile>/todos/<sessionId>*` — the task lists Claude Code keeps per session of that cwd;
 *  - the `projects[<cwd>]` entry of each profile's `.claude.json` — the prompt history — and of
 *    the default account's, which lives in $HOME ({@link DEFAULT_CLAUDE_JSON}).
 *
 * Every path is DERIVED (board values, validated and shell-quoted) — nothing from a request reaches
 * a shell. PURE/testable.
 */
export function buildCardPurgeScript(o: CardPurgeScriptOpts): string {
  if (!CARD_ID_RE.test(o.cardId)) throw new Error(`invalid card id for a purge: '${o.cardId}'`);
  assertSafeRemotePath(o.cwd);
  assertSafeRemotePath(o.browserDataDir);
  const uploads = `/work/.uploads/${o.cardId}`;
  assertSafeRemotePath(uploads);
  const transcriptDirName = claudeProjectsDirName(o.cwd);
  const tmpDir = cardTmpDir(o.cardId);
  const legacyTaskOutputs = `/tmp/claude-[0-9]*/${shQuote(transcriptDirName)}`;
  const inner: string[] = [
    ...killSessionLines(o.sessions),
    ...killCardProcessLines([o.cardId]),
    `FREED_KB=$(timeout ${PURGE_MEASURE_TIMEOUT_S} du -skxc ${[o.cwd, uploads, tmpDir, o.browserDataDir].map(shQuote).join(" ")} ${legacyTaskOutputs}` +
      ` ${DEFAULT_CLAUDE_DIR}/projects/${shQuote(transcriptDirName)} ${CLAUDE_PROFILES_DIR}/*/projects/${shQuote(transcriptDirName)}` +
      ` 2>/dev/null | awk -F '\\t' '$2 == "total" {print $1}')`,
    `[ -n "$FREED_KB" ] && echo "${PURGE_FREED_MARKER} $FREED_KB" || true`,
  ];
  if (o.repoDir) {
    assertSafeRemotePath(o.repoDir);
    // `worktree remove --force` unregisters it in .git/worktrees; `prune` cleans a stale entry when
    // the directory had already been deleted by hand. Both tolerate absence.
    inner.push(
      `git -C ${shQuote(o.repoDir)} worktree remove --force ${shQuote(o.cwd)} 2>/dev/null || true`,
      `git -C ${shQuote(o.repoDir)} worktree prune 2>/dev/null || true`,
    );
    if (o.branch) {
      // THE HARD GUARD, and the reason it lives HERE and not only in the caller: a delete must
      // never be able to drop `dev`, `prod`, `main` or any branch a person works on. Only the
      // `card/` namespace — the branches vibehub itself creates — can ever reach a `branch -D`.
      // A caller that asks for anything else is a BUG, and this throws instead of obeying.
      const branch = assertBranchName(o.branch);
      if (!branch.startsWith(CARD_BRANCH_PREFIX)) {
        throw new Error(`refusing to delete a branch outside '${CARD_BRANCH_PREFIX}': '${branch}'`);
      }
      // -D (not -d): the card is being erased, so "not merged anywhere" is not a reason to keep it.
      inner.push(`git -C ${shQuote(o.repoDir)} branch -D ${shQuote(branch)} 2>/dev/null || true`);
    }
  }
  inner.push(
    `rm -rf ${shQuote(o.cwd)} 2>/dev/null || true`,
    `rm -rf ${shQuote(uploads)} 2>/dev/null || true`,
    `rm -rf ${shQuote(tmpDir)} 2>/dev/null || true`,
    `rm -rf ${legacyTaskOutputs} 2>/dev/null || true`,
    // The card's GitHub token file (a LIVE credential): the shared builder's `rm -f` is already
    // tolerant, but every line in this script carries the same guard — the invariant is checked.
    ...removeGhTokenLines(o.cardId).map((l) => `${l} 2>/dev/null || true`),
    // The card's git include — the name and e-mail of whoever worked it — and any temp a write left.
    `rm -f ${shQuote(cardGitConfigPath(o.cardId))} ${shQuote(cardGitConfigPath(o.cardId))}.* 2>/dev/null || true`,
    `rm -rf ${shQuote(o.browserDataDir)} 2>/dev/null || true`,
    // EVERY profile: a card can be moved between Claude accounts during its life, and each account
    // that ran it wrote a transcript of its own under that account's profile.
    `for P in ${DEFAULT_CLAUDE_DIR} ${CLAUDE_PROFILES_DIR}/*; do`,
    '  [ -d "$P" ] || continue',
    `  D="$P/projects/${transcriptDirName}"`,
    '  if [ -d "$D" ]; then',
    '    for F in "$D"/*.jsonl; do',
    '      [ -f "$F" ] || continue',
    '      S=$(basename "$F" .jsonl)',
    '      rm -rf "$P/todos/$S"* 2>/dev/null || true',
    "    done",
    '    rm -rf "$D" 2>/dev/null || true',
    "  fi",
    '  if [ -f "$P/.claude.json" ]; then',
    `    node -e ${shQuote(CLAUDE_JSON_PURGE_JS)} "$P/.claude.json" ${shQuote(o.cwd)} >/dev/null 2>&1 || true`,
    "  fi",
    "done",
    // The DEFAULT account's .claude.json lives in $HOME, outside every profile directory above.
    `if [ -f "${DEFAULT_CLAUDE_JSON}" ]; then`,
    `  node -e ${shQuote(CLAUDE_JSON_PURGE_JS)} "${DEFAULT_CLAUDE_JSON}" ${shQuote(o.cwd)} >/dev/null 2>&1 || true`,
    "fi",
    "true",
  );
  return [
    "set -e",
    `docker exec -i ${shQuote(o.containerName)} bash -s <<'${PURGE_DELIM}'`,
    ...inner,
    PURGE_DELIM,
  ].join("\n");
}

const PURGE_FREED_MARKER = "VIBEHUB_PURGE_FREED_KB";
const PURGE_MEASURE_TIMEOUT_S = 60;

export function parsePurgeFreedBytes(stdout: string): number | undefined {
  const markerLine = stdout.split("\n").find((line) => line.startsWith(`${PURGE_FREED_MARKER} `));
  if (!markerLine) return undefined;
  const kilobytes = Number.parseInt(markerLine.slice(PURGE_FREED_MARKER.length + 1), 10);
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : undefined;
}

/**
 * PURGES the card's side of the runner: both tmux sessions, then every file the card owns (see
 * {@link buildCardPurgeScript}) — in ONE docker exec, the kill riding at the head of the purge.
 *
 * The kill stays HERE even though the card delete already ran its strict kill (#284): that one
 * happens while the card is still on the board, and a pane's socket reconnects in under a second
 * and revives the session with `tmux new-session -A` before the card leaves it. This kill is the
 * one after the card is gone — and the provisioning teardown (`tearDownIfDeleted`) has no other.
 * It used to be a docker exec of its own; inside the purge it costs nothing more.
 *
 * THROWS when the runner could not be reached or the script failed — the caller (the card purge)
 * turns that into a reported, retried step instead of a silent half-deletion. A card whose PROJECT
 * has vanished AND was not handed over still gets its sessions killed: there is no `cardWorkPaths`
 * without a project, so the file half is unreachable and the sweep (`sweepOrphanCardData`) is what
 * eventually collects it.
 */
export async function purgeCardWorkspace(
  card: Card,
  opts: { project?: Project; by?: string } = {},
): Promise<number | undefined> {
  const { by } = opts;
  // The project is taken as a PARAMETER when the caller has it: deleting a project removes it and
  // its cards in ONE mutation, so by the time those cards are purged there is nothing to look up —
  // and without the project there are no paths, which used to leave every worktree behind.
  const project = opts.project ?? (await getProject(card.projectId));
  if (!project) {
    await killCardSession(card, { includeShell: true });
    throw new Error("project for this card not found: its runner files cannot be resolved");
  }
  const paths = cardWorkPaths(project, card);
  const script = buildCardPurgeScript({
    containerName: config.runner.container,
    cardId: card.id,
    cwd: paths.cwd,
    repoDir: paths.repoDir,
    branch: paths.repoDir ? ownBranch(card) : undefined,
    browserDataDir: cardBrowserPorts(card.id).userDataDir,
    sessions: [card.tmuxSession, `${card.tmuxSession}-sh`],
  });
  // The kill listeners (the SDK driver) first, exactly as killCardSessionOrThrow does it.
  notifyCardSessionKill(card.id);
  const stdout = await hostExecutor()
    .runScript(script, { timeoutMs: 180_000 })
    .then((run) => run.stdout, (err: unknown) => {
      throw runnerUnreachable(err);
    });
  const freedBytes = parsePurgeFreedBytes(stdout);
  logger.info(
    { audit: true, action: "card.purge", card: card.worktreeSlug, cwd: paths.cwd, by, ...(freedBytes === undefined ? {} : { freedBytes }) },
    "card workspace purged from the runner (worktree, branch, uploads, temp files, processes, browser profile, transcripts)",
  );
  return freedBytes;
}

// ---------------------------------------------------------------------------
// Identity in force on a card
// ---------------------------------------------------------------------------

async function cardIdentity(card: Card, project: Project, actingUser?: PublicUser | null): Promise<EffectiveIdentity> {
  const person = await identityPersonService.readCardIdentityPerson(card, actingUser);
  return resolveIdentity({
    actor: person.git, actorRole: person.user?.role, project, settings: await getSettings(), connections: await listGithubConnections(),
    projectConnectionWithheld: person.projectConnectionWithheld,
  });
}

/**
 * Runs the identity script in the runner. Never throws — a wedged runner must not fail a prompt —
 * but SAYS whether it landed, so a failed application is retried by the next order.
 */
async function applyIdentity(
  card: Card, cwd: string, identity: EffectiveIdentity, token?: string,
): Promise<boolean> {
  try {
    await hostExecutor().runScript(
      buildIdentityScript({ containerName: config.runner.container, cardId: card.id, cwd, identity, token }),
      { timeoutMs: 30_000 },
    );
    return true;
  } catch (e) {
    logger.warn({ card: card.worktreeSlug, detail: (e as Error).message }, "card identity not applied (runner unreachable)");
    return false;
  }
}

/** The card's identity application in flight, per card — the tail of its queue. */
const identityQueues = new Map<string, Promise<boolean>>();

/**
 * Applies the identity IN FORCE to a card, ONE APPLICATION AT A TIME PER CARD, each one resolving
 * the identity when its turn comes.
 *
 * Two people writing to the same card in quick succession trigger two applications. Run side by
 * side, whichever docker exec finished LAST decided the author — the order of the messages counted
 * for nothing. Queued, and resolving at run time, the last application always applies the author
 * of the last message. `onlyIfOpened` skips a card that was never opened (its open applies it).
 *
 * Resolves whether it LANDED; never rejects: a failure is logged, and the next one in the queue
 * still runs.
 */
function syncCardIdentity(cardId: string, opts: { onlyIfOpened: boolean }): Promise<boolean> {
  const apply = async (): Promise<boolean> => {
    const card = await getCard(cardId);
    if (!card) return false;
    // Never opened: nothing in the runner to rewrite — its open applies the identity in force.
    if (opts.onlyIfOpened && !card.openedAt) return true;
    const project = await getProject(card.projectId);
    if (!project) return false;
    const { cwd } = cardWorkPaths(project, card);
    const identity = await cardIdentity(card, project);
    let token: string | undefined;
    try {
      if (!identity.ownConnectionRequired) token = await tokenFor(identity.connectionId);
    } catch {
      /* no usable connection -> the token file is removed and the card falls back to ambient gh */
    }
    return await applyIdentity(card, cwd, identity, token);
  };
  const run = (identityQueues.get(cardId) ?? Promise.resolve(true)).then(apply).catch((err: unknown) => {
    logger.warn({ card: cardId, detail: (err as Error).message }, "card identity not applied");
    return false;
  });
  identityQueues.set(cardId, run);
  void run.then(() => {
    if (identityQueues.get(cardId) === run) identityQueues.delete(cardId);
  });
  return run;
}

/**
 * Re-applies the identity of EVERY OPEN CARD this person is working — called when their identity
 * itself changes (the owner bound their GitHub account, they rotated their own token).
 *
 * Without this the binding only reached a card the next time it was OPENED: the per-card write
 * happens on open and on actor CHANGE, and the person who just got an identity is usually already
 * the actor of the card they are sitting in. So the owner saved, the screen said saved, and the next
 * commit still came out as the install's default — exactly what happened in production right after
 * the feature shipped.
 *
 * Best-effort and parallel: one unreachable card must not hold up the others, and the next open
 * applies it anyway. Returns how many cards were touched, for the audit line.
 */
export async function reapplyIdentityForUser(userId: string): Promise<number> {
  const id = String(userId ?? "");
  if (!id) return 0;
  const cards = (await listAllCards()).filter((c) => c.actorUserId === id && c.openedAt);
  await Promise.all(cards.map((c) => reapplyCardIdentity(c.id)));
  return cards.length;
}

/**
 * Re-applies the identity after the AUTHOR CHANGED on an already-open card — the case the whole
 * feature exists for: somebody picks up a card another person opened, and the next commit has to be
 * theirs without the session being restarted. Resolves once it LANDED in the runner (or failed —
 * never rejects), which is what lets a caller hold the message that caused it until then.
 *
 * Only for cards that HAVE been opened: one that never was gets its identity from the open itself.
 */
export function reapplyCardIdentity(cardId: string): Promise<boolean> {
  return syncCardIdentity(cardId, { onlyIfOpened: true });
}
