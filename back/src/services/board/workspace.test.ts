import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardCdpEndpoint } from "../browser/ports.js";
import { firstRunSeedCommand } from "../accounts/firstRun.js";
import { carryTranscriptsCommand } from "../accounts/carryTranscripts.js";
import { oauthTokenGuard } from "../accounts/profiles.js";
import { shQuote } from "../../runtime/host.js";
import { createGitSandbox } from "../../testkit/isolatedGit.js";
import { runnerSettingsJson } from "../../runtime/runner.js";
import type { DriverActivity } from "./agentState.js";

/**
 * A card's workspace in the runner (open + terminal + pause + restart + drop). The INVARIANTS the
 * reviewers hunt for:
 *  - the GitHub credential travels INSIDE the script over STDIN — NEVER in argv — and is EPHEMERAL:
 *    an http header on the clone/fetch commands only, NEVER embedded in the remote URL (no token
 *    persisted in /work/<repo>/.git/config, which every process in the runner can read) and never in
 *    the tmux session's environment;
 *  - reopening a card whose tmux session is alive must NOT fail (`new-session -A` without a tty
 *    turns into an attach and exits with "open terminal failed" — the script uses a
 *    `has-session ||` guard);
 *  - nothing raw from the user reaches a shell: slug and session come from the board, the branch is
 *    validated, the model is a whitelist.
 * The board and the vault are REAL (temp data dir); the host executor and GitHub are mocked.
 */

const TOKEN = "ghp_SUPERSECRETVALUE123";
const AUTH_HEADER = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
const OAUTH = "sk-ant-oat01-LONGLIVEDTOKEN1234567890abcdef";
const STATUS_URL = "http://vibehub:3010/api/runner/status";
const CONTAINER = "vibehub-runner";

/**
 * The LONG-LIVED TOKEN prefix every Claude session carries: a guard in the session's SHELL (not in
 * tmux's argv) — if the profile has an .oauth-token (and no NEWER `/login`), export
 * CLAUDE_CODE_OAUTH_TOKEN; otherwise nothing happens (own unit test in accounts/profiles.test.ts). It ends with the FIRST-RUN seed (own unit test in accounts/firstRun.test.ts),
 * which is what keeps a session from opening on Claude's setup wizard or trust dialog.
 */
const guard = (dir = "/root/.claude") =>
  `mkdir -p "$TMPDIR" 2>/dev/null; ` +
  `export IS_SANDBOX=1; ` +
  `export CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60; ` +
  oauthTokenGuard(dir) +
  `${firstRunSeedCommand(dir, '"$PWD"')}; ` +
  `${carryTranscriptsCommand(dir, '"$PWD"')}; `;
const CLAUDE = `${guard()}claude; exec bash`;
const CLAUDE_C = `${guard()}claude -c || claude; exec bash`;
/**
 * The git include every CARD process is born with (services/github/runnerIdentity.ts): a PATH in the
 * environment, never a token — the identity behind it is rewritten in the file on every author switch.
 */
const gitEnvFor = (cardId: string) => [
  "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=include.path", `GIT_CONFIG_VALUE_0=/root/.vibehub/git/${cardId}.gitconfig`,
];
const tmpEnvFor = (cardId: string) =>
  ["TMPDIR", "TMP", "TEMP", "CLAUDE_CODE_TMPDIR"].map((name) => `${name}=/tmp/vibehub/${cardId}`);
/** The session command as it appears INSIDE a script: one shell-quoted argument (it contains quotes of its own). */
const sq = shQuote;

vi.mock("../../runtime/host.js", async (orig) => ({
  ...(await orig<typeof import("../../runtime/host.js")>()),
  hostExecutor: vi.fn(),
}));
vi.mock("../github/client.js", () => ({ gitAuthHeaderFor: vi.fn(), tokenFor: vi.fn() }));

/**
 * FAULT INJECTION for the staggered restart, opt-in per test (`fresh({ flakyRegistry: true })`): the
 * registry stays the REAL module — same JsonStore, so the cards a test creates are the cards the
 * workspace sees — with two exports wrapped so ONE card id can be made to blow up on each half of the
 * sweep. Empty id = nobody fails, which is why the wrapper is inert for every other test.
 */
let failGetCardFor = "";
let failMarkPendingFor = "";

let dir = "";
let runScript: ReturnType<typeof vi.fn>;

/** The runner's answer to the session probe (has-session + "esc to interrupt"): every session `state`. */
function probeAnswer(script: string, state: "idle" | "busy" | "gone" = "idle"): { stdout: string; stderr: string } | null {
  if (!String(script).includes("esc to interrupt")) return null;
  const names = [...String(script).matchAll(/'(card-[0-9a-f]+)'/g)].map((m) => m[1]);
  return { stdout: names.map((n) => `${n} ${state}`).join("\n"), stderr: "" };
}
let ptyCommand: ReturnType<typeof vi.fn>;
let reg: typeof import("./registry.js");
let ws: typeof import("./workspace.js");
type UploadRangeRequest = import("./workspace.js").UploadRangeRequest;
let host: typeof import("../../runtime/host.js");

async function fresh(opts: { flakyRegistry?: boolean } = {}) {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "test-key";
  env.config.publicUrl = "http://vibehub:3010";
  env.config.runner.container = CONTAINER;
  host = await import("../../runtime/host.js");
  runScript = vi.fn(async () => ({ stdout: "", stderr: "" }));
  ptyCommand = vi.fn((line: string) => ({ file: "bash", args: ["-lc", line] }));
  vi.mocked(host.hostExecutor).mockReturnValue({
    kind: "local", label: "this machine", runScript, ptyCommand,
  } as unknown as import("../../runtime/host.js").HostExecutor);
  const gh = await import("../github/client.js");
  vi.mocked(gh.gitAuthHeaderFor).mockResolvedValue(AUTH_HEADER);
  if (opts.flakyRegistry) {
    vi.doMock("./registry.js", async () => {
      const actual = await vi.importActual<typeof import("./registry.js")>("./registry.js");
      return {
        ...actual,
        getCard: async (id: string) =>
          id && id === failGetCardFor ? Promise.reject(new Error("the board is unreadable")) : actual.getCard(id),
        markRestartPending: async (id: string, reason: import("./registry.js").RestartReason) =>
          id && id === failMarkPendingFor
            ? Promise.reject(new Error("the board is unwritable"))
            : actual.markRestartPending(id, reason),
      };
    });
  }
  reg = await import("./registry.js");
  ws = await import("./workspace.js");
}

/** The script of the nth call to the host executor. */
const scriptAt = (i: number): string => String(runScript.mock.calls[i]![0]);
const lastScript = (): string => String(runScript.mock.calls.at(-1)![0]);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-ws-"));
  vi.clearAllMocks();
  await fresh();
});
afterEach(async () => {
  // The flaky-registry mock is opt-in: drop it so the next test gets the real module back.
  vi.doUnmock("./registry.js");
  failGetCardFor = "";
  failMarkPendingFor = "";
  await rm(dir, { recursive: true, force: true });
});

async function seed(withRepo = true) {
  const project = await reg.createProject({
    name: "erp-aux",
    ...(withRepo ? { repoFullName: "acme/erp-aux", cloneUrl: "https://github.com/acme/erp-aux.git" } : {}),
  });
  // No pin (`model: null`): the command-line assertions below are about plain `claude`; a new card's
  // default pin (Opus) has its own test in registry.test.ts.
  const card = await reg.createCard({ projectId: project.id, title: "Inventory intake" }, { model: null });
  return { project, card };
}

// ---------------------------------------------------------------------------
// Derivations
// ---------------------------------------------------------------------------

describe("path derivation (pure)", () => {
  it("repoDirName: owner--repo from repoFullName or from the clone URL; nothing without a repo", () => {
    expect(ws.repoDirName({ repoFullName: "org/erp-aux" })).toBe("org--erp-aux");
    // the owner is part of the name: same-named repos of different owners must not share a clone
    expect(ws.repoDirName({ repoFullName: "other/erp-aux" })).toBe("other--erp-aux");
    expect(ws.repoDirName({ cloneUrl: "https://github.com/org/multi-pdv.git" })).toBe("org--multi-pdv");
    expect(ws.repoDirName({})).toBeUndefined();
  });

  it("repoDirName THROWS on a name that would not be a sane directory", () => {
    expect(() => ws.repoDirName({ repoFullName: "org/../etc" })).toThrow(/invalid repository name/);
    expect(() => ws.repoDirName({ repoFullName: "org/x;rm -rf /" })).toThrow(/invalid repository name/);
  });

  it("effectiveCloneUrl: the explicit one wins, otherwise it is derived from repoFullName", () => {
    expect(ws.effectiveCloneUrl({ cloneUrl: "https://github.com/a/b.git" })).toBe("https://github.com/a/b.git");
    expect(ws.effectiveCloneUrl({ repoFullName: "a/b" })).toBe("https://github.com/a/b.git");
    expect(ws.effectiveCloneUrl({})).toBeUndefined();
  });

  it("cardWorkPaths: worktree under /work/<owner--repo>-worktrees/<slug>; scratch without a repo", async () => {
    const { project, card } = await seed();
    expect(ws.cardWorkPaths(project, card)).toEqual({
      repoDir: "/work/acme--erp-aux",
      cwd: `/work/acme--erp-aux-worktrees/${card.worktreeSlug}`,
    });

    const scratch = await reg.createProject({ name: "loose" });
    const c2 = await reg.createCard({ projectId: scratch.id, title: "Loose idea" });
    expect(ws.cardWorkPaths(scratch, c2)).toEqual({ cwd: `/work/scratch/${c2.worktreeSlug}` });
  });

  it("cardWorkPaths refuses a tampered worktreeSlug (it becomes a shell path)", async () => {
    const { project, card } = await seed();
    expect(() => ws.cardWorkPaths(project, { ...card, worktreeSlug: "../etc" })).toThrow(/invalid worktreeSlug/);
    expect(() => ws.cardWorkPaths(project, { ...card, worktreeSlug: "a b" })).toThrow(/invalid worktreeSlug/);
  });

  it("cardBranch: the card's own (validated) or the derived card/<slug>; metacharacters THROW", async () => {
    const { card } = await seed();
    expect(ws.cardBranch(card)).toBe(`card/${card.worktreeSlug}`);
    expect(ws.cardBranch({ ...card, branch: "feat/imported" })).toBe("feat/imported");
    for (const bad of ["a;b", "a b", "$(id)", "--upload-pack=x", "a..b", "`id`", "a|b"]) {
      expect(() => ws.cardBranch({ ...card, branch: bad })).toThrow(/invalid branch name/);
    }
  });

  it("buildOpenScript refuses a hostile branch or base before producing any script", () => {
    const base = {
      containerName: CONTAINER, tmuxSession: "card-1", cardId: "id", statusUrl: STATUS_URL,
      cwd: "/work/x", repo: { dir: "/work/r", branch: "ok", base: "dev", cloneUrl: "https://github.com/a/b.git" },
    };
    expect(() => ws.buildOpenScript({ ...base, repo: { ...base.repo, branch: "x; rm -rf /" } })).toThrow(/invalid branch/);
    expect(() => ws.buildOpenScript({ ...base, repo: { ...base.repo, base: "$(reboot)" } })).toThrow(/invalid branch/);
  });
});

function sliceRepoPart(script: string): string[] {
  const lines = script.split("\n");
  const from = lines.findIndex((line) => line.startsWith("CLONE_URL="));
  const lastAdd = lines.findLastIndex((line) => line.includes("worktree add"));
  const to = lines.findIndex((line, index) => index > lastAdd && line === "fi");
  return lines.slice(from, to + 1);
}

describe("a branch do card nasce do origin/<origem> recém-buscado (git de verdade)", () => {
  it("clone antigo e prod andou no GitHub depois dele: o fetch roda logo antes do worktree add e o card nasce do tip novo, com upstream origin/prod", async () => {
    const { root, sh, commit } = await createGitSandbox("vibehub-open-fetch-");
    sh(`git init -q --bare remote.git && git clone -q remote.git other 2>/dev/null && cd other && ${commit("base")} && git push -q origin HEAD:dev HEAD:prod`);
    sh("git clone -q remote.git repo");
    sh(`cd other && ${commit("hotfix-em-prod")} && git push -q origin HEAD:prod`);
    const tip = sh("git --git-dir=remote.git rev-parse refs/heads/prod").trim();
    const cwd = join(root, "wt");
    const repoPart = sliceRepoPart(ws.buildOpenScript({
      containerName: CONTAINER, tmuxSession: "card-1", cardId: "id", statusUrl: STATUS_URL, cwd,
      repo: { dir: join(root, "repo"), branch: "card/x", base: "prod", cloneUrl: join(root, "remote.git") },
    }));
    const iFetch = repoPart.findIndex((line) => line.includes("fetch --prune origin"));
    const iFirstAdd = repoPart.findIndex((line) => line.includes("worktree add"));
    expect(iFetch).toBeGreaterThanOrEqual(0);
    expect(repoPart.slice(iFetch + 1, iFirstAdd).every((line) => !line.includes("fetch"))).toBe(true);
    sh(`set -e\n${repoPart.join("\n")}`);
    expect(sh(`git -C ${shQuote(cwd)} rev-parse HEAD`).trim()).toBe(tip);
    expect(sh(`git -C ${shQuote(cwd)} rev-parse --abbrev-ref '@{upstream}'`).trim()).toBe("origin/prod");
  });

  async function createRepoWithDeletedBranch() {
    const sandbox = await createGitSandbox("vibehub-open-gone-");
    const { root, sh, commit } = sandbox;
    sh(`git init -q --bare -b dev remote.git && git clone -q remote.git other 2>/dev/null && cd other && ${commit("base")} && git push -q origin HEAD:dev HEAD:fix/pr`);
    sh("git clone -q remote.git repo");
    sh("git --git-dir=remote.git branch -D fix/pr");
    const cwd = join(root, "wt");
    const openScript = (resume: boolean) => ws.buildOpenScript({
      containerName: CONTAINER, tmuxSession: "card-1", cardId: "id", statusUrl: STATUS_URL, cwd, resume,
      repo: { dir: join(root, "repo"), branch: "card/analise", base: "fix/pr", cloneUrl: join(root, "remote.git") },
    });
    return { ...sandbox, cwd, openScript };
  }

  it("card já aberto antes, origem apagada no GitHub (PR mergeado, branch removida) e sem a branch do card: a pasta volta da branch principal e o script avisa", async () => {
    const { sh, cwd, openScript } = await createRepoWithDeletedBranch();
    const devTip = sh("git --git-dir=remote.git rev-parse refs/heads/dev").trim();
    const output = sh(`set -e\n${sliceRepoPart(openScript(true)).join("\n")}`);
    expect(sh(`git -C ${shQuote(cwd)} rev-parse HEAD`).trim()).toBe(devTip);
    expect(sh(`git -C ${shQuote(cwd)} rev-parse --abbrev-ref HEAD`).trim()).toBe("card/analise");
    expect(output).toContain("VIBEHUB_BASE_MISSING");
  });

  it("branch principal trocada no GitHub depois do clone: a pasta do card já aberto volta da principal atual, não da antiga", async () => {
    const { sh, commit, cwd, openScript } = await createRepoWithDeletedBranch();
    sh(`cd other && ${commit("principal-nova")} && git push -q origin HEAD:main`);
    sh("git --git-dir=remote.git symbolic-ref HEAD refs/heads/main");
    const mainTip = sh("git --git-dir=remote.git rev-parse refs/heads/main").trim();
    sh(`set -e\n${sliceRepoPart(openScript(true)).join("\n")}`);
    expect(sh(`git -C ${shQuote(cwd)} rev-parse HEAD`).trim()).toBe(mainTip);
  });

  it("card que nunca abriu com uma origem que não existe no GitHub: a abertura falha à vista, sem trocar de origem", async () => {
    const { sh, cwd, openScript } = await createRepoWithDeletedBranch();
    expect(() => sh(`set -e\n${sliceRepoPart(openScript(false)).join("\n")}`)).toThrow(/base branch 'fix\/pr' no longer exists on origin/);
    expect(() => sh(`git -C ${shQuote(cwd)} rev-parse HEAD`)).toThrow();
  });
});

describe("a pasta do card volta mesmo com a branch de origem apagada no GitHub (git de verdade)", () => {
  async function mergedPrRepo({ deletePrBranch = true } = {}) {
    const { root, sh, commit } = await createGitSandbox("vibehub-open-base-gone-");
    sh(`git init -q --bare remote.git && git clone -q remote.git other 2>/dev/null && cd other && ${commit("base")} && git push -q origin HEAD:prod HEAD:fix/mapas`);
    sh("git clone -q remote.git repo");
    const prBranchTip = sh("git --git-dir=remote.git rev-parse refs/heads/fix/mapas").trim();
    sh(`cd other && ${commit("merge-do-pr")} && git push -q origin HEAD:prod${deletePrBranch ? " && git push -q origin --delete fix/mapas" : ""}`);
    const runRepoPart = (repo: { prTarget?: string }, resume = false) => sh(`set -e\n${sliceRepoPart(ws.buildOpenScript({
      containerName: CONTAINER, tmuxSession: "card-1", cardId: "id", statusUrl: STATUS_URL, cwd: join(root, "wt"), resume,
      repo: { dir: join(root, "repo"), branch: "card/analise", base: "fix/mapas", cloneUrl: join(root, "remote.git"), ...repo },
    })).join("\n")}`);
    return { root, sh, runRepoPart, prBranchTip, prodTip: sh("git --git-dir=remote.git rev-parse refs/heads/prod").trim() };
  }

  it("branch do PR ainda no GitHub: a pasta volta dela, não da branch que recebeu o PR, e nada é avisado", async () => {
    const { root, sh, runRepoPart, prBranchTip } = await mergedPrRepo({ deletePrBranch: false });
    const stdout = runRepoPart({ prTarget: "prod" });
    expect(stdout).not.toContain(ws.BASE_REPLACED_MARKER);
    expect(sh(`git -C ${shQuote(join(root, "wt"))} rev-parse HEAD`).trim()).toBe(prBranchTip);
  });

  it.each([
    ["que nunca abriu", false],
    ["já aberto antes", true],
  ])("card %s, branch do PR apagada depois do merge: a pasta volta da branch que recebeu o PR, não da principal, e o script avisa a troca", async (_label, resume) => {
    const { root, sh, runRepoPart, prodTip } = await mergedPrRepo();
    const stdout = runRepoPart({ prTarget: "prod" }, resume);
    expect(stdout.split("\n")).toContain(`${ws.BASE_REPLACED_MARKER} prod`);
    expect(stdout).not.toContain("VIBEHUB_BASE_MISSING");
    expect(sh(`git -C ${shQuote(join(root, "wt"))} rev-parse HEAD`).trim()).toBe(prodTip);
  });

  it("branch de origem apagada e nenhum PR registrado: falha dizendo qual branch sumiu do GitHub", async () => {
    const { runRepoPart } = await mergedPrRepo();
    expect(() => runRepoPart({})).toThrow(/branch 'fix\/mapas' no longer exists on origin/);
  });
});

// ---------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------

describe("openCard", () => {
  /**
   * A card DELETED while its open script runs: the purge did not wait for the provisioning lock, so
   * whatever the script went on to create (worktree, tmux with claude) belongs to nobody. Whoever
   * provisioned tears it down — also when the script then FAILED or timed out, which it may well do
   * after creating half of it.
   */
  for (const outcome of ["succeeds", "fails"] as const) {
    it(`a card deleted while its open script runs is torn down when the script ${outcome}`, async () => {
      const { card } = await seed();
      runScript.mockImplementationOnce(async () => {
        await reg.removeCard(card.id);
        if (outcome === "fails") throw new Error("host command timed out");
        return { stdout: "", stderr: "" };
      });
      await expect(ws.openCard(card.id)).rejects.toThrow(/deleted while its workspace was being provisioned/);
      const purge = runScript.mock.calls.map((c) => String(c[0])).slice(1).join("\n");
      expect(purge).toContain(`rm -rf '/work/acme--erp-aux-worktrees/${card.worktreeSlug}'`);
    });
  }

  it("a script that fails on a card that still exists is a runner error — nothing is purged", async () => {
    const { card } = await seed();
    runScript.mockRejectedValueOnce(new Error("host command timed out"));
    await expect(ws.openCard(card.id)).rejects.toThrow(/host command timed out/);
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("clone/fetch/worktree/tmux in the runner — the credential rides IN THE SCRIPT (stdin)", async () => {
    const { card } = await seed();
    const updated = await ws.openCard(card.id, "local:tester");

    expect(runScript).toHaveBeenCalledTimes(1);
    const [script, opts] = runScript.mock.calls[0]!;
    const { timeoutMs } = opts as { timeoutMs: number };
    expect(timeoutMs).toBeGreaterThan(60_000);

    // runs INSIDE the runner container, under a deadline of its OWN derived from the Node one: the
    // Node timeout only kills the local docker exec, and a clone left running in the container
    // would race the next open the moment the provisioning lock is released.
    expect(script).toContain(host.containerScriptCommand(CONTAINER, timeoutMs));
    expect(script).toContain("timeout -s KILL");
    // the ephemeral credential lives in the script body, which travels over stdin
    expect(script).toContain(`GIT_AUTH='${AUTH_HEADER}'`);
    expect(script).toContain("git clone");
    expect(script).toContain("fetch --prune origin");
    // worktree on the card's branch, off the inherited base
    expect(script).toContain(`card/${card.worktreeSlug}`);
    expect(script).toContain("'origin/dev'");
    expect(script).toContain(`/work/acme--erp-aux-worktrees/${card.worktreeSlug}`);
    // tmux session with claude and the environment the status hooks need
    expect(script).toContain(`tmux new-session -d -s '${card.tmuxSession}'`);
    expect(script).toContain(`VIBEHUB_CARD_ID='${card.id}'`);
    expect(script).toContain(`VIBEHUB_STATUS_URL='${STATUS_URL}'`);
    expect(script).toContain(`PW_CDP_ENDPOINT='${cardCdpEndpoint(card.id)}'`);
    expect(script).toContain("-e VITEST_MAX_THREADS=2 -e VITEST_MIN_THREADS=1 -e VITEST_MAX_FORKS=2 -e VITEST_MIN_FORKS=1");
    expect(script).toContain(sq(CLAUDE));

    // the open rule: backlog → waiting
    expect(updated.column).toBe("waiting");
  });

  it("the token is NEVER persisted in the runner: the remote keeps the CLEAN URL, the header is per-command", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const script = scriptAt(0);

    // no token embedded in a URL (the old x-access-token@github.com shape ended up in .git/config)
    expect(script).not.toContain("x-access-token:");
    expect(script).not.toContain(`${TOKEN}@`);
    expect(script).not.toContain(TOKEN);
    // the remote is ALWAYS re-pointed at the clean URL (which also scrubs a legacy credential)
    expect(script).toContain("CLONE_URL='https://github.com/acme/erp-aux.git'");
    expect(script).toContain(`git -C "$REPO_DIR" remote set-url origin "$CLONE_URL"`);
    // per-command http header (a per-command assignment never leaks into the shell/tmux environment)
    expect(script).toContain(`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="$GIT_AUTH" git clone`);
    expect(script).toContain(`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="$GIT_AUTH" git -C "$REPO_DIR" fetch --prune origin`);
    expect(script).not.toContain("fetch --all");
    // the tmux line carries NO credential (otherwise the token would enter the claude session env)
    const tmuxLine = script.split("\n").find((l) => l.includes("tmux"))!;
    expect(tmuxLine).not.toContain("GIT_AUTH");
    expect(tmuxLine).not.toContain(AUTH_HEADER);
  });

  it("the credential never reaches argv: only the host executor spawns, and it gets the script as stdin", async () => {
    const { project, card } = await seed();
    await ws.openCard(card.id);
    // the pty path (the ONLY argv path) is built from the board and carries no credential
    const line = ws.cardTerminalCommandLine(CONTAINER, project, (await reg.getCard(card.id))!);
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain(AUTH_HEADER);
    expect(ws.cardAttachArgs(CONTAINER, project, card).join(" ")).not.toContain(TOKEN);
  });

  it("reopening a card whose tmux session is ALIVE cannot fail: the has-session guard, no detached -A", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const script = scriptAt(0);
    // `tmux new-session -d -A` without a tty becomes an attach when the session exists → exit 1
    // ("open terminal failed: not a terminal") and `set -e` kills every open from the second on.
    expect(script).not.toMatch(/new-session[^\n]*-A/);
    // PER-COMMAND UTF-8 before new-session: this command may START the tmux server (non-interactive
    // docker exec, no .profile) — without the prefix the server is born in the C locale and accented
    // characters become "_"; the `-e LANG` only applies inside the session.
    expect(script).toContain(
      `tmux has-session -t '${card.tmuxSession}' 2>/dev/null || LANG=C.UTF-8 LC_ALL=C.UTF-8 tmux new-session -d -s '${card.tmuxSession}'`,
    );
    // idempotent: reopening produces the SAME script except for the Claude command — the second open
    // (openedAt) resumes the conversation with `claude -c || claude`
    await ws.openCard(card.id);
    const openLines = script.split("\n");
    const reopenLines = scriptAt(1).replace(sq(CLAUDE_C), sq(CLAUDE)).split("\n");
    const baseMissingLines = reopenLines.filter((line) => !openLines.includes(line));
    const neverOpenedLines = openLines.filter((line) => !reopenLines.includes(line));
    expect(baseMissingLines).toEqual([
      expect.stringContaining("remote set-head origin --auto"),
      expect.stringContaining("echo VIBEHUB_BASE_MISSING"),
      expect.stringContaining("worktree add \"$WT\" -b"),
    ]);
    expect(neverOpenedLines).toEqual([
      `    echo ${shQuote(`the card's base branch '${card.base}' no longer exists on origin`)} >&2`,
      "    exit 1",
    ]);
    expect(reopenLines.filter((line) => !baseMissingLines.includes(line)))
      .toEqual(openLines.filter((line) => !neverOpenedLines.includes(line)));
  });

  it("open is idempotent about columns: a card in done does NOT leave done", async () => {
    const { card } = await seed();
    await reg.updateCard(card.id, { column: "done" });
    expect((await ws.openCard(card.id)).column).toBe("done");
  });

  it("a project with NO repository: mkdir of the scratch directory, no git at all", async () => {
    const scratch = await reg.createProject({ name: "loose" });
    const card = await reg.createCard({ projectId: scratch.id, title: "Idea" });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`mkdir -p "$WT"`);
    expect(script).toContain(`/work/scratch/${card.worktreeSlug}`);
    expect(script).not.toContain("git clone");
  });

  it("reopening does NOT pay for a fetch: the fetch sits inside the missing-worktree guard", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const lines = scriptAt(0).split("\n");
    const iClone = lines.findIndex((l) => l.includes("git clone"));
    const iSetUrl = lines.findIndex((l) => l.includes("remote set-url"));
    const iGuard = lines.findIndex((l) => l.includes('if [ ! -d "$WT" ]; then'));
    const iFetch = lines.findIndex((line) => line.includes("fetch --prune origin"));
    const iWorktree = lines.findIndex((l) => l.includes("worktree add"));
    expect(iClone).toBeGreaterThanOrEqual(0);
    // set-url ALWAYS runs (cheap, and it is the legacy-credential scrub) — outside the guard
    expect(iSetUrl).toBeLessThan(iGuard);
    // the fetch only happens when the worktree is missing, before the worktree add
    expect(iFetch).toBeGreaterThan(iGuard);
    expect(iFetch).toBeLessThan(iWorktree);
    // and there is exactly ONE fetch — none unconditional
    expect(scriptAt(0).match(/fetch --prune origin/g)).toHaveLength(1);
  });

  it("GitHub not connected (gitAuthHeaderFor throws) → carries on with NO credential (public repo)", async () => {
    const gh = await import("../github/client.js");
    vi.mocked(gh.gitAuthHeaderFor).mockRejectedValue(new Error("GitHub is not connected"));
    const { card } = await seed();
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain("https://github.com/acme/erp-aux.git");
    expect(script).not.toContain("GIT_AUTH");
    expect(script).not.toContain("http.extraheader");
  });

  it("a card or project that does not exist THROWS and nothing runs on the host", async () => {
    await expect(ws.openCard("nope")).rejects.toThrow(/card not found/);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("a host executor failure surfaces a clear error naming the host, and the board is untouched", async () => {
    const { card } = await seed();
    runScript.mockRejectedValue(new host.HostExecError("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"));
    await expect(ws.openCard(card.id)).rejects.toThrow(/the runner on this machine could not run the command: Cannot connect to the Docker daemon/);
    const after = await reg.getCard(card.id);
    expect(after?.column).toBe("backlog");
    expect(after?.openedAt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Accounts / profiles
// ---------------------------------------------------------------------------

describe("the card's Claude account (CLAUDE_CONFIG_DIR per profile)", () => {
  it("accountConfigDir: /root/.claude-profiles/<slug>; a bad slug THROWS (never becomes a raw path)", () => {
    expect(ws.accountConfigDir("personal")).toBe("/root/.claude-profiles/personal");
    expect(() => ws.accountConfigDir("..")).toThrow(/invalid account slug/);
    expect(() => ws.accountConfigDir("a/b")).toThrow(/invalid account slug/);
    expect(() => ws.accountConfigDir("x; rm -rf /")).toThrow(/invalid account slug/);
  });

  it("default account (no slug anywhere): NO CLAUDE_CONFIG_DIR in the script", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    expect(scriptAt(0)).not.toContain("CLAUDE_CONFIG_DIR");
    // The only mention of the named profiles is the transcript carry SCANNING them (the glob); no
    // account profile is ever the session's own.
    expect(scriptAt(0)).not.toMatch(/\.claude-profiles\/[a-z0-9]/);
  });

  it("conta padrão: o settings.json do runner ganha os hooks desta versão ao abrir o card, sem reprovisionar", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);

    const padrao = await mkdtemp(join(tmpdir(), "vh-padrao-"));
    try {
      const { writeFile, readFile } = await import("node:fs/promises");
      const hooksVelhos = { UserPromptSubmit: [{ hooks: [{ type: "command", command: "hook-velho" }] }] };
      await writeFile(join(padrao, "settings.json"), JSON.stringify({ hooks: hooksVelhos, model: "opus" }));

      const linhas = scriptAt(0).split("\n");
      const inicio = linhas.findIndex((linha) => linha.startsWith("if [ -f /root/.claude/settings.json ]"));
      const fim = linhas.findIndex((linha, indice) => indice > inicio && linha === "fi");
      expect(inicio).toBeGreaterThanOrEqual(0);
      const trecho = linhas.slice(inicio, fim + 1).join("\n").replaceAll("/root/.claude/settings.json", join(padrao, "settings.json"));
      const { execFileSync } = await import("node:child_process");
      execFileSync("bash", ["-c", `set -e\n${trecho}`]);

      const depois = JSON.parse(await readFile(join(padrao, "settings.json"), "utf8"));
      expect(depois.hooks).toEqual(JSON.parse(runnerSettingsJson()).hooks);
      // Transcript retention also belongs to vibehub: without it Claude Code deletes the conversation of a
      // card idle for weeks and its `--resume` dies ("No conversation found", 2026-11-10).
      expect(depois.cleanupPeriodDays).toBeGreaterThanOrEqual(365);
      expect(depois.model).toBe("opus");
    } finally {
      await rm(padrao, { recursive: true, force: true });
    }
  });

  it("the PROJECT account: profile guaranteed BEFORE tmux, settings.json seeded (status hooks), -e CLAUDE_CONFIG_DIR", async () => {
    await reg.createAccount({ name: "Personal" });
    const { project, card } = await seed();
    await reg.updateProject(project.id, { defaultAccountSlug: "personal" });
    await ws.openCard(card.id);

    const script = scriptAt(0);
    expect(script).toContain("CLAUDE_CFG='/root/.claude-profiles/personal'");
    expect(script).toContain(`mkdir -p "$CLAUDE_CFG"`);
    // the status hooks live in the default account's settings.json — the guarded copy (only when it
    // does not exist yet) is what keeps the green/amber mirror alive for a new account
    expect(script).toContain(`if [ ! -f "$CLAUDE_CFG/settings.json" ] && [ -f /root/.claude/settings.json ]; then`);
    expect(script).toContain(`cp /root/.claude/settings.json "$CLAUDE_CFG/settings.json"`);
    const tmuxLine = script.split("\n").find((l) => l.includes("tmux"))!;
    expect(tmuxLine).toContain("-e CLAUDE_CONFIG_DIR='/root/.claude-profiles/personal'");
    // and the profile is ensured BEFORE tmux (otherwise claude would start with no settings/hooks)
    expect(script.indexOf(`mkdir -p "$CLAUDE_CFG"`)).toBeLessThan(script.indexOf("tmux has-session"));
  });

  it("perfil de conta que JÁ existe ganha os hooks desta versão ao abrir o card, sem perder login nem ajustes", async () => {
    await reg.createAccount({ name: "Personal" });
    const { project, card } = await seed();
    await reg.updateProject(project.id, { defaultAccountSlug: "personal" });
    await ws.openCard(card.id);

    const perfil = await mkdtemp(join(tmpdir(), "vh-perfil-"));
    try {
      const { writeFile, readFile } = await import("node:fs/promises");
      // profile created on an old version: old hook, and the runner's default also old (nobody reprovisioned)
      const hooksVelhos = { UserPromptSubmit: [{ hooks: [{ type: "command", command: "hook-velho" }] }] };
      await writeFile(join(perfil, "settings.json"), JSON.stringify({ hooks: hooksVelhos, model: "opus", env: { X: "1" } }));

      // The REAL stretch of the open script that takes care of the profile, pointed at the temporary directory.
      const linhas = scriptAt(0).split("\n");
      const inicio = linhas.findIndex((linha) => linha.startsWith("CLAUDE_CFG="));
      const ultimaDoSettings = linhas.findLastIndex((linha) => linha.includes("settings.json"));
      const fim = linhas.findIndex((linha, indice) => indice > ultimaDoSettings && linha === "fi");
      const trechoDoPerfil = linhas
        .slice(inicio, fim + 1)
        .join("\n")
        .replaceAll("'/root/.claude-profiles/personal'", shQuote(perfil));
      const { execFileSync } = await import("node:child_process");
      execFileSync("bash", ["-c", `set -e\n${trechoDoPerfil}`]);

      const perfilDepois = JSON.parse(await readFile(join(perfil, "settings.json"), "utf8"));
      expect(perfilDepois.hooks).toEqual(JSON.parse(runnerSettingsJson()).hooks);
      expect(perfilDepois.cleanupPeriodDays).toBeGreaterThanOrEqual(365);
      expect(perfilDepois.model).toBe("opus");
      expect(perfilDepois.env).toEqual({ X: "1" });
    } finally {
      await rm(perfil, { recursive: true, force: true });
    }
  });

  it("the CARD account overrides the project default", async () => {
    await reg.createAccount({ name: "From Project" });
    await reg.createAccount({ name: "From Card" });
    const { project, card } = await seed();
    await reg.updateProject(project.id, { defaultAccountSlug: "from-project" });
    await reg.updateCard(card.id, { accountSlug: "from-card" });
    await ws.openCard(card.id);

    expect(scriptAt(0)).toContain("-e CLAUDE_CONFIG_DIR='/root/.claude-profiles/from-card'");
    expect(scriptAt(0)).not.toContain("from-project");
  });

  it("an account on a repo-less project applies the profile too", async () => {
    await reg.createAccount({ name: "Personal" });
    const scratch = await reg.createProject({ name: "loose", defaultAccountSlug: "personal" });
    const card = await reg.createCard({ projectId: scratch.id, title: "Idea" });
    await ws.openCard(card.id);
    expect(scriptAt(0)).toContain("-e CLAUDE_CONFIG_DIR='/root/.claude-profiles/personal'");
    expect(scriptAt(0)).not.toContain("git clone");
  });
});

// ---------------------------------------------------------------------------
// Terminal attach
// ---------------------------------------------------------------------------

describe("terminalRemoteArgs / cardAttachArgs (the websocket's COMPLETE attach-or-create)", () => {
  const base = { cardId: "id-1", statusUrl: STATUS_URL };

  it("the attach carries the SAME env and command as the open (a restarted runner keeps its mirror)", () => {
    expect(ws.terminalRemoteArgs(CONTAINER, "card-a1b2c3d4", "/work/x-worktrees/y", base)).toEqual([
      "docker", "exec", "-it", CONTAINER,
      // `env LANG/LC_ALL` BEFORE tmux: if the attach starts the tmux server, it is born in UTF-8
      "env", "LANG=C.UTF-8", "LC_ALL=C.UTF-8",
      "tmux", "new-session", "-A", "-s", "card-a1b2c3d4", "-c", "/work/x-worktrees/y",
      "-e", "VIBEHUB_CARD_ID=id-1", "-e", `VIBEHUB_STATUS_URL=${STATUS_URL}`,
      "-e", `PW_CDP_ENDPOINT=${cardCdpEndpoint("id-1")}`,
      "-e", "LANG=C.UTF-8", "-e", "LC_ALL=C.UTF-8",
      ...gitEnvFor("id-1").flatMap((v) => ["-e", v]),
      ...tmpEnvFor("id-1").flatMap((assignment) => ["-e", assignment]),
      // test runners share the runner's cores with every card: worker cap
      "-e", "VITEST_MAX_THREADS=2", "-e", "VITEST_MIN_THREADS=1", "-e", "VITEST_MAX_FORKS=2", "-e", "VITEST_MIN_FORKS=1",
      CLAUDE,
    ]);
  });

  it("non-default account: -e CLAUDE_CONFIG_DIR of the profile; default: none at all", () => {
    const withAccount = ws.terminalRemoteArgs("c", "card-1", "/w", { ...base, accountConfigDir: "/root/.claude-profiles/personal" });
    expect(withAccount).toContain("CLAUDE_CONFIG_DIR=/root/.claude-profiles/personal");
    // the token guard points at the ACCOUNT profile's .oauth-token
    expect(withAccount.at(-1)).toBe(`${guard("/root/.claude-profiles/personal")}claude; exec bash`);
    expect(ws.terminalRemoteArgs("c", "card-1", "/w", base).join(" ")).not.toContain("CLAUDE_CONFIG_DIR");
  });

  it("shell=true: a SEPARATE <tmux>-sh session with a plain bash, same cwd — the suffix is derived here", () => {
    const args = ws.terminalRemoteArgs("c", "card-a1b2c3d4", "/work/x-worktrees/y", { ...base, shell: true });
    expect(args[args.indexOf("-s") + 1]).toBe("card-a1b2c3d4-sh");
    expect(args[args.indexOf("-c") + 1]).toBe("/work/x-worktrees/y");
    expect(args.at(-1)).toBe(`mkdir -p "$TMPDIR" 2>/dev/null; exec bash`);
    expect(args.join(" ")).not.toContain("claude");
    // still attach-or-create (-A) — reopening the shell returns to the same session
    expect(args).toContain("-A");
  });

  it("cardAttachArgs resolves from the BOARD: worktree cwd, effective account, shell variant", async () => {
    await reg.createAccount({ name: "From Project" });
    await reg.createAccount({ name: "From Card" });
    const { project, card } = await seed();

    const plain = ws.cardAttachArgs(CONTAINER, project, card);
    expect(plain).toContain(`/work/acme--erp-aux-worktrees/${card.worktreeSlug}`);
    expect(plain).toContain(card.tmuxSession);
    expect(plain).toContain(`VIBEHUB_CARD_ID=${card.id}`);
    expect(plain).toContain(`VIBEHUB_STATUS_URL=${STATUS_URL}`);
    expect(plain).toContain(`PW_CDP_ENDPOINT=${cardCdpEndpoint(card.id)}`);
    expect(plain.join(" ")).not.toContain("CLAUDE_CONFIG_DIR");

    const p2 = await reg.updateProject(project.id, { defaultAccountSlug: "from-project" });
    expect(ws.cardAttachArgs(CONTAINER, p2, card)).toContain("CLAUDE_CONFIG_DIR=/root/.claude-profiles/from-project");

    const c2 = await reg.updateCard(card.id, { accountSlug: "from-card" });
    expect(ws.cardAttachArgs(CONTAINER, p2, c2)).toContain("CLAUDE_CONFIG_DIR=/root/.claude-profiles/from-card");

    const sh = ws.cardAttachArgs(CONTAINER, p2, c2, { shell: true });
    expect(sh).toContain(`${card.tmuxSession}-sh`);
    expect(sh.at(-1)).toBe(`mkdir -p "$TMPDIR" 2>/dev/null; exec bash`);
  });

  it("the attach carries the card's git include — the PATH, never the token — and never exports GH_TOKEN", async () => {
    const conn = await reg.addGithubConnection({ login: "octocat" });
    const { project, card } = await seed();
    const p = await reg.updateProject(project.id, { githubConnectionId: conn.id });

    for (const args of [ws.cardAttachArgs(CONTAINER, p, card), ws.cardAttachArgs(CONTAINER, p, card, { shell: true })]) {
      // `-e` per variable, on the tmux new-session: a session the attach CREATES (runner restart)
      // must include the same file the open's session does — the Shell tab's manual git included.
      for (const v of gitEnvFor(card.id)) expect(args[args.indexOf(v) - 1]).toBe("-e");
      // A GH_TOKEN exported at the session's boot is a credential frozen at that moment: after the
      // next author switch it pushes as the PREVIOUS person, silently. The gh wrapper reads the file.
      expect(args.join(" ")).not.toContain("GH_TOKEN");
      expect(args.join(" ")).not.toContain(TOKEN);
    }
  });

  it("cardTerminalCommandLine quotes every element, and cardTerminalCommand goes through the host executor", async () => {
    const { project, card } = await seed();
    const line = ws.cardTerminalCommandLine(CONTAINER, project, card);
    expect(line.startsWith("'docker' 'exec' '-it'")).toBe(true);
    // the claude command is ONE argument, whatever is inside it
    expect(line).toContain(sq(CLAUDE));

    const cmd = ws.cardTerminalCommand(project, card);
    expect(ptyCommand).toHaveBeenCalledWith(line);
    expect(cmd).toEqual({ file: "bash", args: ["-lc", line] });
  });
});

describe("auto-compactação no terminal do card", () => {
  it("a sessão do terminal compacta sozinha a partir de 60% do contexto, antes de abrir o claude", () => {
    const line = ws.sessionCommand({});
    expect(line).toContain("export CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60; ");
    expect(line.indexOf("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")).toBeLessThan(line.indexOf("claude; exec bash"));
  });
});

// ---------------------------------------------------------------------------
// Model whitelist
// ---------------------------------------------------------------------------

describe("per-card model (`claude --model` — the flag, never the env)", () => {
  it("a VALID model becomes a --model flag; an absent one adds nothing", () => {
    expect(ws.sessionCommand({ model: "opus" })).toBe(`${guard()}claude --model opus; exec bash`);
    expect(ws.sessionCommand({})).toBe(CLAUDE);
  });

  it("a versioned id pinned by an older vibehub boots on its FAMILY, never on the account default", () => {
    // A card pinned by an older vibehub holds the versioned id; it must still boot on its family.
    expect(ws.sessionCommand({ model: "claude-opus-5" })).toBe(`${guard()}claude --model opus; exec bash`);
  });

  it("the pin is a FLAG, not ANTHROPIC_DEFAULT_MODEL — the profile's settings.json beats that env", () => {
    // The bug: a card pinned to Opus booted on whatever `/model` last wrote into the SHARED account
    // profile (Fable), because the env is only the default of last resort.
    expect(ws.sessionCommand({ model: "opus" })).not.toContain("ANTHROPIC_DEFAULT_MODEL");
  });

  it("a VALID effort becomes an --effort flag on every fallback; an invalid one adds nothing", () => {
    expect(ws.sessionCommand({ model: "opus", effort: "high" })).toBe(`${guard()}claude --model opus --effort high; exec bash`);
    expect(ws.sessionCommand({ effort: "max", resume: true })).toBe(`${guard()}claude --effort max -c || claude --effort max; exec bash`);
    const bad = ws.sessionCommand({ effort: "high; rm -rf /" });
    expect(bad).toBe(CLAUDE);
    expect(bad).not.toContain("rm -rf");
  });

  it("an INVALID model is IGNORED (no flag, does not throw) — nothing raw reaches the shell", () => {
    const cmd = ws.sessionCommand({ model: "claude-gpt-9; rm -rf /" });
    expect(cmd).toBe(CLAUDE);
    expect(cmd).not.toContain("--model");
    expect(cmd).not.toContain("rm -rf");
  });

  it("the flag rides EVERY fallback of a resume, so no branch silently drops the pin", () => {
    expect(ws.sessionCommand({ model: "sonnet", profileDir: "/root/.claude-profiles/personal", resume: true }))
      .toBe(`${guard("/root/.claude-profiles/personal")}claude --model sonnet -c || claude --model sonnet; exec bash`);
    const imported = ws.sessionCommand({ model: "opus", resumeSessionId: "a1b2c3d4-e5f6-4a4a-8b8b-000011112222" });
    expect(imported.match(/--model opus/g)).toHaveLength(3);
  });

  it("both the attach and the open carry the card's model and effort into the session command", async () => {
    const { project, card } = await seed();
    const c = await reg.updateCard(card.id, { model: "fable", effort: "xhigh" });
    expect(ws.cardAttachArgs(CONTAINER, project, c).at(-1)).toContain("claude --model fable --effort xhigh");

    await ws.openCard(c.id);
    const tmux = lastScript().split("\n").find((l) => l.includes("tmux new-session"))!;
    expect(tmux).toContain("claude --model fable --effort xhigh");

    // a card with no model (the account default): no flag at all. The board hands back the SAME
    // object it stores, so `card` was mutated by updateCard — clear the field explicitly.
    expect(ws.cardAttachArgs(CONTAINER, project, { ...card, model: undefined }).at(-1)).not.toContain("--model");
  });
});

// ---------------------------------------------------------------------------
// Resume semantics
// ---------------------------------------------------------------------------

describe("pause / resume (the session dies; reopening returns to the SAME conversation)", () => {
  const SID = "a1b2c3d4-e5f6-4a4a-8b8b-000011112222";

  it("sessionCommand: first time = plain `claude`; resume = `claude -c || claude`; imported = `--resume <id>` first", () => {
    expect(ws.sessionCommand(false)).toBe(CLAUDE);
    expect(ws.sessionCommand(true)).toBe(CLAUDE_C);
    expect(ws.sessionCommand({ resume: false })).toBe(CLAUDE);
    expect(ws.sessionCommand({ resumeSessionId: SID, resume: true })).toBe(
      `${guard()}claude --resume ${SID} || claude -c || claude; exec bash`,
    );
    expect(ws.sessionCommand({ profileDir: "/root/.claude-profiles/personal" })).toBe(
      `${guard("/root/.claude-profiles/personal")}claude; exec bash`,
    );
  });

  it("a non-uuid resumeSessionId and a traversal profile never reach the shell", () => {
    expect(() => ws.sessionCommand({ resumeSessionId: "x; rm -rf /" })).toThrow(/invalid resumeSessionId/);
    expect(() => ws.sessionCommand({ profileDir: "/root/../etc" })).toThrow(/\.\./);
  });

  it("open: the FIRST one runs plain `claude`; a REOPEN (openedAt) runs `claude -c || claude`", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const tmux1 = scriptAt(0).split("\n").find((l) => l.includes("tmux new-session"))!;
    expect(tmux1).toContain(sq(CLAUDE));
    expect(tmux1).not.toContain("claude -c");

    await ws.openCard(card.id); // the board now has openedAt
    const tmux2 = scriptAt(1).split("\n").find((l) => l.includes("tmux new-session"))!;
    expect(tmux2).toContain(sq(CLAUDE_C));
    expect(tmux2).toMatch(/tmux has-session -t '[^']+' 2>\/dev\/null \|\| LANG=C\.UTF-8 LC_ALL=C\.UTF-8 tmux new-session -d/);
  });

  it("attach: `claude -c ||` ONLY once the card has had a session; the shell variant never resumes", async () => {
    const base = { cardId: "id-1", statusUrl: STATUS_URL };
    expect(ws.terminalRemoteArgs("c", "card-1", "/w", base).at(-1)).toBe(CLAUDE);
    expect(ws.terminalRemoteArgs("c", "card-1", "/w", { ...base, resume: true }).at(-1)).toBe(CLAUDE_C);
    expect(ws.terminalRemoteArgs("c", "card-1", "/w", { ...base, resume: true, shell: true }).at(-1)).toBe(`mkdir -p "$TMPDIR" 2>/dev/null; exec bash`);

    const { project, card } = await seed();
    expect(ws.cardAttachArgs(CONTAINER, project, card).at(-1)).toBe(CLAUDE);
    const opened = (await reg.applyOpenTerminal(card.id))!;
    expect(ws.cardAttachArgs(CONTAINER, project, opened).at(-1)).toBe(CLAUDE_C);
    // a PAUSED card (openedAt stays, pausedAt stamped): the websocket attach already resumes on its own
    const paused = await reg.pauseCard(card.id);
    expect(paused.pausedAt).toBeTypeOf("number");
    expect(ws.cardAttachArgs(CONTAINER, project, paused).at(-1)).toBe(CLAUDE_C);
  });

  it("an IMPORTED session drives both the open and the attach; clearing it goes back to -c", async () => {
    const { project, card } = await seed();
    const c = await reg.updateCard(card.id, { resumeSessionId: SID });
    await ws.openCard(c.id);
    expect(scriptAt(0)).toContain(sq(`${guard()}claude --resume ${SID} || claude -c || claude; exec bash`));
    expect(ws.cardAttachArgs(CONTAINER, project, c).at(-1)).toBe(`${guard()}claude --resume ${SID} || claude -c || claude; exec bash`);
    expect(ws.cardAttachArgs(CONTAINER, project, c, { shell: true }).at(-1)).toBe(`mkdir -p "$TMPDIR" 2>/dev/null; exec bash`);

    const cleared = await reg.updateCard(card.id, { resumeSessionId: null });
    expect(ws.cardAttachArgs(CONTAINER, project, cleared).at(-1)).toBe(CLAUDE_C);
  });

  it("the card's own branch: origin/<branch> when it already exists remotely, else the base", async () => {
    const { card } = await seed();
    const c = await reg.updateCard(card.id, { branch: "feat/imported" });
    await ws.openCard(c.id);
    const script = scriptAt(0);
    expect(script).not.toContain(`card/${card.worktreeSlug}`);
    // order: local exists → add; origin/<branch> exists → -b from it; otherwise → -b from the base
    const iLocal = script.indexOf("show-ref --verify --quiet 'refs/heads/feat/imported'");
    const iRemote = script.indexOf("show-ref --verify --quiet 'refs/remotes/origin/feat/imported'");
    const iFromRemote = script.indexOf("worktree add \"$WT\" -b 'feat/imported' 'origin/feat/imported'");
    const iFromBase = script.indexOf("worktree add \"$WT\" -b 'feat/imported' 'origin/dev'");
    expect(iLocal).toBeGreaterThan(-1);
    expect(iRemote).toBeGreaterThan(iLocal);
    expect(iFromRemote).toBeGreaterThan(iRemote);
    expect(iFromBase).toBeGreaterThan(iFromRemote);
  });

  it("pauseCard: the board is paused and BOTH sessions (claude and -sh) die in one command", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    runScript.mockClear();

    const paused = await ws.pauseCard(card.id, "tester");
    expect(paused.pausedAt).toBeTypeOf("number");
    expect(paused.column).toBe("paused");
    expect(paused.status).toBeNull();

    expect(runScript).toHaveBeenCalledTimes(1);
    const cmd = scriptAt(0);
    expect(cmd).toContain(`docker exec -i '${CONTAINER}' bash -s`);
    expect(cmd).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(cmd).toContain(`tmux kill-session -t '${card.tmuxSession}-sh'`);
    expect(cmd).toContain("|| true"); // best-effort: a missing session is not an error
    expect((await reg.getCard(card.id))?.pausedAt).toBe(paused.pausedAt);
  });

  it("pauseCard: a card the runner confirms is BUSY is a PENDING pause — it moves, the session STAYS ALIVE", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working"); // Claude is busy
    runScript.mockClear();
    // The runner agrees: that pane is generating right now.
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} busy\n`, stderr: "" });

    const pending = await ws.pauseCard(card.id, "tester");
    expect(pending.column).toBe("paused");
    expect(pending.pausedAt ?? null).toBeNull();
    expect(pending.status).toBe("working");
    // ONE call: the read-only probe. Nothing was killed.
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain("capture-pane");
    expect(scriptAt(0)).not.toContain("kill-session");
  });

  it("pauseCard: a `working` dot the runner CONTRADICTS (idle pane) pauses for real, right away", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    runScript.mockClear();
    // The card is parked on a menu / a prompt: the dot is stale and no Stop hook is ever coming.
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} idle\n`, stderr: "" });

    const paused = await ws.pauseCard(card.id, "tester");
    expect(paused.pausedAt).toBeTypeOf("number");
    expect(paused.status).toBeNull();
    expect(runScript).toHaveBeenCalledTimes(2); // probe, then the kill
    expect(scriptAt(1)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(scriptAt(1)).toContain(`tmux kill-session -t '${card.tmuxSession}-sh'`);
  });

  it("pauseCard: o turno do chat nativo vale antes de o board marcar o card como trabalhando", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const agentState = await import("./agentState.js");
    onTestFinished(agentState.onCardDriverProbe((cardId) => (cardId === card.id ? "turn" : "none")));
    runScript.mockClear();
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} idle\n`, stderr: "" });

    const pending = await ws.pauseCard(card.id, "tester");

    expect(pending.column).toBe("paused");
    expect(pending.pausedAt ?? null).toBeNull();
    expect(runScript).not.toHaveBeenCalled();
  });

  it("pauseCard: o turno que termina enquanto o runner é sondado deixa a pausa valer na hora", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    runScript.mockClear();
    runScript.mockImplementation(async (script: string) => {
      await reg.applyCardStatus(card.id, "waiting");
      return probeAnswer(script, "busy") ?? { stdout: "", stderr: "" };
    });

    const paused = await ws.pauseCard(card.id, "tester");

    expect(paused.pausedAt).toBeTypeOf("number");
  });

  it("pauseCard: a session that is GONE pauses for real; an unreachable runner keeps the pause pending", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    runScript.mockClear();
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} gone\n`, stderr: "" });
    expect((await ws.pauseCard(card.id)).pausedAt).toBeTypeOf("number");

    // A second card, this time with a runner that does not answer: the probe is `unknown`, so the
    // polite behaviour wins — never cut a Claude off because Docker had a bad second.
    const other = await reg.createCard({ projectId: card.projectId, title: "other" });
    runScript.mockResolvedValue({ stdout: "", stderr: "" });
    await ws.openCard(other.id);
    await reg.applyCardStatus(other.id, "working");
    runScript.mockClear();
    runScript.mockRejectedValue(new Error("host is down"));
    const pending = await ws.pauseCard(other.id);
    expect(pending.pausedAt ?? null).toBeNull();
    expect(pending.column).toBe("paused");
  });

  it("pauseCard: com um turno do chat nativo em andamento, a pausa fica pendente mesmo com o painel do tmux ocioso", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const agent = await import("./agentState.js");
    onTestFinished(agent.onCardDriverProbe((cardId) => (cardId === card.id ? "turn" : "none")));
    runScript.mockClear();
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} idle\n`, stderr: "" });

    const pending = await ws.pauseCard(card.id, "tester");

    expect(pending.column).toBe("paused");
    expect(pending.pausedAt ?? null).toBeNull();
    expect(pending.status).toBe("working");
    const killScripts = runScript.mock.calls.map(([script]) => String(script)).filter((script) => script.includes("kill-session"));
    expect(killScripts).toEqual([]);
  });

  it("pauseCard: um turno do chat nativo que começa enquanto o runner é sondado também deixa a pausa pendente", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const driver: { activity: DriverActivity } = { activity: "idle" };
    const agent = await import("./agentState.js");
    onTestFinished(agent.onCardDriverProbe((cardId) => (cardId === card.id ? driver.activity : "none")));
    runScript.mockClear();
    runScript.mockImplementation(async (script: string) => {
      driver.activity = "turn";
      return probeAnswer(script) ?? { stdout: "", stderr: "" };
    });

    const pending = await ws.pauseCard(card.id, "tester");

    expect(pending.pausedAt ?? null).toBeNull();
    const killScripts = runScript.mock.calls.map(([script]) => String(script)).filter((script) => script.includes("kill-session"));
    expect(killScripts).toEqual([]);
  });

  it("pauseCard: a card never opened / unknown THROWS and nothing runs; a dead host does not undo the pause", async () => {
    const { card } = await seed();
    await expect(ws.pauseCard(card.id)).rejects.toThrow(/never opened/);
    await expect(ws.pauseCard("nope")).rejects.toThrow(/card not found/);
    expect(runScript).not.toHaveBeenCalled();

    await ws.openCard(card.id);
    runScript.mockRejectedValue(new Error("host is down"));
    expect((await ws.pauseCard(card.id)).pausedAt).toBeTypeOf("number");
  });

  it("resuming: openCard after a pause clears pausedAt and the session is born with `claude -c`", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await ws.pauseCard(card.id);
    const resumed = await ws.openCard(card.id);
    expect(resumed.pausedAt).toBeNull();
    expect(resumed.column).toBe("waiting");
    expect(lastScript()).toContain(sq(CLAUDE_C));
  });
});

// ---------------------------------------------------------------------------
// Restart / kill / drop
// ---------------------------------------------------------------------------

describe("restart (single and all) — a working card is protected", () => {
  it("cardsToRestart (PURE): only idle cards with a live session", () => {
    const cards = [
      { id: "a", openedAt: 1, pausedAt: null, status: "waiting" as const }, // idle and live → in
      { id: "b", openedAt: 1, pausedAt: null, status: null }, // no status, live → in
      { id: "c", openedAt: 1, pausedAt: null, status: "working" as const }, // busy → OUT
      { id: "d", openedAt: undefined, pausedAt: null, status: "waiting" as const }, // never opened → out
      { id: "e", openedAt: 1, pausedAt: 123, status: "waiting" as const }, // paused → out
    ];
    expect(ws.cardsToRestart(cards).map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("cardsToHibernate (PURE): idle live sessions older than the threshold, never a working one", () => {
    const now = 1_700_000_000_000; // a real epoch: the threshold is measured against real stamps
    const old = now - 4 * 60 * 60_000; // four hours ago
    const recent = now - 60_000;
    const cards = [
      { id: "a", openedAt: old, pausedAt: null, status: "waiting" as const, statusAt: old }, // cold → in
      { id: "b", openedAt: old, pausedAt: null, status: null, statusAt: undefined }, // opened, never spoke → in
      { id: "c", openedAt: old, pausedAt: null, status: "waiting" as const, statusAt: recent }, // just spoke → out
      { id: "d", openedAt: old, pausedAt: null, status: "working" as const, statusAt: old }, // busy → OUT
      { id: "e", openedAt: undefined, pausedAt: null, status: null, statusAt: undefined }, // never opened → out
      { id: "f", openedAt: old, pausedAt: old, status: null, statusAt: undefined }, // paused → out
      { id: "g", openedAt: old, pausedAt: null, hibernatedAt: old, status: null, statusAt: undefined }, // already cold → out
    ];
    const threeHours = 3 * 60 * 60_000;
    expect(ws.cardsToHibernate(cards, now, threeHours).map((c) => c.id)).toEqual(["a", "b"]);
    // 0 (or less) is how the setting spells "never".
    expect(ws.cardsToHibernate(cards, now, 0)).toEqual([]);
  });

  it.each([
    ["ociosa numa coluna viva", { column: "waiting" as const }],
    ["parada em Concluído", { column: "done" as const }],
  ])("cardsToHibernate: a central do projeto nunca é escolhida, mesmo %s há dias", (_situation, where) => {
    const now = 1_700_000_000_000;
    const daysAgo = now - 5 * 24 * 60 * 60_000;
    const silentSession = { openedAt: daysAgo, pausedAt: null, status: null, statusAt: daysAgo, ...where };
    const cards = [
      { id: "central", central: true as const, ...silentSession },
      { id: "work", ...silentSession },
    ];
    expect(ws.cardsToHibernate(cards, now, 3 * 60 * 60_000).map((card) => card.id)).toEqual(["work"]);
  });

  /**
   * THE INCIDENT (production, 2026-09-17): `openedAt` is stamped on the FIRST open and never
   * re-stamped, and a conversation held in the NATIVE CHAT never moves the hook-reported
   * `statusAt`. So the sweep measured a card someone was actively typing into as "sem sinal de
   * vida há horas" and hibernated it — which kills the SDK driver under a live conversation and
   * ate the message the person had just sent. Two answers, both pinned here.
   */
  it("cardsToHibernate: quem acabou de digitar no card NÃO é hibernado (humanActiveAt conta)", () => {
    const now = 1_700_000_000_000;
    const old = now - 4 * 60 * 60_000;
    const cards = [
      // opened days ago, the chat never touches statusAt — but a message went in a minute ago
      { id: "chat", openedAt: old, pausedAt: null, status: null, statusAt: undefined, humanActiveAt: now - 60_000 },
      { id: "cold", openedAt: old, pausedAt: null, status: null, statusAt: undefined, humanActiveAt: old },
    ];
    expect(ws.cardsToHibernate(cards, now, 3 * 60 * 60_000).map((c) => c.id)).toEqual(["cold"]);
    expect(ws.lastActivityAt(cards[0]!)).toBe(now - 60_000);
  });

  it("cardsToHibernate: um card com chat nativo VIVO é vetado, mesmo frio no relógio", () => {
    const now = 1_700_000_000_000;
    const old = now - 4 * 60 * 60_000;
    const cards = [
      { id: "driving", openedAt: old, pausedAt: null, status: null, statusAt: undefined },
      { id: "cold", openedAt: old, pausedAt: null, status: null, statusAt: undefined },
    ];
    const inUse = (id: string) => id === "driving"; // what hasDriverSession answers in production
    expect(ws.cardsToHibernate(cards, now, 3 * 60 * 60_000, inUse).map((c) => c.id)).toEqual(["cold"]);
  });

  it("cardsToHibernate: um card CONCLUÍDO dorme após DONE_HIBERNATE_MS de silêncio, mesmo 'working', com chat vivo e com o ajuste em 'nunca'", () => {
    const now = 1_700_000_000_000;
    const silent = now - ws.DONE_HIBERNATE_MS;
    const recent = now - 60_000;
    const cards = [
      // concluded mid-turn: the last report was `working` and the idle one never came
      { id: "stuck", column: "done" as const, openedAt: silent, pausedAt: null, status: "working" as const, statusAt: silent },
      { id: "quiet", column: "done" as const, openedAt: silent, pausedAt: null, status: "waiting" as const, statusAt: silent },
      // still talking (hooks keep moving statusAt) — a real turn is never cut
      { id: "busy", column: "done" as const, openedAt: silent, pausedAt: null, status: "working" as const, statusAt: recent },
      // somebody typed into it a minute ago
      { id: "typed", column: "done" as const, openedAt: silent, pausedAt: null, status: null, statusAt: silent, humanActiveAt: recent },
      // an OPEN card with the same silence follows the idle setting, not this clock
      { id: "open", column: "waiting" as const, openedAt: silent, pausedAt: null, status: "waiting" as const, statusAt: silent },
    ];
    const allDriving = () => true;
    expect(ws.cardsToHibernate(cards, now, 0, allDriving).map((c) => c.id)).toEqual(["stuck", "quiet"]);
    expect(ws.cardsToHibernate(cards, now, 3 * 60 * 60_000).map((c) => c.id)).toEqual(["stuck", "quiet"]);
  });

  it("isCardInUse: o veto é registrado (o manager do SDK pendura hasDriverSession aqui)", () => {
    expect(ws.isCardInUse("qualquer")).toBe(false);
    const off = ws.onCardInUseProbe((id) => id === "em-uso");
    expect(ws.isCardInUse("em-uso")).toBe(true);
    expect(ws.isCardInUse("outro")).toBe(false);
    // a probe that throws must never break the sweep
    const offBad = ws.onCardInUseProbe(() => { throw new Error("boom"); });
    expect(ws.isCardInUse("outro")).toBe(false);
    offBad();
    off();
    expect(ws.isCardInUse("em-uso")).toBe(false);
  });

  it("hibernateCard: kills BOTH sessions and leaves the card in its column", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const before = await reg.getCard(card.id);
    runScript.mockClear();

    const cold = await ws.hibernateCard(card.id, "tester");
    expect(cold?.hibernatedAt).toBeGreaterThan(0);
    expect(cold?.column).toBe(before?.column);
    expect(cold?.position).toBe(before?.position);
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(scriptAt(0)).toContain(`${card.tmuxSession}-sh`);

    // Nothing to hibernate = nothing happens, and no script is run.
    runScript.mockClear();
    expect(await ws.hibernateCard(card.id)).toBeUndefined();
    expect(await ws.hibernateCard("nope")).toBeUndefined();
    expect(runScript).not.toHaveBeenCalled();
  });

  it("sweepIdleCards: hibernates the silent ones, spares the working one, and honours 0 = off", async () => {
    const p = await reg.createProject({ name: "x" });
    const cold = await reg.createCard({ projectId: p.id, title: "cold" });
    const busy = await reg.createCard({ projectId: p.id, title: "busy" });
    await ws.openCard(cold.id);
    await ws.openCard(busy.id);
    await reg.applyCardStatus(cold.id, "waiting");
    await reg.applyCardStatus(busy.id, "working");

    const settings = await import("../settings/settings.js");
    await settings.updateSettings({ idleHibernateMinutes: 180 });

    // Nothing is old enough yet.
    expect(await ws.sweepIdleCards(Date.now())).toBe(0);

    // Four hours later, the idle one goes cold and the working one does not.
    runScript.mockClear();
    runScript.mockImplementation(async (script: string) => probeAnswer(script) ?? { stdout: "", stderr: "" });
    const later = Date.now() + 4 * 60 * 60_000;
    expect(await ws.sweepIdleCards(later)).toBe(1);
    expect((await reg.getCard(cold.id))?.hibernatedAt).toBeGreaterThan(0);
    expect((await reg.getCard(busy.id))?.hibernatedAt ?? null).toBeNull();
    expect(lastScript()).toContain(`tmux kill-session -t '${cold.tmuxSession}'`);

    // Turned off: even a card that has been silent for days is left alone.
    await settings.updateSettings({ idleHibernateMinutes: 0 });
    await ws.openCard(cold.id);
    expect(await ws.sweepIdleCards(later + 24 * 60 * 60_000)).toBe(0);
    expect((await reg.getCard(cold.id))?.hibernatedAt ?? null).toBeNull();
  });

  it("restartCard: kills ONLY the claude session (not -sh) and does NOT touch the board", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const before = await reg.getCard(card.id);
    runScript.mockClear();

    expect((await ws.restartCard(card.id, "tester")).id).toBe(card.id);
    const after = await reg.getCard(card.id);
    expect(after?.column).toBe(before?.column);
    expect(after?.openedAt).toBe(before?.openedAt);
    expect(after?.pausedAt ?? null).toBe(before?.pausedAt ?? null);
    expect(after?.status ?? null).toBe(before?.status ?? null);

    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(scriptAt(0)).not.toContain(`${card.tmuxSession}-sh`);

    await expect(ws.restartCard("nope")).rejects.toThrow(/card not found/);
  });

  it("applySessionChange: a model switch on an IDLE live session ends it (the reattach starts Claude on the new model)", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const before = { ...(await reg.getCard(card.id))! }; // a COPY: the registry mutates what it hands back
    const after = await reg.updateCard(card.id, { model: "claude-opus-5" });
    runScript.mockClear();

    expect(await ws.applySessionChange(before, after)).toBe("restarted");
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect((await reg.getCard(card.id))?.restartPendingAt ?? null).toBeNull();
  });

  it("applySessionChange: an EFFORT switch alone restarts too — `--effort` is read only when Claude starts", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: "max" });
    runScript.mockClear();

    expect(await ws.applySessionChange(before, after)).toBe("restarted");
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
  });

  it("applySessionChange: an EFFORT switch MID-TURN goes into the native chat's live session — no restart, nothing pending", async () => {
    // Production, 2026-10-27 (card review-prs-albert-ee7c): Médio → Alto with the turn running became
    // a pending restart, the turn went on with subagents in the background and never let it happen —
    // the session stayed on `medium`. The driver takes the level in place now.
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const applied: Array<[string, string]> = [];
    const agent = await import("./agentState.js");
    agent.onCardEffortApplier((id, effort) => { applied.push([id, effort]); return Promise.resolve(true); });
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: "high" });
    runScript.mockClear();

    expect(await ws.applySessionChange(before, after)).toBe("live");
    expect(applied).toEqual([[card.id, "high"]]);
    expect(runScript).not.toHaveBeenCalled(); // nothing killed: the turn goes on where it was
    const now = await reg.getCard(card.id);
    expect(now?.restartPendingAt ?? null).toBeNull();
    expect(now?.status).toBe("working");

    // Idle, same thing: the driver takes it, no restart of a conversation that is fine as it is.
    await reg.applyCardStatus(card.id, "waiting");
    const beforeIdle = { ...(await reg.getCard(card.id))! };
    const afterIdle = await reg.updateCard(card.id, { effort: "xhigh" });
    runScript.mockClear();
    expect(await ws.applySessionChange(beforeIdle, afterIdle)).toBe("live");
    expect(applied.at(-1)).toEqual([card.id, "xhigh"]);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("applySessionChange: what the live driver cannot take still restarts — no driver, a model or account in the switch", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const agent = await import("./agentState.js");
    let driverUp = false;
    const applied: Array<string | null> = [];
    const off = agent.onCardEffortApplier((_id, effort) => { applied.push(effort); return Promise.resolve(driverUp); });

    // No driver (a terminal card, a driver that idled out): the old restart, onto the pin.
    const b1 = { ...(await reg.getCard(card.id))! };
    const a1 = await reg.updateCard(card.id, { effort: "high" });
    runScript.mockClear();
    expect(await ws.applySessionChange(b1, a1)).toBe("restarted");
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);

    driverUp = true;
    applied.length = 0;
    // Model and effort together: the model is read only at start, so the session restarts.
    const b2 = { ...(await reg.getCard(card.id))! };
    const a2 = await reg.updateCard(card.id, { model: "claude-opus-5", effort: "max" });
    runScript.mockClear();
    expect(await ws.applySessionChange(b2, a2)).toBe("restarted");
    expect(applied).toEqual([]);

    // Back to the account default with NO driver (a terminal card): the restart, onto no `--effort`.
    driverUp = false;
    const b3 = { ...(await reg.getCard(card.id))! };
    const a3 = await reg.updateCard(card.id, { effort: null });
    runScript.mockClear();
    expect(await ws.applySessionChange(b3, a3)).toBe("restarted");
    off();
  });

  it("applySessionChange: BACK TO THE ACCOUNT DEFAULT mid-turn goes live too — the driver restores the account's level, nothing restarts", async () => {
    // "Usar a inteligência padrão da conta" was the one effort switch that still ended the session:
    // the live flag layer was thought to know only levels. It knows the way back (sdk-driver.mjs,
    // restoreAccountEffort), so killing the turn in flight — a foreground subagent with it — was
    // for nothing.
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.updateCard(card.id, { effort: "xhigh" });
    await reg.applyCardStatus(card.id, "working");
    const agent = await import("./agentState.js");
    const applied: Array<[string, string | null]> = [];
    const off = agent.onCardEffortApplier((id, effort) => { applied.push([id, effort]); return Promise.resolve(true); });
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: null });
    runScript.mockClear();

    expect(await ws.applySessionChange(before, after)).toBe("live");
    expect(applied).toEqual([[card.id, null]]);
    expect(runScript).not.toHaveBeenCalled();
    const now = await reg.getCard(card.id);
    expect(now?.restartPendingAt ?? null).toBeNull();
    expect(now?.status).toBe("working");
    off();
  });

  it("applySessionChange: a live driver that does NOT CONFIRM the switch never reads as live — mid-turn it waits for idle", async () => {
    // The screen said "já valendo" as soon as the level was written to the driver's stdin; a session
    // that refused it only left a line in the driver's trace. Now the driver's answer decides.
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const agent = await import("./agentState.js");
    const asked: Array<string | null> = [];
    const off = agent.onCardEffortApplier((_id, effort) => { asked.push(effort); return Promise.resolve(false); });
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: "medium" });
    runScript.mockClear();
    expect(await ws.applySessionChange(before, after)).toBe("pending");
    expect(asked).toEqual(["medium"]);
    expect(runScript).not.toHaveBeenCalled();
    expect((await reg.getCard(card.id))?.restartReason).toBe("config");
    off();
  });

  it("applySessionChange: a card that starts WORKING while the switch waits for the driver is never restarted under the new turn", async () => {
    // Review of PR #259 (f1): the wait for the driver's answer can last seconds, and the restart-or-
    // pending decision read the card from BEFORE it. Idle → a message goes out during the wait → the
    // driver refuses → the old snapshot said idle and the restart killed the turn that just began.
    // `after` is the store's LIVE record only while the cache holds; the other back of a blue/green
    // deploy writing board.json makes the store reload, and from then on `after` is a stale copy.
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const agent = await import("./agentState.js");
    const off = agent.onCardEffortApplier(async () => {
      reg.resetForTesting();
      await reg.applyCardStatus(card.id, "working");
      return false;
    });
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: "medium" });
    expect(after.status).toBe("waiting");
    runScript.mockClear();
    expect(await ws.applySessionChange(before, after)).toBe("pending");
    expect(runScript).not.toHaveBeenCalled();
    expect((await reg.getCard(card.id))?.restartReason).toBe("config");
    off();
  });

  it("applySessionChange: a card deleted while the switch waits for the driver has nothing left to restart", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    const agent = await import("./agentState.js");
    const off = agent.onCardEffortApplier(async () => {
      await reg.removeCard(card.id);
      return false;
    });
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { effort: "medium" });
    runScript.mockClear();
    expect(await ws.applySessionChange(before, after)).toBe("none");
    expect(runScript).not.toHaveBeenCalled();
    off();
  });

  it("applySessionChange: a TERMINAL card (no driver) switching effort while Claude WORKS waits for idle — the task is never cut", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const agent = await import("./agentState.js");
    const off = agent.onCardEffortApplier(() => Promise.resolve(false));
    for (const level of ["high", null] as const) {
      const before = { ...(await reg.getCard(card.id))! };
      const after = await reg.updateCard(card.id, { effort: level });
      runScript.mockClear();
      expect(await ws.applySessionChange(before, after)).toBe("pending");
      expect(runScript).not.toHaveBeenCalled();
      expect((await reg.getCard(card.id))?.restartReason).toBe("config");
    }
    off();
  });

  it("applySessionChange: switching while Claude WORKS flags the card instead of interrupting the task", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const before = { ...(await reg.getCard(card.id))! };
    const after = await reg.updateCard(card.id, { model: "claude-opus-5" });
    runScript.mockClear();

    expect(await ws.applySessionChange(before, after)).toBe("pending");
    expect(runScript).not.toHaveBeenCalled();
    const flagged = await reg.getCard(card.id);
    expect(flagged?.restartReason).toBe("config");
    expect(flagged?.restartPendingAt).toBeTruthy();
  });

  it("applySessionChange: an ACCOUNT switch counts too, and an unrelated edit or a dead session changes nothing", async () => {
    const { card } = await seed();
    const account = await reg.createAccount({ name: "Personal" });
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");

    const beforeAccount = { ...(await reg.getCard(card.id))! };
    const withAccount = await reg.updateCard(card.id, { accountSlug: account.slug });
    runScript.mockClear();
    expect(await ws.applySessionChange(beforeAccount, withAccount)).toBe("restarted");

    // A title edit is not a session change.
    const beforeTitle = { ...(await reg.getCard(card.id))! };
    const renamed = await reg.updateCard(card.id, { title: "renamed" });
    runScript.mockClear();
    expect(await ws.applySessionChange(beforeTitle, renamed)).toBe("none");
    expect(runScript).not.toHaveBeenCalled();

    // No live session (paused): the pin is simply what the next start will use.
    await reg.pauseCard(card.id);
    const beforePaused = { ...(await reg.getCard(card.id))! };
    const pinned = await reg.updateCard(card.id, { model: "claude-haiku-4-5" });
    runScript.mockClear();
    expect(await ws.applySessionChange(beforePaused, pinned)).toBe("none");
    expect(runScript).not.toHaveBeenCalled();
  });

  it("restartAllCards: restarts only the idle ones, SKIPS the working ones, ignores the never-opened", async () => {
    const p = await reg.createProject({ name: "x" });
    const idle = await reg.createCard({ projectId: p.id, title: "idle" });
    const busy = await reg.createCard({ projectId: p.id, title: "busy" });
    await reg.createCard({ projectId: p.id, title: "never opened" });
    await ws.openCard(idle.id);
    await ws.openCard(busy.id);
    await reg.applyCardStatus(idle.id, "waiting");
    await reg.applyCardStatus(busy.id, "working");
    runScript.mockClear();

    expect(await ws.restartAllCards("tester")).toEqual({ restarted: 1, skipped: 1 });
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${idle.tmuxSession}'`);
    expect(scriptAt(0)).not.toContain(busy.tmuxSession);
  });

  it("restartAllCards: a host that is down RESOLVES (best-effort) and says nothing was restarted", async () => {
    const p = await reg.createProject({ name: "y" });
    const c1 = await reg.createCard({ projectId: p.id, title: "c1" });
    const c2 = await reg.createCard({ projectId: p.id, title: "c2" });
    await ws.openCard(c1.id);
    await ws.openCard(c2.id);
    runScript.mockRejectedValue(new Error("host is down"));
    expect(await ws.restartAllCards()).toEqual({ restarted: 0, skipped: 0 });
  });

  /**
   * One exec for every card means one exec can fail HALFWAY — a timeout after the script already
   * ended some sessions. Counting all-or-nothing reported "0 restarted" for Claudes that were in
   * fact taken down, with no trace of which: the count (and the per-card audit) follow what the
   * runner said it ended.
   */
  it("restartAllCards / restartStaggered: a run cut short counts — and audits — the sessions it DID end", async () => {
    const p = await reg.createProject({ name: "half" });
    const cards = [];
    for (const title of ["a", "b", "c"]) {
      const c = await reg.createCard({ projectId: p.id, title });
      await ws.openCard(c.id);
      cards.push(c);
    }
    const [first, second] = cards as [typeof cards[number], typeof cards[number]];
    const halfway = async (script: string, opts?: import("../../runtime/host.js").ExecOpts) => {
      // What the real script prints right after each kill-session, split across chunks on purpose.
      const lines = [first, second].map((c) => `vibehub-session-ended ${c.tmuxSession}\n`).join("");
      opts?.onChunk?.(lines.slice(0, 10));
      opts?.onChunk?.(lines.slice(10));
      expect(script).toContain("vibehub-session-ended");
      throw new host.HostExecError("host command timed out", { timedOut: true });
    };
    const { logger } = await import("../../utils/logger.js");
    const infoSpy = vi.spyOn(logger, "info");
    runScript.mockImplementation(halfway);
    expect(await ws.restartAllCards("tester")).toEqual({ restarted: 2, skipped: 0 });
    const restartedSlugs = infoSpy.mock.calls
      .map(([fields]) => fields as unknown as { action?: string; card?: string })
      .filter((f) => f.action === "card.restart")
      .map((f) => f.card);
    expect(restartedSlugs).toEqual([first.worktreeSlug, second.worktreeSlug]);

    expect(await ws.restartStaggered("mcp")).toEqual({ restarted: 2, pending: 0, failed: 1 });
  });

  it("restartAllCards / restartStaggered: ONE docker exec for every card, not one per card", async () => {
    const p = await reg.createProject({ name: "z" });
    const cards = [];
    for (const title of ["a", "b", "c"]) {
      const c = await reg.createCard({ projectId: p.id, title });
      await ws.openCard(c.id);
      cards.push(c);
    }
    runScript.mockClear();
    expect(await ws.restartAllCards()).toEqual({ restarted: 3, skipped: 0 });
    expect(runScript).toHaveBeenCalledTimes(1);
    for (const c of cards) expect(scriptAt(0)).toContain(`tmux kill-session -t '${c.tmuxSession}'`);

    runScript.mockClear();
    expect(await ws.restartStaggered("mcp")).toEqual({ restarted: 3, pending: 0, failed: 0 });
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("sweepIdleCards: ASKS THE RUNNER first — a card generating with silent hooks is spared, a runner that cannot answer too", async () => {
    // Production, 21/10/2026 (voice card 7d49): the TUI's status hooks pointed at a dead blue/green
    // port, so the board never saw `working`; the sweep hibernated the card 5 s after a Write, mid-task.
    const p = await reg.createProject({ name: "voz" });
    const busy = await reg.createCard({ projectId: p.id, title: "redesenhando a esfera" });
    const cold = await reg.createCard({ projectId: p.id, title: "parado" });
    await ws.openCard(busy.id);
    await ws.openCard(cold.id);
    const settings = await import("../settings/settings.js");
    await settings.updateSettings({ idleHibernateMinutes: 180 });
    const later = Date.now() + 4 * 60 * 60_000;
    runScript.mockImplementation(async (script: string) => {
      if (String(script).includes("esc to interrupt")) {
        return { stdout: `${busy.tmuxSession} busy\n${cold.tmuxSession} idle`, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    expect(await ws.sweepIdleCards(later)).toBe(1);
    expect((await reg.getCard(busy.id))?.hibernatedAt ?? null).toBeNull();
    expect((await reg.getCard(busy.id))?.activityAt).toBeGreaterThan(0); // spared AND stamped
    expect((await reg.getCard(cold.id))?.hibernatedAt).toBeGreaterThan(0);

    // A runner that does not answer the probe: nobody is killed on a guess.
    const other = await reg.createCard({ projectId: p.id, title: "sem resposta" });
    await ws.openCard(other.id);
    runScript.mockImplementation(async () => ({ stdout: "", stderr: "" }));
    expect(await ws.sweepIdleCards(later + 4 * 60 * 60_000)).toBe(0);
    expect((await reg.getCard(other.id))?.hibernatedAt ?? null).toBeNull();
  });

  it("sweepIdleCards: a card REOPENED (or instructed) just now is not put back to sleep by the next tick", async () => {
    // openedAt is stamped once: before `activityAt`, a card first opened hours ago measured as idle
    // the moment ChatGPT reopened it, and the next tick (≤ 5 min) hibernated it again.
    const p = await reg.createProject({ name: "reabre" });
    const c = await reg.createCard({ projectId: p.id, title: "antigo" });
    await ws.openCard(c.id);
    const settings = await import("../settings/settings.js");
    await settings.updateSettings({ idleHibernateMinutes: 180 });
    runScript.mockImplementation(async (script: string) => probeAnswer(script) ?? { stdout: "", stderr: "" });
    const later = Date.now() + 4 * 60 * 60_000;
    expect(await ws.sweepIdleCards(later)).toBe(1); // genuinely idle for 4 h: sleeps
    vi.useFakeTimers({ now: later + 60_000, toFake: ["Date"] });
    try {
      await ws.openCard(c.id); // reopened by the external MCP, four hours after the first open
      expect(await ws.sweepIdleCards(later + 5 * 60_000)).toBe(0);
      expect((await reg.getCard(c.id))?.hibernatedAt ?? null).toBeNull();
      await reg.markCardActivity(c.id); // an order delivered: the clock restarts again
      expect(ws.lastActivityAt((await reg.getCard(c.id))!)).toBe(later + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweepIdleCards: hibernates one card at a time — never a burst of docker execs at the runner", async () => {
    const p = await reg.createProject({ name: "w" });
    for (const title of ["a", "b", "c"]) {
      const c = await reg.createCard({ projectId: p.id, title });
      await ws.openCard(c.id);
      await reg.applyCardStatus(c.id, "waiting");
    }
    const settings = await import("../settings/settings.js");
    await settings.updateSettings({ idleHibernateMinutes: 180 });
    let inFlight = 0;
    let peak = 0;
    runScript.mockImplementation(async (script: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return probeAnswer(script) ?? { stdout: "", stderr: "" };
    });
    expect(await ws.sweepIdleCards(Date.now() + 4 * 60 * 60_000)).toBe(3);
    expect(peak).toBe(1);
  });

  it("sweepIdleCards: a tick that lands while the previous pass is still running does NOT start a second one", async () => {
    const p = await reg.createProject({ name: "w2" });
    for (const title of ["a", "b"]) {
      const c = await reg.createCard({ projectId: p.id, title });
      await ws.openCard(c.id);
      await reg.applyCardStatus(c.id, "waiting");
    }
    const settings = await import("../settings/settings.js");
    await settings.updateSettings({ idleHibernateMinutes: 180 });
    // The runner is slow: the first pass parks on its first hibernate until the test lets it go.
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = (): void => {};
    const firstExec = new Promise<void>((resolve) => { entered = resolve; });
    let inFlight = 0;
    let peak = 0;
    runScript.mockImplementation(async (script: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      entered();
      await gate;
      inFlight -= 1;
      return probeAnswer(script) ?? { stdout: "", stderr: "" };
    });
    const later = Date.now() + 4 * 60 * 60_000;
    const first = ws.sweepIdleCards(later);
    await firstExec;
    // The interval's next tick, while the first pass is still on the runner.
    expect(await ws.sweepIdleCards(later)).toBe(0);
    release();
    expect(await first).toBe(2);
    expect(peak).toBe(1);
    // The lock is released with the pass: the next tick sweeps again (and finds nothing left).
    const card = await reg.createCard({ projectId: p.id, title: "c" });
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "waiting");
    expect(await ws.sweepIdleCards(later)).toBe(1);
  });

  it("restartStaggered: idle cards restart NOW, working cards are FLAGGED instead of interrupted", async () => {
    const p = await reg.createProject({ name: "x" });
    const idle = await reg.createCard({ projectId: p.id, title: "idle" });
    const busy = await reg.createCard({ projectId: p.id, title: "busy" });
    const untouched = await reg.createCard({ projectId: p.id, title: "never opened" });
    await ws.openCard(idle.id);
    await ws.openCard(busy.id);
    await reg.applyCardStatus(idle.id, "waiting");
    await reg.applyCardStatus(busy.id, "working");
    runScript.mockClear();

    expect(await ws.restartStaggered("brain", "tester")).toEqual({ restarted: 1, pending: 1, failed: 0 });

    // the idle one had its session killed right away (it reopens with `claude -c`, re-reading the brain)
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${idle.tmuxSession}'`);
    expect(scriptAt(0)).not.toContain(busy.tmuxSession);
    // ...and the board was NOT touched for it: no flag, no column change
    const idleAfter = await reg.getCard(idle.id);
    expect(idleAfter?.restartPendingAt ?? null).toBeNull();
    expect(idleAfter?.column).toBe("waiting");

    // the working one was flagged, never interrupted
    const busyAfter = await reg.getCard(busy.id);
    expect(busyAfter?.restartPendingAt).toBeGreaterThan(0);
    expect(busyAfter?.restartReason).toBe("brain");
    expect(busyAfter?.status).toBe("working");

    // a card that was never opened has no session and no conversation — it is left out entirely
    expect((await reg.getCard(untouched.id))?.restartPendingAt ?? null).toBeNull();
  });

  it("restartStaggered: a runner that cannot be reached RESOLVES, and says how many idle cards it failed", async () => {
    // Best-effort for the brain/MCP save, but the post-deploy restart must not record its fingerprint
    // over a sweep that never reached the runner (#273): `failed` is how it can tell.
    const p = await reg.createProject({ name: "x" });
    const idle = await reg.createCard({ projectId: p.id, title: "idle" });
    const busy = await reg.createCard({ projectId: p.id, title: "busy" });
    await ws.openCard(idle.id);
    await ws.openCard(busy.id);
    await reg.applyCardStatus(busy.id, "working");
    runScript.mockRejectedValue(new Error("ssh: connect to host timed out"));

    expect(await ws.restartStaggered("deploy")).toEqual({ restarted: 0, pending: 1, failed: 1 });
    expect((await reg.getCard(busy.id))?.restartPendingAt).toBeGreaterThan(0);
  });

  it("restartStaggered: a PAUSED card is neither restarted nor flagged (no live session)", async () => {
    const p = await reg.createProject({ name: "x" });
    const parked = await reg.createCard({ projectId: p.id, title: "parked" });
    await ws.openCard(parked.id);
    await ws.pauseCard(parked.id);
    runScript.mockClear();

    expect(await ws.restartStaggered("mcp")).toEqual({ restarted: 0, pending: 0, failed: 0 });
    expect(runScript).not.toHaveBeenCalled();
    expect((await reg.getCard(parked.id))?.restartPendingAt ?? null).toBeNull();
  });

  it("restartStaggered: scoped to a project, it never touches another project's cards", async () => {
    const alpha = await reg.createProject({ name: "alpha" });
    const beta = await reg.createProject({ name: "beta" });
    const a = await reg.createCard({ projectId: alpha.id, title: "A" });
    const b = await reg.createCard({ projectId: beta.id, title: "B" });
    for (const c of [a, b]) {
      await ws.openCard(c.id);
      await reg.applyCardStatus(c.id, "waiting");
    }
    runScript.mockClear();
    const out = await ws.restartStaggered("brain", "tester", { projectId: alpha.id });
    expect(out).toEqual({ restarted: 1, pending: 0, failed: 0 });
    // only alpha's card had its session ended — beta's tmux session is nowhere in the scripts
    const scripts = runScript.mock.calls.map((c) => String(c[0])).join("\n");
    expect(scripts).toContain(a.tmuxSession);
    expect(scripts).not.toContain(b.tmuxSession);
  });

  it("restartStaggered: the reason is recorded per card so the badge can tell brain from MCP", async () => {
    const p = await reg.createProject({ name: "x" });
    const busy = await reg.createCard({ projectId: p.id, title: "busy" });
    await ws.openCard(busy.id);
    await reg.applyCardStatus(busy.id, "working");

    await ws.restartStaggered("mcp");
    expect((await reg.getCard(busy.id))?.restartReason).toBe("mcp");
    // a later brain save on the SAME pending card just relabels it — one flag serves both reasons
    await ws.restartStaggered("brain");
    expect((await reg.getCard(busy.id))?.restartReason).toBe("brain");
  });

  it("restartStaggered: one card failing does not abort the sweep (Promise.allSettled)", async () => {
    await fresh({ flakyRegistry: true });
    const p = await reg.createProject({ name: "x" });
    const doomedIdle = await reg.createCard({ projectId: p.id, title: "doomed idle" });
    const goodIdle = await reg.createCard({ projectId: p.id, title: "good idle" });
    const doomedBusy = await reg.createCard({ projectId: p.id, title: "doomed busy" });
    const goodBusy = await reg.createCard({ projectId: p.id, title: "good busy" });
    for (const c of [doomedIdle, goodIdle, doomedBusy, goodBusy]) await ws.openCard(c.id);
    await reg.applyCardStatus(doomedBusy.id, "working");
    await reg.applyCardStatus(goodBusy.id, "working");
    runScript.mockClear();

    // One card blows up on EACH half of the sweep: the idle half (restartCard reads the board) and
    // the working half (markRestartPending writes to it).
    failGetCardFor = doomedIdle.id;
    failMarkPendingFor = doomedBusy.id;
    const out = await ws.restartStaggered("brain", "tester");

    // The sweep RESOLVES rather than rejecting, and the healthy cards were served.
    expect(out).toEqual({ restarted: 2, pending: 2, failed: 0 });
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${goodIdle.tmuxSession}'`);
    expect((await reg.getCard(goodBusy.id))?.restartPendingAt).toBeGreaterThan(0);
    expect((await reg.getCard(doomedBusy.id))?.restartPendingAt ?? null).toBeNull();
  });

  it("killCardSession: uses the session FROM THE BOARD and swallows a dead host (saying so)", async () => {
    const { card } = await seed();
    await expect(ws.killCardSession(card)).resolves.toBe(true);
    expect(scriptAt(0)).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(scriptAt(0)).toContain(`docker exec -i '${CONTAINER}'`);
    expect(scriptAt(0)).not.toContain(`${card.tmuxSession}-sh`);

    runScript.mockRejectedValue(new Error("host is down"));
    await expect(ws.killCardSession(card)).resolves.toBe(false);
    // The strict one — what the card delete uses — does not swallow it.
    await expect(ws.killCardSessionOrThrow(card)).rejects.toThrow(/host is down/);
  });

  it("purgeCardWorkspace: kills both sessions, removes the git worktree, its directory AND the card's branch", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    runScript.mockClear();
    await ws.purgeCardWorkspace(card, { by: "tester" });

    // ONE exec (#284): the sessions end at the head of the purge, before anything is erased.
    expect(runScript).toHaveBeenCalledTimes(1);
    const drop = scriptAt(0);
    expect(drop).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(drop.indexOf(`tmux kill-session -t '${card.tmuxSession}-sh'`)).toBeGreaterThan(-1);
    expect(drop.indexOf("kill -KILL $PIDS")).toBeLessThan(drop.indexOf("worktree remove"));
    expect(drop).toContain(`git -C '/work/acme--erp-aux' worktree remove --force '/work/acme--erp-aux-worktrees/${card.worktreeSlug}'`);
    expect(drop).toContain("worktree prune");
    // The branch goes with the card: `worktree remove` only unregisters the worktree, and a new
    // card on the same slug used to be born on top of the deleted card's commits.
    expect(drop).toContain(`git -C '/work/acme--erp-aux' branch -D 'card/${card.worktreeSlug}'`);
    expect(drop).toContain(`rm -rf '/work/acme--erp-aux-worktrees/${card.worktreeSlug}'`);
  });

  it("purgeCardWorkspace on a repo-less card removes just the scratch directory (no branch, no worktree)", async () => {
    const scratch = await reg.createProject({ name: "loose" });
    const card = await reg.createCard({ projectId: scratch.id, title: "Idea" });
    await ws.purgeCardWorkspace(card);
    expect(lastScript()).toContain(`rm -rf '/work/scratch/${card.worktreeSlug}'`);
    expect(lastScript()).not.toContain("worktree remove");
    expect(lastScript()).not.toContain("branch -D");

    // A dead host is REPORTED now (the purge turns it into a failed step and a sweep later),
    // instead of being swallowed into a silent half-deletion.
    runScript.mockRejectedValue(new Error("host is down"));
    await expect(ws.purgeCardWorkspace(card)).rejects.toThrow(/runner|host/i);
  });
});

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

describe("image upload into the card", () => {
  it("sanitizeUploadName: lower case, [a-z0-9._-], no '..', no dotfile, with a fallback", () => {
    expect(ws.sanitizeUploadName("Screen Shot 2026-08-14.PNG")).toBe("screen-shot-2026-08-14.png");
    const traversal = ws.sanitizeUploadName("../../etc/passwd");
    expect(traversal).toBe("etc-passwd.bin");
    expect(traversal).not.toContain("..");
    expect(ws.sanitizeUploadName("a..b...png")).toBe("a.b.png");
    expect(ws.sanitizeUploadName(".hidden")).toBe("hidden.bin");
    expect(ws.sanitizeUploadName("💥 !!!")).toBe("image.bin");
    const long = ws.sanitizeUploadName("a".repeat(200) + ".png");
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith(".png")).toBe(true);
  });

  /**
   * The write and the read speak ONE rule. A name without an extension (`README`, an empty name)
   * used to be written as `<stamp>-readme`, a shape uploadContentType refuses: the server answered
   * "upload not found" for a file it had just stored. Such a name gets `.bin` — served as a
   * download, and still opened by its path inside the runner.
   */
  it("sanitizeUploadName: every name it returns is one uploadContentType reads back", () => {
    const cases: Array<[string, string]> = [
      ["README", "readme.bin"],
      ["", "image.bin"],
      ["Makefile.", "makefile.bin"],
      ["_notes.txt", "notes.txt"], // a leading `_` is not a first character the read accepts
      ["dump.tar_gz", "dump.tar_gz.bin"], // `_` is not an extension character on the read side
      ["a" + "_".repeat(100) + ".png", "png.bin"], // the cut keeps the end, then the extension check
      ["foto.JPG", "foto.jpg"],
    ];
    for (const [original, expected] of cases) {
      const name = ws.sanitizeUploadName(original);
      expect(name).toBe(expected);
      expect(ws.uploadContentType(`1731000000000-${name}`)).not.toBeNull();
    }
    expect(ws.uploadContentType("1731000000000-readme.bin")).toBe("application/octet-stream");
    expect(ws.uploadContentType("1731000000000-foto.jpg")).toBe("image/jpeg");
  });

  async function uploadHost(runnerLine: string) {
    const scratch = await mkdtemp(join(tmpdir(), "vh-upload-"));
    onTestFinished(() => rm(scratch, { recursive: true, force: true }));
    const pipeCommand = vi.fn(() => ({ file: "bash", args: ["-c", runnerLine.replaceAll("$SCRATCH", scratch)] }));
    vi.mocked(host.hostExecutor).mockReturnValue({
      kind: "local", label: "this machine", runScript, ptyCommand, pipeCommand,
    } as unknown as import("../../runtime/host.js").HostExecutor);
    return { pipeCommand, received: join(scratch, "received") };
  }

  it("an upload named without an extension is written under a name the read accepts", async () => {
    const { card } = await seed();
    await uploadHost("cat > /dev/null");
    const { path } = await ws.uploadCardFile(card.id, "README", Readable.from([Buffer.from("hello")]), 5);
    const file = path.split("/").pop()!;
    expect(file).toMatch(/^\d+-readme\.bin$/);
    expect(ws.uploadContentType(file)).toBe("application/octet-stream");
  });

  it("o arquivo cru vai pelo stdin do processo do runner, nunca em argv; o caminho volta", async () => {
    const { card } = await seed();
    const { pipeCommand, received } = await uploadHost("cat > $SCRATCH/received");
    const content = Buffer.from("PK\x03\x04 $(reboot) `id`");
    const { path } = await ws.uploadCardFile(card.id, "Notas Fiscais (1).ZIP", Readable.from([content]), content.length, "local:tester");

    expect(path).toMatch(new RegExp(`^/work/\\.uploads/${card.id}/\\d+-notas-fiscais-1-\\.zip$`));
    expect(await readFile(received)).toEqual(content);
    expect(pipeCommand).toHaveBeenCalledTimes(1);
    expect(pipeCommand).toHaveBeenCalledWith(
      ws.buildUploadCommand({ containerName: CONTAINER, destDir: `/work/.uploads/${card.id}`, destPath: path, bytes: content.length }),
    );
    expect(JSON.stringify(pipeCommand.mock.calls)).not.toContain("reboot");
    expect(runScript).not.toHaveBeenCalled();
  });

  it("recusa sem nome, sem tamanho, acima de 1 GB e card desconhecido — nada roda no host", async () => {
    const { card } = await seed();
    const { pipeCommand } = await uploadHost("cat > /dev/null");
    const body = () => Readable.from([Buffer.from("x")]);
    await expect(ws.uploadCardFile(card.id, undefined, body(), 1)).rejects.toThrow(/file name is required/);
    await expect(ws.uploadCardFile(card.id, "", body(), 1)).rejects.toThrow(/file name is required/);
    await expect(ws.uploadCardFile(card.id, "a.zip", body(), Number.NaN)).rejects.toThrow(/file size is required/);
    await expect(ws.uploadCardFile(card.id, "a.zip", body(), 0)).rejects.toThrow(/file size is required/);
    await expect(ws.uploadCardFile(card.id, "a.zip", body(), ws.UPLOAD_MAX_BYTES + 1)).rejects.toThrow(/larger than 1 GB/);
    await expect(ws.uploadCardFile("nope", "a.zip", body(), 1)).rejects.toThrow(/card not found/);
    expect(pipeCommand).not.toHaveBeenCalled();
  });

  it("1 GB exato passa da validação de tamanho: o teto é inclusivo", async () => {
    const { card } = await seed();
    const { pipeCommand } = await uploadHost("cat > /dev/null");
    await expect(ws.uploadCardFile(card.id, "a.zip", Readable.from([Buffer.from("x")]), ws.UPLOAD_MAX_BYTES)).rejects.toThrow(/ended before the whole file/);
    expect(pipeCommand).toHaveBeenCalledTimes(1);
  });

  it("o navegador que larga o envio no meio recebe a falha", async () => {
    const { card } = await seed();
    await uploadHost("cat > /dev/null");
    const body = new PassThrough();
    const upload = ws.uploadCardFile(card.id, "a.zip", body, 1_000);
    body.write(Buffer.from("metade"));
    body.destroy(new Error("aborted"));
    await expect(upload).rejects.toThrow(/aborted/);
  });

  it("um envio parado por UPLOAD_STALL_MS é abandonado", async () => {
    const { card } = await seed();
    await uploadHost("cat > /dev/null");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const body = new PassThrough();
    const upload = ws.uploadCardFile(card.id, "a.zip", body, 1_000);
    const outcome = expect(upload).rejects.toThrow(/upload stalled/);
    await vi.advanceTimersByTimeAsync(ws.UPLOAD_STALL_MS);
    await outcome;
  });

  it("um runner que morre sem ler o arquivo dá o erro do runner, não o EPIPE do pipe", async () => {
    const { card } = await seed();
    await uploadHost("echo 'no such container' >&2; exit 1");
    const big = Buffer.alloc(8 * 1024 * 1024);
    await expect(ws.uploadCardFile(card.id, "a.zip", Readable.from([big]), big.length))
      .rejects.toThrow(/the runner on this machine could not run the command: no such container/);
  });

  it("a host failure during the upload surfaces the clear runner error", async () => {
    const { card } = await seed();
    await uploadHost("cat > /dev/null; echo 'no such container' >&2; exit 1");
    await expect(ws.uploadCardFile(card.id, "x.png", Readable.from([Buffer.from("hi")]), 2))
      .rejects.toThrow(/the runner on this machine could not run the command: no such container/);
  });

  it("reads an upload back out of the runner, as the bytes plus what they are", async () => {
    const { card } = await seed();
    const bytes = Buffer.from("PNG-ish content");
    runScript.mockResolvedValue({ stdout: `${bytes.length} 0 ${bytes.length - 1}\n${bytes.toString("base64")}\n`, stderr: "" });

    const { body, contentType, size, range } = await ws.readCardUpload(card.id, "1790375878344-shot.png");
    expect(body.equals(bytes)).toBe(true);
    expect(contentType).toBe("image/png");
    expect(size).toBe(bytes.length);
    expect(range).toBeNull();
    const script = scriptAt(0);
    expect(script).toContain(`docker exec -i '${CONTAINER}' bash -s`);
    expect(script).toContain(`test -f '/work/.uploads/${card.id}/1790375878344-shot.png'`);
    expect(script).toContain(`stat -c %s '/work/.uploads/${card.id}/1790375878344-shot.png'`);
  });

  it("uma faixa pedida volta como faixa, e a que cai fora do arquivo como 'unsatisfiable'", async () => {
    const { card } = await seed();
    runScript.mockResolvedValueOnce({ stdout: `5000 4990 4999\n${Buffer.from("0123456789").toString("base64")}`, stderr: "" });
    const slice = await ws.readCardUpload(card.id, "1794341151810-voz.ogg", { suffix: 10 });
    expect(slice).toMatchObject({ size: 5000, range: { start: 4990, end: 4999 } });
    expect(slice.body.toString()).toBe("0123456789");
    expect(scriptAt(0)).toContain("n=10");

    runScript.mockResolvedValueOnce({ stdout: "5000 -\n", stderr: "" });
    expect(await ws.readCardUpload(card.id, "1794341151810-voz.ogg", { start: 6000, end: null })).toMatchObject({
      size: 5000, range: "unsatisfiable",
    });
    // Bytes that do not match the announced range do not become a lying 206 response.
    runScript.mockResolvedValueOnce({ stdout: `5000 0 99\n${Buffer.from("abc").toString("base64")}`, stderr: "" });
    await expect(ws.readCardUpload(card.id, "1794341151810-voz.ogg", { start: 0, end: 99 })).rejects.toThrow(/upload not found/);
  });

  it("documentos também voltam: PDF e texto abrem no navegador, o resto vira download", () => {
    expect(ws.uploadContentType("1793817741668-circular-do-ponto-multiverso-.pdf")).toBe("application/pdf");
    expect(ws.uploadContentType("1790375878344-notes.txt")).toBe("text/plain; charset=utf-8");
    expect(ws.uploadContentType("1790375878344-planilha.csv")).toBe("text/plain; charset=utf-8");
    // Scriptable or unknown types are served as bytes to save, never as a page on our origin.
    for (const download of ["1790375878344-x.svg", "1790375878344-x.html", "1790375878344-contrato.docx"]) {
      expect(ws.uploadContentType(download)).toBe("application/octet-stream");
      expect(ws.uploadServedInline(ws.uploadContentType(download) as string)).toBe(false);
    }
    expect(ws.uploadServedInline("application/pdf")).toBe(true);
    expect(ws.uploadServedInline("image/png")).toBe(true);
  });

  it("Range de um anexo: os três formatos de faixa única, e o que se ignora (arquivo inteiro com 200)", () => {
    expect(ws.parseUploadRange(undefined)).toBeNull();
    expect(ws.parseUploadRange("bytes=0-9")).toEqual({ start: 0, end: 9 });
    expect(ws.parseUploadRange("bytes=0-")).toEqual({ start: 0, end: null });
    // The suffix is what the browser asks for to find an ogg's duration: the last N bytes.
    expect(ws.parseUploadRange("bytes=-10")).toEqual({ suffix: 10 });
    // An inverted range is invalid and is ignored (RFC 9110 §14.1.1), it does not become 416.
    expect(ws.parseUploadRange("bytes=9-3")).toBeNull();
    expect(ws.parseUploadRange("bytes=0-1,5-9")).toBeNull();
    expect(ws.parseUploadRange("items=0-9")).toBeNull();
    expect(ws.parseUploadRange("bytes=-")).toBeNull();
    // A number bash cannot hold in 64 bits does not reach the script.
    expect(ws.parseUploadRange("bytes=99999999999999999999-")).toBeNull();
  });

  it("o script corta a faixa NO RUNNER: roda num arquivo de verdade e devolve só os bytes pedidos", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync("/tmp/vh-range-");
    const file = `${dir}/1794341151810-voz.ogg`;
    writeFileSync(file, "0123456789");
    const run = (range: UploadRangeRequest | null) => {
      const out = execFileSync("bash", ["-c", ws.buildUploadReadBody(file, range).join("\n")], { encoding: "utf8" });
      const [head, b64 = ""] = out.split("\n");
      return { head, bytes: Buffer.from(b64, "base64").toString() };
    };
    expect(run(null)).toEqual({ head: "10 0 9", bytes: "0123456789" });
    expect(run({ start: 2, end: 4 })).toEqual({ head: "10 2 4", bytes: "234" });
    expect(run({ start: 7, end: null })).toEqual({ head: "10 7 9", bytes: "789" });
    expect(run({ start: 8, end: 1000 })).toEqual({ head: "10 8 9", bytes: "89" });
    expect(run({ suffix: 3 })).toEqual({ head: "10 7 9", bytes: "789" });
    expect(run({ suffix: 500 })).toEqual({ head: "10 0 9", bytes: "0123456789" });
    expect(run({ start: 10, end: null }).head).toBe("10 -");
    expect(run({ suffix: 0 }).head).toBe("10 -");
    // A file that vanished is a non-zero exit, not an empty response.
    expect(() => execFileSync("bash", ["-c", ws.buildUploadReadBody(`${dir}/1-sumiu.ogg`, null).join("\n")], { stdio: "pipe" })).toThrow();
  });

  it("áudio anexado volta com o tipo de áudio, inline, para tocar no chat", () => {
    expect(ws.uploadContentType("1790375878344-voz.ogg")).toBe("audio/ogg");
    expect(ws.uploadContentType("1790375878344-ptt.opus")).toBe("audio/ogg");
    expect(ws.uploadContentType("1790375878344-reuniao.mp3")).toBe("audio/mpeg");
    expect(ws.uploadContentType("1790375878344-memo.m4a")).toBe("audio/mp4");
    expect(ws.uploadServedInline("audio/ogg")).toBe(true);
  });

  it("reads a PDF back with its type", async () => {
    const { card } = await seed();
    runScript.mockResolvedValue({ stdout: `8 0 7\n${Buffer.from("%PDF-1.7").toString("base64")}`, stderr: "" });
    const { contentType } = await ws.readCardUpload(card.id, "1793817742302-contrato.pdf");
    expect(contentType).toBe("application/pdf");
    expect(scriptAt(0)).toContain(`test -f '/work/.uploads/${card.id}/1793817742302-contrato.pdf'`);
  });

  it("serves ONLY names this server writes — nothing else reaches a shell", async () => {
    const { card } = await seed();
    for (const bad of [
      "../../etc/passwd", // traversal
      "1790375878344-x.png; rm -rf /", // injection
      "shot.png", // no upload stamp
      ".oauth-token", // a dotfile
      "1790375878344-noext", // no extension: not a name the upload route writes
      "1790375878344-X.PDF", // upper case: the sanitizer never writes it
    ]) {
      expect(ws.uploadContentType(bad)).toBeNull();
      await expect(ws.readCardUpload(card.id, bad)).rejects.toThrow(/upload not found/);
    }
    expect(runScript).not.toHaveBeenCalled();
  });

  it("an unknown card, a missing file or an unreadable runner all read as 'not found'", async () => {
    const { card } = await seed();
    await expect(ws.readCardUpload("nope", "1790375878344-x.png")).rejects.toThrow(/card not found/);
    runScript.mockRejectedValue(new Error("exit 1"));
    await expect(ws.readCardUpload(card.id, "1790375878344-x.png")).rejects.toThrow(/upload not found/);
    runScript.mockResolvedValue({ stdout: "", stderr: "" });
    await expect(ws.readCardUpload(card.id, "1790375878344-x.png")).rejects.toThrow(/upload not found/);
    runScript.mockResolvedValue({ stdout: "not base64 at all !!", stderr: "" });
    await expect(ws.readCardUpload(card.id, "1790375878344-x.png")).rejects.toThrow(/upload not found/);
    runScript.mockResolvedValue({ stdout: "20 0 19\nnot base64 at all !!", stderr: "" });
    await expect(ws.readCardUpload(card.id, "1790375878344-x.png")).rejects.toThrow(/upload not found/);
  });

  it("as imagens saem JUNTO com o card — uploads moram fora da worktree e ficavam órfãs", async () => {
    const { card, project } = await seed();
    await ws.purgeCardWorkspace(card);
    const script = lastScript();
    expect(script).toContain(`rm -rf '/work/.uploads/${card.id}'`);
    // e a worktree continua saindo, como sempre saiu
    expect(script).toContain(`rm -rf '${ws.cardWorkPaths(project, card).cwd}'`);
  });

  it("a faxina apaga só arquivo velho e depois a pasta que ficou vazia", async () => {
    await ws.sweepCardUploads();
    const script = lastScript();
    expect(script).toContain(`docker exec -i '${CONTAINER}' bash -s`);
    // -mindepth 2: never deletes /work/.uploads itself, only what is inside a card folder
    expect(script).toContain(`find /work/.uploads -mindepth 2 -type f -mtime +${ws.UPLOAD_RETENTION_DAYS} -delete`);
    expect(script).toContain("find /work/.uploads -mindepth 1 -maxdepth 1 -type d -empty -delete");
    expect(script).toContain("if [ -d /work/.uploads ]; then");
  });

  it("seis meses é o padrão, e um prazo que não é um número de dias é recusado", () => {
    expect(ws.UPLOAD_RETENTION_DAYS).toBe(180);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => ws.buildUploadSweepScript("c", bad)).toThrow(/invalid retention/);
    }
  });

  it("um runner fora do ar não derruba a faxina — ela espera a próxima passada", async () => {
    runScript.mockRejectedValueOnce(new Error("runner unreachable"));
    await expect(ws.sweepCardUploads()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Long-lived token seeding and MCP injection
// ---------------------------------------------------------------------------

describe("long-lived token seeded on open (from the vault) and the session guard", () => {
  it("default account with a token: the open writes /root/.claude/.oauth-token (600) inside the script", async () => {
    const vault = await import("../../secrets/vault.js");
    await vault.secretSet("ACCOUNT_TOKEN_DEFAULT", OAUTH);
    const { card } = await seed();
    const { logger } = await import("../../utils/logger.js");
    const infoSpy = vi.spyOn(logger, "info");

    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`printf '%s' '${OAUTH}' > '/root/.claude/.oauth-token'`);
    expect(script).toContain("chmod 600 '/root/.claude/.oauth-token'");
    // the seed comes BEFORE tmux (the session is born with the file already there)
    expect(script.indexOf(".oauth-token'")).toBeLessThan(script.indexOf("tmux new-session"));
    expect(script).toContain(sq(CLAUDE));
    for (const call of infoSpy.mock.calls) expect(JSON.stringify(call)).not.toContain(OAUTH);
  });

  it("the card's account: seeded into ITS profile, guard pointing there; no token = nothing written", async () => {
    const vault = await import("../../secrets/vault.js");
    await vault.secretSet("ACCOUNT_TOKEN_PERSONAL", OAUTH);
    await reg.createAccount({ name: "Personal" });
    const { card } = await seed();
    await reg.updateCard(card.id, { accountSlug: "personal" });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`printf '%s' '${OAUTH}' > '/root/.claude-profiles/personal/.oauth-token'`);
    expect(script).toContain(sq(`${guard("/root/.claude-profiles/personal")}claude; exec bash`));
    expect(script).not.toContain("/root/.claude/.oauth-token");

    // another card on the default account with NO token: no printf, but the (harmless) guard stays
    const b = await reg.createCard({ projectId: card.projectId, title: "B" }, { model: null });
    await ws.openCard(b.id);
    expect(scriptAt(1)).not.toContain("printf '%s' 'sk-ant");
    expect(scriptAt(1)).toContain(sq(CLAUDE));
  });
});

describe("managed MCPs injected on open (into the card's effective profile)", () => {
  it("an MCP with no secrets: remove-before + add-json on the default profile, before tmux", async () => {
    await reg.createMcp({ name: "tech_multi", kind: "http", url: "https://example.com/mcp" });
    const { card } = await seed();
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain("claude mcp remove -s user 'tech_multi' >/dev/null 2>&1 || true");
    expect(script).toContain("claude mcp add-json -s user 'tech_multi' \"$(cat <<'VIBEHUB_MCP_JSON'");
    expect(script).toContain('{"type":"http","url":"https://example.com/mcp"}');
    expect(script.indexOf("mcp add-json")).toBeLessThan(script.indexOf("tmux new-session"));
  });

  it("the card's account: injection with its CLAUDE_CONFIG_DIR; a MISSING secret does not block the open", async () => {
    await reg.createAccount({ name: "Personal" });
    await reg.createMcp({ name: "tm", kind: "sse", url: "https://example.com/sse" });
    const { card } = await seed();
    await reg.updateCard(card.id, { accountSlug: "personal" });
    await ws.openCard(card.id);
    expect(scriptAt(0)).toContain("CLAUDE_CONFIG_DIR='/root/.claude-profiles/personal' claude mcp add-json -s user 'tm'");

    await reg.createMcp({ name: "erp", kind: "stdio", command: "npx", envKeys: ["ERP_TOKEN"] }); // no value in the vault
    const updated = await ws.openCard(card.id);
    expect(updated.openedAt).toBeTypeOf("number"); // the card still opened
    // Only the MCP without its secret is left out: the built-in browser and the other MCP still ship
    // (one broken registration used to drop the whole set, built-ins included).
    expect(scriptAt(1)).not.toContain("add-json -s user 'erp'");
    expect(scriptAt(1)).toContain("CLAUDE_CONFIG_DIR='/root/.claude-profiles/personal' claude mcp add-json -s user 'tm'");
    expect(scriptAt(1)).toContain("CLAUDE_CONFIG_DIR='/root/.claude-profiles/personal' claude mcp add-json -s user 'navegador'");
  });
});

describe("the brain (global CLAUDE.md) seeded on open", () => {
  it("written into the card's effective profile, before tmux, behind an idempotency marker", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain("cat > '/root/.claude/CLAUDE.md'");
    // guarded by the signature marker: reopening rewrites nothing
    expect(script).toMatch(/if \[ ! -f '\/root\/\.claude\/\.brain-[0-9a-f]+' \]; then/);
    expect(script.indexOf("CLAUDE.md")).toBeLessThan(script.indexOf("tmux new-session"));
  });

  it("an account card gets the brain in ITS profile, not the default one", async () => {
    await reg.createAccount({ name: "Personal" });
    const { card } = await seed();
    await reg.updateCard(card.id, { accountSlug: "personal" });
    await ws.openCard(card.id);
    expect(scriptAt(0)).toContain("cat > '/root/.claude-profiles/personal/CLAUDE.md'");
    expect(scriptAt(0)).not.toContain("'/root/.claude/CLAUDE.md'");
  });

  it("a broken brain does not block the open (best-effort, like the MCPs)", async () => {
    const brain = await import("../brain/brain.js");
    vi.spyOn(brain, "resolveBrainText").mockRejectedValue(new Error("brain is corrupt"));
    const { card } = await seed();
    expect((await ws.openCard(card.id)).column).toBe("waiting");
    expect(scriptAt(0)).not.toContain("CLAUDE.md'"); // CLAUDE.local.md (the project brain) may still appear
  });
});

describe("the PROJECT brain (CLAUDE.local.md) seeded on open", () => {
  it("with a saved project brain: written at the WORKTREE root, before tmux, and git-excluded", async () => {
    const brain = await import("../brain/brain.js");
    const { project, card } = await seed();
    await brain.setProjectBrainText(project.id, "# Regras do projeto\nfilial explícita sempre");
    await ws.openCard(card.id);
    const script = scriptAt(0);
    const wt = `/work/acme--erp-aux-worktrees/${card.worktreeSlug}`;
    expect(script).toContain(`cat > '${wt}/CLAUDE.local.md' <<'VIBEHUB_BRAIN_TEXT_`);
    expect(script).toContain("# Regras do projeto\nfilial explícita sempre");
    expect(script.indexOf("CLAUDE.local.md")).toBeLessThan(script.indexOf("tmux new-session"));
    // never dirties the repo: excluded through the clone's info/exclude (shared by every worktree)
    expect(script).toContain(`grep -qxF 'CLAUDE.local.md' "$REPO_DIR/.git/info/exclude"`);
    expect(script).toContain(`echo 'CLAUDE.local.md' >> "$REPO_DIR/.git/info/exclude"`);
  });

  it("sem cérebro do projeto, o CLAUDE.local.md do card guarda só de onde ele nasceu e para onde vai o PR", async () => {
    const { card } = await seed();
    await reg.updateCard(card.id, { base: "prod" });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`cat > '/work/acme--erp-aux-worktrees/${card.worktreeSlug}/CLAUDE.local.md'`);
    expect(script).toContain("This card was cut from `prod`, and its pull request goes to `prod`");
  });

  it("sem cérebro do projeto, o card de análise fica sem o arquivo (removido, em sincronia)", async () => {
    const project = await reg.createProject({ name: "erp-aux", repoFullName: "acme/erp-aux", cloneUrl: "https://github.com/acme/erp-aux.git" });
    const card = await reg.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`rm -f '/work/acme--erp-aux-worktrees/${card.worktreeSlug}/CLAUDE.local.md'`);
    expect(script).not.toContain("cat > '/work/acme--erp-aux-worktrees");
  });

  it("a LOCKED card has the lock stated in its CLAUDE.local.md, above the project's own text", async () => {
    const brain = await import("../brain/brain.js");
    const reg = await import("./registry.js");
    const { project, card } = await seed();
    await brain.setProjectBrainText(project.id, "# Regras do projeto\nfilial explícita sempre");
    await reg.updateCard(card.id, { base: "dev", locked: true });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain("## Locked card (vibehub)");
    expect(script).toContain("pull request against `dev`");
    // the project's own rules are still there, below the notice
    expect(script).toContain("filial explícita sempre");
    expect(script.indexOf("## Locked card")).toBeLessThan(script.indexOf("filial explícita sempre"));
  });

  it("a LOCKED card with no project brain still gets the notice — the file is written, not removed", async () => {
    const reg = await import("./registry.js");
    const { card } = await seed();
    await reg.updateCard(card.id, { locked: true });
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain("## Locked card (vibehub)");
    expect(script).not.toContain(`rm -f '/work/acme--erp-aux-worktrees/${card.worktreeSlug}/CLAUDE.local.md'`);
  });

  it("an UNLOCKED card's file is exactly the project's text — no notice, as before the lock existed", async () => {
    const brain = await import("../brain/brain.js");
    const { project, card } = await seed();
    await brain.setProjectBrainText(project.id, "# Regras do projeto");
    await ws.openCard(card.id);
    expect(scriptAt(0)).not.toContain("Locked card");
  });

  it("a scratch project (no repo) gets it too — in the scratch directory, with no git exclude", async () => {
    const brain = await import("../brain/brain.js");
    const { project, card } = await seed(false);
    await brain.setProjectBrainText(project.id, "cérebro do scratch");
    await ws.openCard(card.id);
    const script = scriptAt(0);
    expect(script).toContain(`cat > '/work/scratch/${card.worktreeSlug}/CLAUDE.local.md'`);
    expect(script).not.toContain("info/exclude");
  });

  it("a broken project brain does not block the open (best-effort)", async () => {
    const brain = await import("../brain/brain.js");
    vi.spyOn(brain, "resolveProjectBrainText").mockRejectedValue(new Error("store is corrupt"));
    const { card } = await seed();
    expect((await ws.openCard(card.id)).column).toBe("waiting");
    expect(scriptAt(0)).not.toContain("CLAUDE.local.md' <<");
  });
});

describe("applyProjectBrainEverywhere", () => {
  it("writes into every worktree of THAT project — and into NO other project's", async () => {
    const brain = await import("../brain/brain.js");
    const alpha = await reg.createProject({ name: "alpha", repoFullName: "acme/alpha" });
    const beta = await reg.createProject({ name: "beta", repoFullName: "acme/beta" });
    const a1 = await reg.createCard({ projectId: alpha.id, title: "A1" });
    const a2 = await reg.createCard({ projectId: alpha.id, title: "A2" });
    const b1 = await reg.createCard({ projectId: beta.id, title: "B1" });
    await brain.setProjectBrainText(alpha.id, "SÓ DO ALPHA");

    const out = await ws.applyProjectBrainEverywhere(alpha.id, "tester");
    expect(out).toEqual({ cards: 2, bytes: Buffer.byteLength("SÓ DO ALPHA") });
    expect(runScript).toHaveBeenCalledTimes(1);
    const script = scriptAt(0);
    expect(script).toContain(`/work/acme--alpha-worktrees/${a1.worktreeSlug}/CLAUDE.local.md`);
    expect(script).toContain(`/work/acme--alpha-worktrees/${a2.worktreeSlug}/CLAUDE.local.md`);
    expect(script).not.toContain("acme--beta-worktrees");
    expect(script).not.toContain(b1.worktreeSlug);
    // guarded per worktree: a card whose workspace was never provisioned is skipped, not created
    expect(script).toContain(`if [ -d '/work/acme--alpha-worktrees/${a1.worktreeSlug}' ]; then`);
  });

  it("cérebro do projeto vazio: o card comum fica só com o aviso da origem, o de análise perde o arquivo", async () => {
    const alpha = await reg.createProject({ name: "alpha", repoFullName: "acme/alpha" });
    const a1 = await reg.createCard({ projectId: alpha.id, title: "A1" });
    const a2 = await reg.createAnalysisCard({ projectId: alpha.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    const out = await ws.applyProjectBrainEverywhere(alpha.id);
    expect(out.bytes).toBe(0);
    expect(scriptAt(0)).toContain(`cat > '/work/acme--alpha-worktrees/${a1.worktreeSlug}/CLAUDE.local.md'`);
    expect(scriptAt(0)).toContain(`rm -f '/work/acme--alpha-worktrees/${a2.worktreeSlug}/CLAUDE.local.md'`);
  });

  it("no cards = no host call; unknown project = error", async () => {
    const alpha = await reg.createProject({ name: "alpha", repoFullName: "acme/alpha" });
    const out = await ws.applyProjectBrainEverywhere(alpha.id);
    expect(out).toEqual({ cards: 0, bytes: 0 });
    expect(runScript).not.toHaveBeenCalled();
    await expect(ws.applyProjectBrainEverywhere("nope")).rejects.toThrow(/project not found/);
  });
});

// ---------------------------------------------------------------------------
// Pre-provisioning and the per-card lock
// ---------------------------------------------------------------------------

describe("pre-provisioning (prepareCard) and the per-clone lock", () => {
  it("prepareCard runs the SAME script as the open but does NOT apply the open rule", async () => {
    const { card } = await seed();
    const prep = await ws.prepareCard(card.id, "local:tester");

    expect(runScript).toHaveBeenCalledTimes(1);
    const [script, opts] = runScript.mock.calls[0]!;
    expect((opts as { timeoutMs: number }).timeoutMs).toBe(600_000);
    expect(script).toContain("git clone");
    expect(script).toContain("worktree add");
    expect(script).toContain("tmux new-session");
    expect(script).toContain(sq(CLAUDE)); // first session: plain claude, no -c

    expect(prep.preparedAt).toBeTypeOf("number");
    expect(prep.column).toBe("backlog");
    expect(prep.openedAt).toBeUndefined();
    expect(prep.status ?? null).toBeNull();

    // the open that follows (the click) reruns the idempotent script and THEN applies the column
    const opened = await ws.openCard(card.id);
    expect(runScript).toHaveBeenCalledTimes(2);
    expect(scriptAt(1)).toBe(String(script)); // same script (no openedAt yet)
    expect(opened.column).toBe("waiting");
    expect(opened.openedAt).toBeTypeOf("number");
    expect(opened.preparedAt).toBe(prep.preparedAt);
  });

  it("prepareCard on an unknown card THROWS and the board does not change", async () => {
    await expect(ws.prepareCard("nope")).rejects.toThrow(/card not found/);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("LOCK: an open during a running prepare WAITS (never two scripts at once on one card)", async () => {
    const { card } = await seed();
    let releasePrepare: () => void = () => {};
    runScript.mockImplementationOnce(() => new Promise((res) => { releasePrepare = () => res({ stdout: "", stderr: "" }); }));

    const prepareP = ws.prepareCard(card.id);
    await vi.waitFor(() => expect(runScript).toHaveBeenCalledTimes(1));

    let openResolved = false;
    const openP = ws.openCard(card.id).then((c) => { openResolved = true; return c; });
    await new Promise((r) => setTimeout(r, 20));
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(openResolved).toBe(false);
    expect((await reg.getCard(card.id))?.column).toBe("backlog");

    releasePrepare();
    const prep = await prepareP;
    const opened = await openP;
    expect(runScript).toHaveBeenCalledTimes(2);
    expect(prep.preparedAt).toBeTypeOf("number");
    expect(opened.column).toBe("waiting");
  });

  it("LOCK: a prepare that FAILS does not wedge the card; a card of ANOTHER clone does not wait", async () => {
    const { card } = await seed();
    // Another project = another clone directory = another queue.
    const otherProject = await reg.createProject({ name: "bank-api", repoFullName: "acme/bank-api" });
    const other = await reg.createCard({ projectId: otherProject.id, title: "Other" });
    let failPrepare: () => void = () => {};
    runScript.mockImplementationOnce(() => new Promise((_res, rej) => { failPrepare = () => rej(new Error("docker died")); }));
    const prepareP = ws.prepareCard(card.id);
    await vi.waitFor(() => expect(runScript).toHaveBeenCalledTimes(1));

    // a card that writes to a DIFFERENT clone does not wait on this one's lock
    expect((await ws.openCard(other.id)).column).toBe("waiting");
    expect(runScript).toHaveBeenCalledTimes(2);

    failPrepare();
    await expect(prepareP).rejects.toThrow(/docker died/);
    expect((await reg.getCard(card.id))?.preparedAt).toBeUndefined();

    expect((await ws.openCard(card.id)).column).toBe("waiting");
    expect(runScript).toHaveBeenCalledTimes(3);
  });

  /**
   * THE REGRESSION. Two cards of the same project used to hold two DIFFERENT locks, so creating a
   * card while another was being provisioned ran two scripts against one clone: a second `git clone`
   * into a half-populated directory, or a `fetch`/`worktree add` overlapping another. `set -e` then
   * killed the script and the card simply refused to open — until the first clone finished and a
   * retry silently worked, which is what made it look random.
   */
  it("LOCK: two cards of the SAME project NEVER run two scripts at once against the clone", async () => {
    const { card, project } = await seed();
    const sibling = await reg.createCard({ projectId: project.id, title: "Sibling" });
    let live = 0;
    let maxLive = 0;
    runScript.mockImplementation(async () => {
      live += 1;
      maxLive = Math.max(maxLive, live);
      await new Promise((r) => setTimeout(r, 10));
      live -= 1;
      return { stdout: "", stderr: "" };
    });

    await Promise.all([ws.prepareCard(card.id), ws.openCard(sibling.id)]);

    expect(runScript).toHaveBeenCalledTimes(2);
    expect(maxLive).toBe(1); // serialized, not concurrent
  });

  it("LOCK: a project with NO repository locks per card — nothing is shared, so nothing queues", async () => {
    const project = await reg.createProject({ name: "scratch" });
    const a = await reg.createCard({ projectId: project.id, title: "A" });
    const b = await reg.createCard({ projectId: project.id, title: "B" });
    let live = 0;
    let maxLive = 0;
    runScript.mockImplementation(async () => {
      live += 1;
      maxLive = Math.max(maxLive, live);
      await new Promise((r) => setTimeout(r, 10));
      live -= 1;
      return { stdout: "", stderr: "" };
    });

    await Promise.all([ws.openCard(a.id), ws.openCard(b.id)]);

    expect(maxLive).toBe(2); // no clone to corrupt: they run together
  });

  it("LOCK: two simultaneous opens on one card serialize and both see the same stamp", async () => {
    const { card } = await seed();
    const order: string[] = [];
    runScript.mockImplementation(async () => {
      order.push("start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("end");
      return { stdout: "", stderr: "" };
    });
    const [a, b] = await Promise.all([ws.openCard(card.id), ws.openCard(card.id)]);
    expect(order).toEqual(["start", "end", "start", "end"]);
    expect(a.openedAt).toBe(b.openedAt);
    expect(b.column).toBe("waiting");
  });
});

// ---------------------------------------------------------------------------
// Probing the runner: what a session is REALLY doing
// ---------------------------------------------------------------------------

/**
 * The board's dot comes from the Claude hooks, and the hooks do not fire for every way a session
 * can go quiet: parked on the "Resume from summary" menu, on a permission question nobody answered,
 * or killed. A card in `paused` that keeps a live session is exactly the bug this closes — Paused
 * means "not running".
 */
describe("session probe (busy / idle / gone) and the pending-pause reconciler", () => {
  it("buildSessionProbeScript: read-only, session names quoted, one round trip for every card", () => {
    const script = ws.buildSessionProbeScript(CONTAINER, ["card-aaaa1111", "card-bbbb2222"]);
    expect(script).toContain(`docker exec '${CONTAINER}'`);
    expect(script).toContain("has-session");
    expect(script).toContain("capture-pane");
    expect(script).toContain("'card-aaaa1111' 'card-bbbb2222'");
    // Nothing here may change the session.
    expect(script).not.toContain("kill-session");
    expect(script).not.toContain("send-keys");
  });

  it("parseProbeOutput: reads the states and ignores anything else on stdout", () => {
    const states = ws.parseProbeOutput("card-a busy\ncard-b idle\ncard-c gone\nsome noise\n");
    expect([...states]).toEqual([["card-a", "busy"], ["card-b", "idle"], ["card-c", "gone"]]);
  });

  it("probeSessions: a runner that is down answers nothing — every card is `unknown`, never `idle`", async () => {
    runScript.mockRejectedValue(new Error("host is down"));
    expect(await ws.probeSessions(["card-aaaa1111"])).toEqual(new Map());
    expect(await ws.probeCardSession({ tmuxSession: "card-aaaa1111" })).toBe("unknown");
  });

  it("pauseMustBeEffective: the runner only ever gets to CONTRADICT a working dot", () => {
    expect(ws.pauseMustBeEffective("waiting", "busy")).toBe(true); // idle by the board's own reckoning
    expect(ws.pauseMustBeEffective(null, "unknown")).toBe(true);
    expect(ws.pauseMustBeEffective("working", "busy")).toBe(false);
    expect(ws.pauseMustBeEffective("working", "unknown")).toBe(false);
    expect(ws.pauseMustBeEffective("working", "idle")).toBe(true);
    expect(ws.pauseMustBeEffective("working", "gone")).toBe(true);
  });

  it("overduePauses: `idle` and `gone` are overdue; `busy` and a missing answer are left alone", () => {
    const cards = [{ tmuxSession: "a" }, { tmuxSession: "b" }, { tmuxSession: "c" }, { tmuxSession: "d" }];
    const states = new Map<string, ws.SessionState>([
      ["a", "idle"], ["b", "busy"], ["c", "gone"],
    ]);
    expect(ws.overduePauses(cards, states).map((c) => c.tmuxSession)).toEqual(["a", "c"]);
  });

  it("reconcilePausedCards: a pending pause whose Claude went quiet is carried out (stamp + both sessions killed)", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    // The user drags it into Paused while Claude is genuinely busy: a pending pause.
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} busy\n`, stderr: "" });
    await ws.pauseCard(card.id);
    expect((await reg.getCard(card.id))?.pausedAt ?? null).toBeNull();

    // Later, Claude stops without ever firing a Stop hook (it is sitting on the resume menu).
    runScript.mockClear();
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} idle\n`, stderr: "" });
    expect(await ws.reconcilePausedCards()).toBe(1);

    const done = await reg.getCard(card.id);
    expect(done?.pausedAt).toBeTypeOf("number");
    expect(done?.status).toBeNull();
    expect(done?.column).toBe("paused");
    expect(lastScript()).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(lastScript()).toContain(`tmux kill-session -t '${card.tmuxSession}-sh'`);

    // Idempotent: the card has no live session any more, so the next tick has nothing to do.
    runScript.mockClear();
    expect(await ws.reconcilePausedCards()).toBe(0);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("reconcilePausedCards: a pausa pendente espera o turno do chat nativo acabar, mesmo com o painel do tmux ocioso", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const driver: { activity: DriverActivity } = { activity: "turn" };
    const agent = await import("./agentState.js");
    onTestFinished(agent.onCardDriverProbe((cardId) => (cardId === card.id ? driver.activity : "none")));
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} idle\n`, stderr: "" });
    await ws.pauseCard(card.id);

    expect(await ws.reconcilePausedCards()).toBe(0);
    expect((await reg.getCard(card.id))?.pausedAt ?? null).toBeNull();

    driver.activity = "idle";
    expect(await ws.reconcilePausedCards()).toBe(1);
    expect((await reg.getCard(card.id))?.pausedAt).toBeTypeOf("number");
  });

  it("reconcilePausedCards: um turno do chat nativo que começa enquanto o runner é sondado segura a pausa pendente", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    const driver: { activity: DriverActivity } = { activity: "turn" };
    const agent = await import("./agentState.js");
    onTestFinished(agent.onCardDriverProbe((cardId) => (cardId === card.id ? driver.activity : "none")));
    await ws.pauseCard(card.id);
    driver.activity = "idle";
    runScript.mockImplementation(async (script: string) => {
      driver.activity = "turn";
      return probeAnswer(script) ?? { stdout: "", stderr: "" };
    });

    expect(await ws.reconcilePausedCards()).toBe(0);
    expect((await reg.getCard(card.id))?.pausedAt ?? null).toBeNull();
  });

  it("reconcilePausedCards: a card that is really working is NOT cut off, and cards outside Paused are never touched", async () => {
    const { project, card } = await seed();
    await ws.openCard(card.id);
    await reg.applyCardStatus(card.id, "working");
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} busy\n`, stderr: "" });
    await ws.pauseCard(card.id); // pending

    // A second card, working, in the `working` column: none of the reconciler's business.
    const other = await reg.createCard({ projectId: project.id, title: "still going" });
    runScript.mockResolvedValue({ stdout: "", stderr: "" });
    await ws.openCard(other.id);
    await reg.applyCardStatus(other.id, "working");

    runScript.mockClear();
    runScript.mockResolvedValue({ stdout: `${card.tmuxSession} busy\n`, stderr: "" });
    expect(await ws.reconcilePausedCards()).toBe(0);
    // Only the pending pause was probed — and only with a read-only command.
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(card.tmuxSession);
    expect(scriptAt(0)).not.toContain(other.tmuxSession);
    expect((await reg.getCard(other.id))?.pausedAt ?? null).toBeNull();
    expect((await reg.getCard(other.id))?.column).toBe("working");
  });

  it("startPauseReconciler: ticks on the interval and stops when told to", async () => {
    vi.useFakeTimers();
    try {
      const { card } = await seed();
      await ws.openCard(card.id);
      await reg.applyCardStatus(card.id, "working");
      runScript.mockResolvedValue({ stdout: `${card.tmuxSession} busy\n`, stderr: "" });
      await ws.pauseCard(card.id);

      runScript.mockClear();
      runScript.mockResolvedValue({ stdout: `${card.tmuxSession} gone\n`, stderr: "" });
      const stop = ws.startPauseReconciler(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      // The tick's mutation reaches the disk (a stat first: the other process of a deploy may have
      // written) before it lands — waited for, like the kill below, not assumed done by the tick.
      await vi.waitFor(async () => expect((await reg.getCard(card.id))?.pausedAt).toBeTypeOf("number"));
      // Let the tick's own kill land BEFORE measuring the silence after stop() — the pause is
      // stamped (fs) before the session is killed (host), so the read above can win that race.
      await vi.waitFor(() =>
        expect(runScript.mock.calls.some((c) => String(c[0]).includes("kill-session"))).toBe(true),
      );

      stop();
      runScript.mockClear();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runScript).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumeCard: a paused card comes back with its session and its conversation", async () => {
    const { card } = await seed();
    await ws.openCard(card.id);
    await ws.pauseCard(card.id);
    expect((await reg.getCard(card.id))?.pausedAt).toBeTypeOf("number");

    runScript.mockClear();
    const resumed = await ws.resumeCard(card.id, "drag out of Paused");
    expect(resumed.pausedAt).toBeNull();
    expect(resumed.openedAt).toBeTypeOf("number");
    // Same conversation: the session is recreated with `claude -c`.
    expect(lastScript()).toContain(sq(CLAUDE_C));
  });
});

// ---------------------------------------------------------------------------
// GitHub token per card (push/PR as the project's connection, not the runner's org login)
// ---------------------------------------------------------------------------

describe("card push as the project's GitHub connection (GH_TOKEN)", () => {
  const GH = "ghp_ABCdef1234567890ABCdef1234567890";
  const openOpts = {
    containerName: CONTAINER,
    tmuxSession: "card-abc",
    cardId: "id-1",
    statusUrl: STATUS_URL,
    cwd: "/work/x",
  };

  it("sessionCommand never exports GH_TOKEN: a credential frozen at boot outlives the next author switch", () => {
    expect(ws.sessionCommand({})).toBe(CLAUDE);
    expect(ws.sessionCommand({ resume: true })).not.toContain("GH_TOKEN");
  });

  it("open WITH a connection token writes it 600 over stdin — the file is what git and gh read, never the env", () => {
    const script = ws.buildOpenScript({ ...openOpts, ghToken: GH });
    expect(script).toContain(`printf '%s' '${GH}' > "$T"`);
    expect(script).toContain(`mv -f "$T" '/root/.vibehub/gh/id-1.token'`);
    // the value appears ONLY on the write line
    expect(script.split(GH).length - 1).toBe(1);
    expect(script).not.toContain("GH_TOKEN");
  });

  it("open WITHOUT a token removes the file (kept in sync)", () => {
    const script = ws.buildOpenScript(openOpts);
    expect(script).toContain("rm -f '/root/.vibehub/gh/id-1.token'");
    expect(script).not.toContain(GH);
  });

  it("the session the open creates includes the card's git config — every git of the card, any repository", () => {
    const tmux = ws.buildOpenScript(openOpts).split("\n").find((l) => l.includes("tmux new-session"))!;
    for (const v of gitEnvFor("id-1")) expect(tmux).toContain(`-e ${sq(v)}`);
  });

  it("a sessão do card nasce com o /tmp DELE: TMPDIR/TMP/TEMP/CLAUDE_CODE_TMPDIR em /tmp/vibehub/<cardId>", () => {
    const tmux = ws.buildOpenScript(openOpts).split("\n").find((line) => line.includes("tmux new-session"))!;
    for (const assignment of tmpEnvFor("id-1")) expect(tmux).toContain(`-e ${sq(assignment)}`);
  });

  it("openCard resolves the token even WITHOUT an explicit connection (first-account fallback) — gh in the card never acts as the ambient login", async () => {
    const gh = await import("../github/client.js");
    // Every resolution of this open answers the same account: the open script's and the identity
    // re-applied right after the clone (which resolves again, as late as possible).
    vi.mocked(gh.tokenFor).mockResolvedValue(GH);
    try {
      const { card } = await seed();
      await ws.openCard(card.id);
      // resolved through the SAME rule the clone uses: the project named no connection (undefined),
      // and tokenFor falls back to the first connected account
      expect(gh.tokenFor).toHaveBeenCalledWith(undefined);
      for (const script of [scriptAt(0), lastScript()]) {
        expect(script).toContain(`printf '%s' '${GH}' > "$T"`);
        expect(script).toContain(`mv -f "$T" '/root/.vibehub/gh/${card.id}.token'`);
      }
    } finally {
      vi.mocked(gh.tokenFor).mockReset();
    }
  });

  it("openCard passes the project's EXPLICIT connection id through to tokenFor", async () => {
    const gh = await import("../github/client.js");
    vi.mocked(gh.tokenFor).mockResolvedValueOnce(GH);
    const conn = await reg.addGithubConnection({ login: "octocat" });
    const { project, card } = await seed();
    await reg.updateProject(project.id, { githubConnectionId: conn.id });
    await ws.openCard(card.id);
    expect(gh.tokenFor).toHaveBeenCalledWith(conn.id);
  });

  it("card em que um membro sem conta GitHub própria deu a ordem abre sem token: nem o do projeto nem o da primeira conta vão para o runner", async () => {
    const gh = await import("../github/client.js");
    vi.mocked(gh.tokenFor).mockResolvedValue(GH);
    onTestFinished(() => void vi.mocked(gh.tokenFor).mockReset());
    const member = await (await import("../../auth/users.js")).createUser("alex", "supersecret1", "member");
    const projectAccount = await reg.addGithubConnection({ login: "project-gh" });
    const { project, card } = await seed();
    await reg.updateProject(project.id, { githubConnectionId: projectAccount.id });
    await reg.stampCardActor(card.id, member.id);

    await ws.openCard(card.id);

    expect(gh.tokenFor).not.toHaveBeenCalled();
    expect(lastScript()).toContain(`rm -f '/root/.vibehub/gh/${card.id}.token'`);
    expect(lastScript()).not.toContain(GH);
  });

  it("openCard with NO GitHub account at all (tokenFor throws): opens anyway and removes the token file", async () => {
    const gh = await import("../github/client.js");
    vi.mocked(gh.tokenFor).mockRejectedValueOnce(new Error("GitHub is not connected"));
    const { card } = await seed();
    await ws.openCard(card.id);
    expect(lastScript()).toContain(`rm -f '/root/.vibehub/gh/${card.id}.token'`);
  });
});

describe("buildKillSessionScript (the whole pane process tree dies, not just the session)", () => {
  it("collects every descendant of each pane, TERMs the tree, kills the sessions, then KILLs survivors", () => {
    const script = ws.buildKillSessionScript(CONTAINER, ["card-a1b2", "card-a1b2-sh"]);
    // The script runs INSIDE the runner (bash over stdin), not as N separate docker execs.
    expect(script).toContain(`docker exec -i '${CONTAINER}' bash -s`);
    // Pane pids per session — quoted, so a hostile session name cannot escape.
    expect(script).toContain("tmux list-panes -s -t 'card-a1b2' -F '#{pane_pid}'");
    expect(script).toContain("tmux list-panes -s -t 'card-a1b2-sh' -F '#{pane_pid}'");
    // The descendant walk (one ps snapshot, awk climbs the ppid chain up to the pane).
    expect(script).toContain("ps -eo pid=,ppid=");
    // TERM the captured tree BEFORE kill-session; escalate to KILL after the grace second —
    // production showed claude surviving tmux's HUP and living for days as a ppid-1 orphan.
    const iTerm = script.indexOf("kill -TERM $PIDS");
    const iSession = script.indexOf("tmux kill-session -t 'card-a1b2'");
    const iKill = script.indexOf("kill -KILL $PIDS");
    expect(iTerm).toBeGreaterThan(-1);
    expect(iSession).toBeGreaterThan(iTerm);
    expect(iKill).toBeGreaterThan(iSession);
    expect(script).toContain("sleep 1");
    // Best-effort: a session already gone must not fail the script.
    expect(script).toContain("tmux kill-session -t 'card-a1b2' 2>/dev/null || true");
    expect(script.trimEnd().endsWith("VIBEHUB_KILL")).toBe(true);
  });

  it("quotes a hostile session name instead of interpolating it", () => {
    const script = ws.buildKillSessionScript(CONTAINER, ["s'; rm -rf /; '"]);
    expect(script).toContain(`'s'\\''; rm -rf /; '\\'''`);
    expect(script).not.toContain("-t s';");
  });
});

/**
 * THE PURGE SCRIPT — what "Excluir card" really erases inside the runner.
 *
 * The bug these tests pin: a deleted card left its whole life on disk. The worktree went, and the
 * CONVERSATION (Claude Code's transcripts under `<profile>/projects/<cwd>`), the prompt history in
 * `.claude.json`, the card's GitHub token, its Chromium profile with the cookies of whatever it had
 * logged into, and its branch all stayed — a card that had "disappeared" was fully readable, and a
 * new card born on the same slug resumed its conversation.
 */
describe("buildCardPurgeScript (everything the card left on the runner's disk)", () => {
  const CARD_ID = "e3f1ab5a-9020-4748-b47a-20b30b1ed848";
  const CWD = "/work/acme--erp-aux-worktrees/deletar-card";

  const script = () =>
    ws.buildCardPurgeScript({
      containerName: CONTAINER,
      cardId: CARD_ID,
      cwd: CWD,
      repoDir: "/work/acme--erp-aux",
      branch: `card/deletar-card`,
      browserDataDir: "/work/.browser/card-e3f1ab5a",
      sessions: ["card-e3f1ab5a", "card-e3f1ab5a-sh"],
    });

  it("erases the worktree, the branch, the uploads, the gh token and the browser profile", () => {
    const s = script();
    expect(s).toContain(`docker exec -i '${CONTAINER}' bash -s <<'VIBEHUB_PURGE'`);
    expect(s).toContain(`git -C '/work/acme--erp-aux' worktree remove --force '${CWD}'`);
    expect(s).toContain("worktree prune");
    expect(s).toContain(`git -C '/work/acme--erp-aux' branch -D 'card/deletar-card'`);
    expect(s).toContain(`rm -rf '${CWD}'`);
    expect(s).toContain(`rm -rf '/work/.uploads/${CARD_ID}'`);
    // A LIVE CREDENTIAL: the per-card GitHub token file used to outlive the card it belonged to.
    expect(s).toContain(`rm -f '/root/.vibehub/gh/${CARD_ID}.token'`);
    // The card's git include (name and e-mail of whoever worked it) and any temp a failed write left.
    expect(s).toContain(`rm -f '/root/.vibehub/git/${CARD_ID}.gitconfig' '/root/.vibehub/git/${CARD_ID}.gitconfig'.*`);
    // Cookies and logged-in sessions of the card's browser.
    expect(s).toContain(`rm -rf '/work/.browser/card-e3f1ab5a'`);
  });

  it("apaga o /tmp do card e as saídas de tarefa do Claude Code gravadas antes do TMPDIR por card", () => {
    const purgeScript = script();
    expect(purgeScript).toContain(`rm -rf '/tmp/vibehub/${CARD_ID}' 2>/dev/null || true`);
    expect(purgeScript).toContain(`rm -rf /tmp/claude-[0-9]*/'-work-acme--erp-aux-worktrees-deletar-card' 2>/dev/null || true`);
  });

  it("mata pelo ambiente todo processo do card, inclusive o que saiu da árvore do tmux (setsid, nohup)", () => {
    const purgeScript = script();
    expect(purgeScript).toContain(`grep -lsxzF -e 'VIBEHUB_CARD_ID=${CARD_ID}' /proc/[0-9]*/environ`);
    expect(purgeScript.indexOf("VIBEHUB_CARD_ID=")).toBeLessThan(purgeScript.indexOf(`rm -rf '${CWD}'`));
  });

  it("mede o que vai liberar antes de apagar e informa numa linha própria", () => {
    const purgeScript = script();
    expect(purgeScript.indexOf("VIBEHUB_PURGE_FREED_KB")).toBeLessThan(purgeScript.indexOf(`rm -rf '${CWD}'`));
    expect(ws.parsePurgeFreedBytes("x\nVIBEHUB_PURGE_FREED_KB 2048\n")).toBe(2048 * 1024);
    expect(ws.parsePurgeFreedBytes("sem marcador")).toBeUndefined();
    expect(purgeScript).toContain("FREED_KB=$(timeout 60 du ");
    expect(purgeScript).toContain(`[ -n "$FREED_KB" ] && echo "VIBEHUB_PURGE_FREED_KB $FREED_KB" || true`);
  });

  it("erases the CONVERSATION: the transcripts of every account profile, their todos and the prompt history", () => {
    const s = script();
    // Sanitized cwd = Claude Code's own `projects/<dir>` rule (claudeProjectsDirName).
    expect(s).toContain('D="$P/projects/-work-acme--erp-aux-worktrees-deletar-card"');
    // EVERY profile, not just the default: a card can change Claude account during its life and
    // each account that ran it wrote a transcript of its own.
    expect(s).toContain("for P in /root/.claude /root/.claude-profiles/*; do");
    expect(s).toContain('rm -rf "$D" 2>/dev/null || true');
    // The per-session todo lists Claude Code keeps outside the projects directory.
    expect(s).toContain('rm -rf "$P/todos/$S"*');
    // `projects[<cwd>]` in .claude.json holds the PROMPT HISTORY typed in that directory.
    expect(s).toContain('if [ -f "$P/.claude.json" ]; then');
    expect(s).toContain(`"$P/.claude.json" '${CWD}'`);
    // The DEFAULT account runs with no CLAUDE_CONFIG_DIR, so Claude keeps its state in $HOME —
    // `/root/.claude.json`, OUTSIDE `/root/.claude`. Missing it left every default-account card's
    // prompt history behind (22 dead cwds in production on 2026-10-20).
    expect(s).toContain(`"/root/.claude.json" '${CWD}'`);
    expect(s).toContain("delete c.projects[w];");
  });

  it("attempts every line: no `set -e` inside the container, and nothing aborts the rest", () => {
    const body = script().split("VIBEHUB_PURGE")[1] ?? "";
    expect(body).not.toContain("set -e");
    // Every deletion is tolerant — one missing directory must not leave the next artifact behind.
    for (const line of body.split("\n").filter((l) => l.startsWith("rm -") || l.startsWith("git -C"))) {
      expect(line).toMatch(/\|\| true$/);
    }
    expect(script().split("\n").at(-2)).toBe("true");
  });

  /**
   * LOCAL ONLY — the fear here is not the worktree, it is GitHub: a card opened on a branch that already existed
   * must not, in any way, take that remote branch along when it is deleted.
   *
   * The guarantee is structural, not one of intent: `git branch -D` is local by definition (deleting a remote one
   * requires `git push origin --delete`), and the purge script does not carry ONE command that reaches the
   * network. This test is the padlock: if some day a `push`, a `fetch`, an `origin` or a `gh` gets into
   * the deletion path, it breaks here.
   */
  it("não alcança a rede: nada de push, fetch, origin ou gh — o remoto é intocável", () => {
    const s = script();
    for (const proibido of ["push", "fetch", "origin", "gh ", "remote ", "curl", "--delete"]) {
      expect(s).not.toContain(proibido);
    }
    // What it does with git is only this, and all three things are local.
    const gitLines = s.split("\n").filter((l) => l.startsWith("git -C"));
    expect(gitLines).toHaveLength(3);
    expect(gitLines[0]).toContain("worktree remove --force");
    expect(gitLines[1]).toContain("worktree prune");
    expect(gitLines[2]).toContain("branch -D 'card/deletar-card'");
  });

  it("a repo-less card purges the scratch directory and never mentions git", () => {
    const s = ws.buildCardPurgeScript({
      containerName: CONTAINER,
      cardId: CARD_ID,
      cwd: "/work/scratch/ideia",
      browserDataDir: "/work/.browser/card-e3f1ab5a",
      sessions: ["card-e3f1ab5a"],
    });
    expect(s).toContain(`rm -rf '/work/scratch/ideia'`);
    expect(s).not.toContain("git -C");
    expect(s).toContain('D="$P/projects/-work-scratch-ideia"');
  });

  it("refuses a card id or a path that is not id/path-shaped — nothing raw reaches a shell", () => {
    const base = { containerName: CONTAINER, cwd: CWD, browserDataDir: "/work/.browser/card-x", sessions: ["card-x"] };
    expect(() => ws.buildCardPurgeScript({ ...base, cardId: "../../etc" })).toThrow(/invalid card id/);
    expect(() => ws.buildCardPurgeScript({ ...base, cardId: "a; rm -rf /" })).toThrow(/invalid card id/);
    expect(() => ws.buildCardPurgeScript({ ...base, cardId: CARD_ID, cwd: "/work/../etc" })).toThrow(/\.\./);
    expect(() =>
      ws.buildCardPurgeScript({ ...base, cardId: CARD_ID, repoDir: "/work/r", branch: "x; rm -rf /" }),
    ).toThrow(/branch/i);
  });
});

/**
 * WHOSE BRANCH IS IT — the purge drops the branch the card CREATED (`card/<slug>`) and never one
 * the card was merely pointed at (an imported session, a card opened on `feat/pdv`). That branch is
 * not the card's work; it is work the card visited.
 */
describe("ownBranch (what a delete may drop)", () => {
  it("is the derived branch when the card has no branch of its own", () => {
    expect(ws.ownBranch({ worktreeSlug: "deletar-card" })).toBe("card/deletar-card");
    expect(ws.ownBranch({ worktreeSlug: "deletar-card", branch: "card/deletar-card" })).toBe("card/deletar-card");
  });

  it("is undefined for a branch that already existed — nothing is dropped", () => {
    for (const branch of ["feat/pdv", "dev", "prod", "main", "master", "card/outro"]) {
      expect(ws.ownBranch({ worktreeSlug: "pdv", branch })).toBeUndefined();
    }
  });

  /**
   * THE HARD GUARD. `ownBranch` is the caller's rule; this is the one in the script builder, so a
   * future caller cannot hand a delete the branch someone works on. `dev` and `prod` are not
   * "unlikely" here — they are the two branches a card gets pointed at on purpose.
   */
  it("the purge script REFUSES to delete any branch outside card/ — dev and prod can never go", () => {
    const base = {
      containerName: CONTAINER,
      cardId: "e3f1ab5a-9020-4748-b47a-20b30b1ed848",
      cwd: "/work/acme--erp-aux-worktrees/x",
      repoDir: "/work/acme--erp-aux",
      browserDataDir: "/work/.browser/card-e3f1ab5a",
      sessions: ["card-e3f1ab5a"],
    };
    for (const branch of ["dev", "prod", "main", "master", "feat/pdv", "release/1.0"]) {
      expect(() => ws.buildCardPurgeScript({ ...base, branch })).toThrow(/refusing to delete a branch/);
    }
    // And the card's own branch still goes, exactly as before.
    expect(ws.buildCardPurgeScript({ ...base, branch: "card/x" })).toContain("branch -D 'card/x'");
  });

  it("a card sitting on dev/prod loses its worktree and NOTHING else of git", async () => {
    const { project } = await seed();
    for (const branch of ["dev", "prod"]) {
      const card = await reg.createCard({ projectId: project.id, title: `no ${branch}` });
      await reg.updateCard(card.id, { branch });
      const pinned = await reg.getCard(card.id);
      runScript.mockClear();
      await ws.purgeCardWorkspace(pinned!);
      const script = lastScript();
      expect(script).toContain("worktree remove --force");
      expect(script).not.toContain("branch -D");
      expect(script).not.toContain(branch === "dev" ? "'dev'" : "'prod'");
    }
  });

  it("purgeCardWorkspace on a card pointed at an existing branch deletes the worktree, NOT the branch", async () => {
    const { project } = await seed();
    const card = await reg.createCard({ projectId: project.id, title: "PDV" });
    await reg.updateCard(card.id, { branch: "feat/pdv" });
    const pinned = await reg.getCard(card.id);
    runScript.mockClear();
    await ws.purgeCardWorkspace(pinned!);
    const script = lastScript();
    expect(script).toContain("worktree remove --force");
    expect(script).not.toContain("branch -D");
  });
})

// ---------------------------------------------------------------------------
// Identity applied to the worktree — the actor can change MID-CARD
// ---------------------------------------------------------------------------

describe("aplicar identidade na worktree", () => {
  const base = {
    containerName: CONTAINER,
    cardId: "card-1",
    cwd: "/work/widgets/um-card-ab12",
    identity: { connectionId: "c-mussa", name: "wellesley-mussolini", email: "xerif.off@gmail.com" },
  };

  it("grava o autor por WORKTREE, nunca global nem local", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript(base);
    expect(s).toContain("git -C '/work/widgets/um-card-ab12' config --worktree user.name 'wellesley-mussolini'");
    expect(s).toContain("git -C '/work/widgets/um-card-ab12' config --worktree user.email 'xerif.off@gmail.com'");
    expect(s).not.toContain("--global");
    // `--local` may only appear to TURN ON the extension; never to write an identity.
    expect(s).not.toContain("--local user.");
    expect(s).toContain("config --local extensions.worktreeConfig true");
  });

  it("GIT DE VERDADE: a identidade de um card não vaza para outro card do MESMO projeto", async () => {
    // Each card is a worktree of the SAME clone, and worktrees share .git/config. A `--local`
    // here would hand one person's identity to every other card of that project. This
    // test runs real git because the bug is about git's SEMANTICS, not the command's text — the
    // string assertion above passed with the wrong code.
    const { buildIdentityScript } = await import("./workspace.js");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { mkdtemp: mkTemp } = await import("node:fs/promises");
    // Git with a CLEAN environment: running inside a card, the process inherits the card's own git include
    // (GIT_CONFIG_COUNT/KEY_0/VALUE_0, command scope) — it would win over everything this test writes.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG")));
    const exec = promisify(execFile);
    const run = (file: string, args: string[]) => exec(file, args, { env });
    const root = await mkTemp(join(tmpdir(), "vibehub-wt-"));
    const repo = join(root, "repo");

    await run("git", ["init", "-q", repo]);
    const inRepo = (args: string[]) => run("git", ["-C", repo, ...args]);
    await inRepo(["config", "user.email", "instalacao@x.com"]);
    await inRepo(["config", "user.name", "César Canal"]);
    await inRepo(["commit", "-q", "--allow-empty", "-m", "base"]);
    const cardA = join(root, "card-a");
    const cardB = join(root, "card-b");
    await inRepo(["worktree", "add", "-q", cardA, "-b", "a"]);
    await inRepo(["worktree", "add", "-q", cardB, "-b", "b"]);

    /** The identity script, minus the docker wrapper: the lines that actually touch git. */
    const apply = async (cwd: string, name: string, email: string) => {
      const script = buildIdentityScript({
        containerName: "x", cardId: "card-1", cwd: "/work/placeholder", identity: { name, email }, token: TOKEN,
      });
      for (const line of script.split("\n")) {
        const m = /^git -C '\/work\/placeholder' config (.*?)(?: \|\| true)?$/.exec(line);
        if (!m) continue;
        const args = m[1]!.match(/'[^']*'|\S+/g)!.map((a) => a.replace(/^'|'$/g, ""));
        // `|| true` in the real script: `--unset-all` of a key that does not exist exits 5.
        await run("git", ["-C", cwd, "config", ...args]).catch(() => undefined);
      }
    };

    await apply(cardA, "wellesley-mussolini", "xerif.off@gmail.com");
    await apply(cardB, "César Canal", "cesarvcanal@gmail.com");
    // Runs again (every card open and every actor switch runs it): it must not accumulate helpers.
    await apply(cardA, "wellesley-mussolini", "xerif.off@gmail.com");
    // `--worktree`: without a scope, this would also count the system's and the machine's global helpers.
    const helpers = (await run("git", ["-C", cardA, "config", "--worktree", "--get-all", "credential.https://github.com.helper"])).stdout
      .split("\n").filter((l) => l.trim() !== "");
    expect(helpers).toHaveLength(1);

    const emailOf = async (cwd: string) =>
      (await run("git", ["-C", cwd, "config", "user.email"])).stdout.trim();
    expect(await emailOf(cardA)).toBe("xerif.off@gmail.com");
    expect(await emailOf(cardB)).toBe("cesarvcanal@gmail.com");

    // And each card's commit goes out with the card's author, not the installation's.
    await run("git", ["-C", cardA, "commit", "-q", "--allow-empty", "-m", "do mussa"]);
    const author = (await run("git", ["-C", cardA, "log", "-1", "--format=%an <%ae>"])).stdout.trim();
    expect(author).toBe("wellesley-mussolini <xerif.off@gmail.com>");

    await rm(root, { recursive: true, force: true });
    // Real git: init + two worktrees + three applications = ~20 processes. The default budget
    // of 5s is tight on a busy machine, and what matters here is the assertion, not the clock.
  }, 60_000);

  it("sem token, a worktree NÃO zera os helpers — o login que a instalação tem continua valendo", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript(base);
    // Resetting and installing a helper that finds no file left the push with NO credential at all.
    expect(s).toContain("config --worktree --unset-all credential.https://github.com.helper || true");
    expect(s).not.toContain("--add credential.https://github.com.helper");
  });

  it("ZERA a lista de helpers ANTES de instalar o que lê o arquivo do card", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript({ ...base, token: TOKEN });
    const key = "credential.https://github.com.helper";
    const unsetAll = s.indexOf(`--unset-all ${key}`);
    const reset = s.indexOf(`--add ${key} ''`);
    const install = s.indexOf(`--add ${key} '!f()`);
    // Without the reset first, the global `gh auth git-credential` answers first, with the runner's login
    // (the org's account) — and the push goes out as someone else, with no error at all.
    expect(unsetAll).toBeGreaterThan(-1);
    expect(reset).toBeGreaterThan(unsetAll);
    expect(install).toBeGreaterThan(reset);
  });

  it("o token do card só é oferecido ao github.com — e o helper genérico de versões anteriores é removido", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript({ ...base, token: TOKEN });
    // The generic helper answered ANY host: a remote that asked for a credential took the PAT.
    expect(s).not.toMatch(/--add credential\.helper /);
    // Worktrees configured before this have the generic one written: it goes, otherwise it keeps answering.
    expect(s).toContain("config --worktree --unset-all credential.helper || true");
  });

  it("reescreve também o include do card — vale em TODO repositório que o card tocar, não só na worktree", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const withToken = buildIdentityScript({ ...base, token: TOKEN });
    expect(withToken).toContain(`git config --file "$T" user.name 'wellesley-mussolini'`);
    expect(withToken).toContain(`git config --file "$T" user.email 'xerif.off@gmail.com'`);
    expect(withToken).toContain(`git config --file "$T" --add credential.https://github.com.helper ''`);
    expect(withToken).toContain(`mv -f "$T" '/root/.vibehub/git/card-1.gitconfig'`);
    // Without a token, the include only carries the author: the credential stays as the installation already had it.
    const without = buildIdentityScript(base);
    expect(without).toContain(`mv -f "$T" '/root/.vibehub/git/card-1.gitconfig'`);
    expect(without).not.toContain(`git config --file "$T" --add credential`);
  });

  it("instala o wrapper do gh — runners antigos ganham na primeira troca de ator, sem reprovisionar", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript(base);
    expect(s).toContain("/usr/local/bin/gh");
    expect(s).toContain("VIBEHUB_GH_WRAPPER");
  });

  it("runner que já existe ganha a fila de rodadas de teste ao abrir um card, sem reprovisionar", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    expect(buildIdentityScript(base)).toContain("VIBEHUB_NODE_WRAPPER");
  });

  it("o helper LÊ o arquivo a cada chamada; o token não entra no script do helper", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    const s = buildIdentityScript({ ...base, token: TOKEN });
    expect(s).toContain("cat /root/.vibehub/gh/card-1.token");
    // The token appears ONCE only: in the file write (the docker exec's stdin), never in the helper.
    expect(s.split(TOKEN).length - 1).toBe(1);
  });

  it("com token escreve o arquivo do card; sem token REMOVE (nada obsoleto sobra)", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    expect(buildIdentityScript({ ...base, token: TOKEN })).toContain(`mv -f "$T" '/root/.vibehub/gh/card-1.token'`);
    expect(buildIdentityScript(base)).toContain("rm -f '/root/.vibehub/gh/card-1.token'");
  });

  it("nome ou e-mail com caractere de shell nunca chega cru ao script", async () => {
    const { buildIdentityScript } = await import("./workspace.js");
    expect(() => buildIdentityScript({ ...base, identity: { ...base.identity, name: "x'; rm -rf /" } })).toThrow();
    expect(() => buildIdentityScript({ ...base, identity: { ...base.identity, name: "x$(id)" } })).toThrow();
    expect(() => buildIdentityScript({ ...base, identity: { ...base.identity, email: "a b@x.com" } })).toThrow();
  });
});

describe("a identidade do card é aplicada uma de cada vez — sempre com o autor EM VIGOR", () => {
  /** Two people, each with their own commit author. */
  async function people() {
    const userGit = await import("../../auth/userGit.js");
    await userGit.setUserGit("u-cesar", { gitName: "César Canal", gitEmail: "cesarvcanal@gmail.com" });
    await userGit.setUserGit("u-mussa", { gitName: "wellesley-mussolini", gitEmail: "xerif.off@gmail.com" });
  }

  it("duas trocas seguidas não se cruzam no runner, e a última aplica quem mandou por último", async () => {
    await people();
    const { card } = await seed();
    await reg.applyOpenTerminal(card.id);
    // The runner holds the FIRST application: without a queue, the second would run next to it and whoever
    // finished last would decide the authorship — the order of the messages would count for nothing.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    runScript.mockImplementationOnce(async () => { await held; return { stdout: "", stderr: "" }; });

    await reg.stampCardActor(card.id, "u-cesar");
    const first = ws.reapplyCardIdentity(card.id);
    await reg.stampCardActor(card.id, "u-mussa");
    const second = ws.reapplyCardIdentity(card.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(runScript).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([first, second]);
    expect(runScript).toHaveBeenCalledTimes(2);
    expect(lastScript()).toContain("user.email 'xerif.off@gmail.com'");
  });

  it("uma aplicação que falha não trava a fila do card", async () => {
    await people();
    const { card } = await seed();
    await reg.applyOpenTerminal(card.id);
    await reg.stampCardActor(card.id, "u-cesar");
    runScript.mockRejectedValueOnce(new Error("runner unreachable"));
    await ws.reapplyCardIdentity(card.id);
    await reg.stampCardActor(card.id, "u-mussa");
    await ws.reapplyCardIdentity(card.id);
    expect(lastScript()).toContain("user.email 'xerif.off@gmail.com'");
  });

  it("a abertura aplica a identidade resolvida DEPOIS do clone — uma troca no meio do clone não se perde", async () => {
    await people();
    const { card } = await seed();
    await reg.stampCardActor(card.id, "u-cesar");
    // Mussa sends a message while the clone runs (the open script is in the runner).
    runScript.mockImplementationOnce(async () => {
      await reg.stampCardActor(card.id, "u-mussa");
      return { stdout: "", stderr: "" };
    });
    await ws.openCard(card.id);
    const identity = runScript.mock.calls.map((c) => String(c[0])).filter((sc) => sc.includes("VIBEHUB_IDENTITY"));
    expect(identity.at(-1)).toContain("user.email 'xerif.off@gmail.com'");
  });
});

describe("restoreMissingWorkspace — a IA apagou a própria worktree", () => {
  // Production, 2026-10-19: they asked "mergeia e apaga a branch" and the card's AI ran
  // `git worktree remove` on the folder it itself lived in. From then on every message of the card
  // died on the CLI spawn (cwd missing), with the SDK's false libc error.
  it("pasta presente: só a sondagem, nada reprovisionado", async () => {
    const { card } = await seed();
    runScript.mockResolvedValueOnce({ stdout: "present\n", stderr: "" });
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(false);
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(scriptAt(0)).toContain(`[ -d '/work/acme--erp-aux-worktrees/${card.worktreeSlug}' ]`);
    expect(scriptAt(0)).not.toContain("worktree add");
  });

  it("pasta sumiu: roda o script de abertura (recria a worktree) sem mexer na coluna do card", async () => {
    const { card } = await seed();
    runScript.mockResolvedValueOnce({ stdout: "missing\n", stderr: "" });
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(true);
    expect(runScript.mock.calls.length).toBeGreaterThanOrEqual(2); // probe, open (+ identity, if any)
    expect(scriptAt(1)).toContain("worktree add");
    const after = await reg.getCard(card.id);
    expect(after?.column).toBe(card.column);
    expect(after?.openedAt).toBe(card.openedAt);
  });

  async function seedAnalysisCardWithPr() {
    const project = await reg.createProject({ name: "erp-aux", repoFullName: "acme/erp-aux", cloneUrl: "https://github.com/acme/erp-aux.git" });
    const card = await reg.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "fix/mapas", title: "Análise PR #7" });
    await reg.recordCardPr(card.id, { number: 7, url: "https://github.com/acme/erp-aux/pull/7", base: "prod", branch: "fix/mapas" });
    return card;
  }

  async function readCardMessages(cardId: string): Promise<(string | undefined)[]> {
    const events = await import("../events/cardEvents.js");
    return (await events.eventsAfter(0)).events
      .filter((event) => event.cardId === cardId && event.kind === "message")
      .map((event) => event.text);
  }

  it("card de análise com o PR mergeado e a branch dele apagada: recria da branch que recebeu o PR e avisa no card", async () => {
    const card = await seedAnalysisCardWithPr();
    runScript.mockResolvedValueOnce({ stdout: "missing\n", stderr: "" });
    runScript.mockResolvedValueOnce({ stdout: `Preparing worktree\n${ws.BASE_REPLACED_MARKER} prod\n`, stderr: "" });
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(true);
    expect(scriptAt(1)).toContain("-b 'card/analise-pr-7-");
    expect(scriptAt(1)).toContain("'origin/prod'");
    expect(await readCardMessages(card.id)).toEqual([
      "A branch fix/mapas foi apagada no GitHub; a pasta do card foi recriada a partir de prod.",
    ]);
  });

  it("card de análise cuja branch do PR ainda existe: recria dela e não avisa troca nenhuma", async () => {
    const card = await seedAnalysisCardWithPr();
    runScript.mockResolvedValueOnce({ stdout: "missing\n", stderr: "" });
    runScript.mockResolvedValueOnce({ stdout: "Preparing worktree\n", stderr: "" });
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(true);
    expect(await readCardMessages(card.id)).toEqual([]);
  });

  it("origem do card apagada no GitHub: a pasta volta da branch principal e o log de auditoria diz qual origem sumiu", async () => {
    const { card } = await seed();
    const { logger } = await import("../../utils/logger.js");
    const warnSpy = vi.spyOn(logger, "warn");
    runScript
      .mockResolvedValueOnce({ stdout: "missing\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: `VIBEHUB_BASE_MISSING ${card.base}\n`, stderr: "" });
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(true);
    const baseMissing = warnSpy.mock.calls
      .map(([fields]) => fields as unknown as { action?: string; card?: string; base?: string })
      .filter((fields) => fields.action === "card.workspace.base_missing");
    expect(baseMissing).toEqual([expect.objectContaining({ card: card.worktreeSlug, base: card.base })]);
  });

  it("runner fora do ar na sondagem: não lança — o chat segue e o driver explica o que houver", async () => {
    const { card } = await seed();
    runScript.mockRejectedValueOnce(new Error("host command timed out"));
    expect(await ws.restoreMissingWorkspace(card.id)).toBe(false);
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("card que não existe: false, nada roda", async () => {
    expect(await ws.restoreMissingWorkspace("nope")).toBe(false);
    expect(runScript).not.toHaveBeenCalled();
  });
});

describe("MCPs do dono desligados no card", () => {
  it("cada regra vira um argumento citado de --disallowedTools, antes do --resume", () => {
    const line = ws.sessionCommand({ resumeSessionId: "0b7c6a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21", mcpDenyRules: ["mcp__erp-multiverso__*", "mcp__tech-multi__*"] });
    expect(line).toContain(`claude --disallowedTools 'mcp__erp-multiverso__*' 'mcp__tech-multi__*' --resume 0b7c6a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21`);
  });

  it("sem regras, a linha do claude fica como sempre", () => {
    expect(ws.sessionCommand({ mcpDenyRules: [] })).toBe(CLAUDE);
  });

  it.each([["mcp__a b__*"], ["Bash"], ["mcp__erp; rm -rf /__*"]])("regra fora do formato (%s) nunca chega ao shell", (rule) => {
    expect(() => ws.sessionCommand({ mcpDenyRules: [rule] })).toThrow(/invalid MCP deny rule/);
  });
});
