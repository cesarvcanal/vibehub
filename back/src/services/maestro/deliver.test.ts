import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";
import { ISOLATED_GIT_CONFIG, createGitSandbox } from "../../testkit/isolatedGit.js";
import type { WorkflowRun } from "../github/workflowRun.types.js";

const runScript = vi.fn(async () => ({ stdout: "", stderr: "" }));

const tokenFor = vi.fn(async () => TOKEN);

const githubClient = {
  readHasPullRequestWorkflow: vi.fn(async () => false),
  listWorkflowRuns: vi.fn(async (): Promise<WorkflowRun[]> => []),
  rerunFailedJobs: vi.fn(async () => undefined),
};

/** A GitHub-token-shaped value (writeGhTokenLines validates it): safe charset, no spaces. */
const TOKEN = "ghp_" + "A".repeat(36);

let dir = "";

async function load() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.runner.container = "vibehub-runner";
  vi.doMock("../../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../../runtime/host.js")>("../../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ kind: "local", label: "test", runScript, ptyCommand: vi.fn() }) };
  });
  vi.doMock("../github/client.js", () => ({ tokenFor, gitAuthHeaderFor: vi.fn(), githubClient }));
  return {
    deliver: await import("./deliver.js"),
    registry: await import("../board/registry.js"),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-deliver-"));
  runScript.mockClear();
  runScript.mockResolvedValue({ stdout: "", stderr: "" });
  tokenFor.mockClear();
  tokenFor.mockResolvedValue(TOKEN);
  githubClient.readHasPullRequestWorkflow.mockReset().mockResolvedValue(false);
  githubClient.listWorkflowRuns.mockReset().mockResolvedValue([]);
  githubClient.rerunFailedJobs.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const PR = "https://github.com/acme/repo/pull/7";
const HEAD_SHA = "d".repeat(40);

const VERIFY_GREEN = "ok\n__VIBEHUB_VERIFY__ commented\n__VIBEHUB_VERIFY__ pass 42\n";
const VERIFY_RED = "FAIL back/x.test.ts\n__VIBEHUB_VERIFY__ fail 1 30\n";
const VERIFY_MISSING = "__VIBEHUB_VERIFY__ missing\n";

function wire(
  over: { push?: string; merge?: string; verify?: string; worktreeHead?: string; worktreeMissing?: boolean } = {},
) {
  const push = over.push ?? `pushed\n__VIBEHUB_DELIVER__ pr ${PR}`;
  const merge = over.merge ?? "Merged\n__VIBEHUB_DELIVER__ merged\n";
  runScript.mockImplementation(async (script: string) => {
    if (script.includes("VIBEHUB_WS_PROBE")) return { stdout: over.worktreeMissing ? "missing\n" : "present\n", stderr: "" };
    if (script.includes("gh pr merge")) return { stdout: merge, stderr: "" };
    if (script.includes("__VIBEHUB_VERIFY__")) return { stdout: over.verify ?? VERIFY_GREEN, stderr: "" };
    if (script.includes("git push ")) return { stdout: push, stderr: "" };
    if (script.includes("rev-parse HEAD")) return { stdout: `${over.worktreeHead ?? HEAD_SHA}\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  });
}

function wireMergeOnly(head: string, over: { verify?: string; merge?: string; resolve?: string } = {}) {
  runScript.mockImplementation(async (script: string) => {
    if (script.includes("gh pr merge")) return { stdout: over.merge ?? "Merged\n__VIBEHUB_DELIVER__ merged\n", stderr: "" };
    if (script.includes("__VIBEHUB_VERIFY__")) return { stdout: over.verify ?? VERIFY_GREEN, stderr: "" };
    if (script.includes("gh pr list")) return { stdout: over.resolve ?? `__VIBEHUB_DELIVER__ head ${PR} ${head}\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  });
}

/** Every script that was run, and the ones that were a merge. */
const scripts = () => runScript.mock.calls.map((c) => (c as unknown as string[])[0]);
const mergeRan = () => scripts().some((s) => s.includes("gh pr merge"));

async function makeCard(repoFullName?: string) {
  const { deliver, registry } = await load();
  const p = await registry.createProject({ name: "billing", repoFullName });
  const c = await registry.createCard({ projectId: p.id, title: "the fix" });
  return { deliver, registry, project: p, card: c };
}

type CardSeed = Awaited<ReturnType<typeof makeCard>>;

async function writeFakeGhLoggingTo(prefix: string, caseLines: string[]): Promise<{ root: string; PATH: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "gh"), [
    "#!/bin/bash",
    `echo "gh $*" >> '${root}/log'`,
    'case "$*" in',
    ...caseLines,
    "esac",
  ].join("\n"), { mode: 0o755 });
  return { root, PATH: `${join(root, "bin")}:${await pathWithFakeDocker()}` };
}

describe("buildPushAndPrScript", () => {
  it("carries the token over stdin, NEVER in a docker exec argv line", async () => {
    const { deliver } = await load();
    const script = deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/fix-1", "dev");
    const dockerLine = script.split("\n").find((line) => line.startsWith("docker exec")) ?? "";
    expect(dockerLine).toContain("docker exec -i");
    expect(dockerLine).not.toContain(TOKEN);
    // the token only ever appears in an `export` (a bash builtin — no argv), inside the heredoc body
    const tokenLines = script.split("\n").filter((line) => line.includes(TOKEN));
    expect(tokenLines.length).toBe(1);
    expect(tokenLines[0]).toContain("export GH_TOKEN=");
    // and the CARD's token file is not touched: rewriting it here raced the card's own author
    // switch and could leave the next author's commits pushing with this delivery's token
    expect(script).not.toContain("/root/.vibehub/gh/");
    // git push is force-with-lease (and if-includes: another card may have pushed onto it), and the PR targets the given branch
    expect(script).toContain("git push --force-with-lease --force-if-includes origin 'card/fix-1'");
    // never --fill: its body is the list of commits, the undocumented PR the team rule forbids
    expect(script).not.toContain("--fill");
  });
});

describe("forgetDeletedRemoteBranch — a branch the merge deleted on GitHub does not break the next push", () => {
  /**
   * Real git, the exact line the push script runs. The card pushed its branch, the merge deleted it
   * on the remote (afterPrMerged), the card committed again: the local `origin/<branch>` still points
   * at the old head, and `--force-with-lease` (which leases against it) refused with "stale info".
   */
  // Cleaned after EACH test, passed or failed: a failed assertion must not leave repositories in /tmp.
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function cardAfterMerge(remoteMoved: "deleted" | "moved", opts: { alsoOnRemote?: string } = {}) {
    const root = await mkdtemp(join(tmpdir(), "vibehub-lease-"));
    roots.push(root);
    // Only a clean git: none of the runner's GIT_* (the card's GIT_CONFIG_* is set there, a GIT_DIR
    // would point every command at another repository), and no global or system config.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const gitEnv = { ...env, ...ISOLATED_GIT_CONFIG };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (m: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`;
    sh(root, "git init -q --bare remote.git && git clone -q remote.git card 2>/dev/null");
    const card = join(root, "card");
    sh(card, `${commit("base")} && git push -q origin HEAD:main && git checkout -q -b card/x && ${commit("one")} && git push -q origin card/x`);
    // another branch whose name ENDS in the card's (`feature/card/x`): it stays when card/x goes
    if (opts.alsoOnRemote) sh(card, `git push -q origin HEAD:refs/heads/${opts.alsoOnRemote}`);
    if (remoteMoved === "deleted") sh(root, "git --git-dir=remote.git update-ref -d refs/heads/card/x");
    // someone else pushed to the branch: the lease must still protect it
    else sh(root, `git clone -q -b card/x remote.git other 2>/dev/null && cd other && ${commit("theirs")} && git push -q origin card/x`);
    sh(card, commit("two"));
    const push = (guard: string) =>
      sh(card, `${guard}\nif git push -q --force-with-lease origin 'card/x' 2>err.txt; then echo pushed; else cat err.txt; fi`);
    return { push, remoteHead: () => sh(root, "git --git-dir=remote.git rev-parse --verify -q refs/heads/card/x || true").trim(), cardHead: () => sh(card, "git rev-parse HEAD").trim() };
  }

  it("without it the push is refused as stale (the bug), with it the branch goes up again", async () => {
    const { deliver } = await load();
    const bare = await cardAfterMerge("deleted");
    expect(bare.push(":")).toMatch(/stale info/);

    const fixed = await cardAfterMerge("deleted");
    expect(fixed.push(deliver.forgetDeletedRemoteBranch("card/x"))).toContain("pushed");
    expect(fixed.remoteHead()).toBe(fixed.cardHead());
  });

  it("asks for the EXACT branch: another one whose name ends in it (feature/card/x) does not keep the stale ref", async () => {
    const { deliver } = await load();
    const repo = await cardAfterMerge("deleted", { alsoOnRemote: "feature/card/x" });
    expect(repo.push(deliver.forgetDeletedRemoteBranch("card/x"))).toContain("pushed");
    expect(repo.remoteHead()).toBe(repo.cardHead());
  });

  it("the runner's GIT_* variables do not reach the temporary repositories", async () => {
    // A runner with GIT_DIR (or GIT_CONFIG_*) set would point every git here at another repository.
    vi.stubEnv("GIT_DIR", join(tmpdir(), "vibehub-lease-not-a-repo"));
    try {
      const { deliver } = await load();
      const repo = await cardAfterMerge("deleted");
      expect(repo.push(deliver.forgetDeletedRemoteBranch("card/x"))).toContain("pushed");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a branch that still exists on the remote keeps its lease: someone else's push is not overwritten", async () => {
    const { deliver } = await load();
    const repo = await cardAfterMerge("moved");
    const theirs = repo.remoteHead();
    expect(repo.push(deliver.forgetDeletedRemoteBranch("card/x"))).toMatch(/stale info/);
    expect(repo.remoteHead()).toBe(theirs);
  });

  it("runs before the push, on the quoted branch", async () => {
    const { deliver } = await load();
    const lines = deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/fix-1", "dev").split("\n");
    const guard = lines.findIndex((line) => line.includes("git ls-remote --exit-code origin 'refs/heads/card/fix-1'"));
    const push = lines.findIndex((line) => line.includes("git push --force-with-lease --force-if-includes origin 'card/fix-1'"));
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(push);
    expect(lines[guard]).toContain("git update-ref -d 'refs/remotes/origin/card/fix-1'");
  });
});

describe("buildPushAndPrScript de um card de análise (push na branch da PR)", () => {
  it("empurra o HEAD da branch local para a branch da PR, sem force: commit alheio na PR nunca é sobrescrito", async () => {
    const { deliver } = await load();
    const script = deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "feat-7", "main", {}, { pushHeadOnto: true });
    expect(script).toContain("git push origin 'HEAD:refs/heads/feat-7'");
    expect(script).not.toContain("--force-with-lease");
    // the PR is found by the PR's branch, the remote one
    expect(script).toContain("gh pr list --head 'feat-7' --base 'main'");
  });
});

describe("push do card do autor depois da análise (git de verdade, um repositório com duas worktrees)", () => {
  /**
   * All cards of a project share ONE clone, so they share `refs/remotes/origin/*`. The analysis card
   * pushes its fixes onto the PR's branch and that moves `origin/<branch>` for the author's worktree too:
   * a bare `--force-with-lease` would lease against the moved ref and overwrite the fixes.
   */
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("o push do autor é recusado em vez de apagar as correções que a análise subiu", async () => {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-analysis-push-"));
    roots.push(root);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const gitEnv = { ...env, ...ISOLATED_GIT_CONFIG };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (m: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`;
    const pushLine = (opts: { pushHeadOnto?: boolean }) =>
      deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/x", "main", {}, opts)
        .split("\n").find((line) => line.startsWith("if ! git push"))!.replace(/echo "[^"]*error push"/, "echo refused");
    sh(root, "git init -q --bare remote.git && git clone -q remote.git repo 2>/dev/null");
    const repo = join(root, "repo");
    sh(repo, `${commit("base")} && git push -q origin HEAD:main && git checkout -q -b card/x && ${commit("pr")} && git push -q origin card/x`);
    // the analysis card: its own local branch from the PR's head, in a second worktree of the same clone
    sh(repo, "git worktree add -q ../analysis -b analysis/a origin/card/x");
    const analysis = join(root, "analysis");
    sh(analysis, `${commit("fix")} && ${pushLine({ pushHeadOnto: true })}`);
    const fixed = sh(root, "git --git-dir=remote.git rev-parse refs/heads/card/x").trim();
    expect(fixed).toBe(sh(analysis, "git rev-parse HEAD").trim());
    // the author's card, never having fetched the fix, delivers again
    sh(repo, commit("late"));
    expect(sh(repo, `${pushLine({})} 2>/dev/null; true`)).toContain("refused");
    expect(sh(root, "git --git-dir=remote.git rev-parse refs/heads/card/x").trim()).toBe(fixed);
  });
});

describe("push do card de análise numa PR que já foi mergeada (git de verdade)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("branch da PR apagada no GitHub: recusa o push em vez de recriar a branch órfã", async () => {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-analysis-gone-"));
    roots.push(root);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const gitEnv = { ...env, ...ISOLATED_GIT_CONFIG };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (m: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`;
    sh(root, "git init -q --bare remote.git && git clone -q remote.git repo 2>/dev/null");
    const repo = join(root, "repo");
    sh(repo, `${commit("base")} && git push -q origin HEAD:main && git checkout -q -b feat-7 origin/main && ${commit("pr")} && git push -q origin feat-7`);
    sh(repo, `git checkout -q -b card/a origin/feat-7 && ${commit("fix")}`);
    // the PR was merged meanwhile and GitHub deleted its branch
    sh(root, "git --git-dir=remote.git update-ref -d refs/heads/feat-7");
    const body = deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "feat-7", "main", {}, { pushHeadOnto: true })
      .split("\n");
    const steps = body.filter((line) => line.includes("ls-remote") || line.startsWith("if ! git push")).join("\n");
    expect(sh(repo, `${steps}\necho continued`)).toContain("__VIBEHUB_DELIVER__ error push");
    expect(sh(root, "git --git-dir=remote.git rev-parse --verify -q refs/heads/feat-7 || echo gone").trim()).toBe("gone");
  });
});

describe("buildMergeScript", () => {
  it("merges with a merge commit, never a squash, token over stdin", async () => {
    const { deliver } = await load();
    const s = deliver.buildMergeScript("vibehub-runner", TOKEN, "/work/scratch/x", PR, HEAD_SHA);
    expect(s).toContain(`gh pr merge '${PR}' --merge --match-head-commit '${HEAD_SHA}'`);
    expect(s).not.toContain("--squash");
    const dockerLine = s.split("\n").find((l) => l.startsWith("docker exec")) ?? "";
    expect(dockerLine).not.toContain(TOKEN);
  });

  it("always pinned: a merge without the full sha the gate passed on is refused before any shell", async () => {
    const { deliver } = await load();
    const build = (sha: string) => deliver.buildMergeScript("vibehub-runner", TOKEN, "/work/scratch/x", PR, sha);
    expect(() => build("")).toThrow(/sha/);
    expect(() => build("abc1234")).toThrow(/sha/);
    expect(() => build(`${HEAD_SHA}'; rm -rf /; '`)).toThrow(/sha/);
  });

  /** Runs the merge body (what `docker exec … bash -s` receives) with a fake gh whose PR head is `prHead`. */
  async function runMerge(
    prHead: string, pin: string,
    { prTitle = "fix(deliver): título qualquer", viewError = "", mergeable = "MERGEABLE", mergeErrors = [] as readonly string[] } = {},
  ) {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-merge-"));
    try {
      await mkdir(join(root, "bin"));
      await writeFile(join(root, "bin", "gh"), [
        "#!/bin/bash",
        'echo "gh $*" >> "$ROOT/log"',
        'case "$1 $2" in',
        `  "pr view") [ "$*" = "pr view ${PR} --json headRefOid,number,mergeable,title --jq .headRefOid, .number, .mergeable, .title" ] || exit 1`,
        `    [ -z "$FAKE_VIEW_ERROR" ] || { echo "$FAKE_VIEW_ERROR" >&2; exit 1; }`,
        `    printf '%s\\n' "$FAKE_HEAD" 7 "$FAKE_MERGEABLE" "$FAKE_TITLE" ;;`,
        `  "pr merge") while [ $# -gt 0 ]; do [ "$1" = --subject ] && printf 'subject=[%s]\\n' "$2" >> "$ROOT/log"; shift; done`,
        `    ATTEMPT=$(grep -c "^gh pr merge" "$ROOT/log")`,
        `    MERGE_ERROR=$(sed -n "\${ATTEMPT}p" "$ROOT/merge-errors")`,
        `    [ -z "$MERGE_ERROR" ] || { echo "$MERGE_ERROR" >&2; exit 1; }`,
        `    echo "Merged" ;;`,
        "esac",
      ].join("\n"), { mode: 0o755 });
      await writeFile(join(root, "bin", "sleep"), ["#!/bin/bash", 'echo "sleep $*" >> "$ROOT/log"'].join("\n"), { mode: 0o755 });
      await writeFile(join(root, "merge-errors"), mergeErrors.map((error) => `${error}\n`).join(""));
      const lines = deliver.buildMergeScript("vibehub-runner", TOKEN, root, PR, pin).split("\n");
      const inner = lines.slice(lines.findIndex((l) => l.startsWith("docker exec")) + 1, -1).join("\n");
      const env = { PATH: `${join(root, "bin")}:${process.env.PATH}`, ROOT: root, FAKE_HEAD: prHead, FAKE_TITLE: prTitle, FAKE_VIEW_ERROR: viewError, FAKE_MERGEABLE: mergeable };
      const stdout = execFileSync("bash", ["-s"], { input: inner, env, encoding: "utf8" });
      const log = execFileSync("bash", ["-c", `cat '${join(root, "log")}'`], { encoding: "utf8" });
      return { stdout, log, parsed: deliver.parseMerge(stdout) };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("executado de verdade: o PR ainda no commit do gate é mergeado, preso a ele", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA.toUpperCase());
    expect(r.parsed).toMatchObject({ merged: true });
    expect(r.log).toContain(`gh pr merge ${PR} --merge --match-head-commit ${HEAD_SHA}`);
  });

  it.each([
    ["feat(review): análise de PR multiagente", "🔀 merge: análise de PR multiagente (#7)"],
    ["fix(pdv/pix): QR do balcão dura o prazo do .env", "🔀 merge: QR do balcão dura o prazo do .env (#7)"],
    ["feat(api)!: rota nova", "🔀 merge: rota nova (#7)"],
    ["Merge prod na branch", "🔀 merge: Merge prod na branch (#7)"],
  ])("executado de verdade: o merge commit sai '🔀 merge: <título sem tipo(área)> (#N)' — %s", async (prTitle, subject) => {
    const { parsed, log } = await runMerge(HEAD_SHA, HEAD_SHA, { prTitle });
    expect(parsed).toMatchObject({ merged: true });
    expect(log).toContain(`subject=[${subject}]`);
  });

  it("executado de verdade: o título do PR vira o subject como texto, nunca como comando", async () => {
    const prTitle = 'fix(x): $(echo PWNED$((6*7)) >> "$ROOT/log") `echo TICK$((1+1)) >> "$ROOT/log"` "aspas"';
    const { log } = await runMerge(HEAD_SHA, HEAD_SHA, { prTitle });
    expect(log).toContain(`subject=[🔀 merge: ${prTitle.slice("fix(x): ".length)} (#7)]`);
    expect(log).not.toMatch(/PWNED42|TICK2/);
  });

  it("executado de verdade: o PR que andou depois do gate NÃO é mergeado e diz para onde foi (head_moved)", async () => {
    const moved = "e".repeat(40);
    const r = await runMerge(moved, HEAD_SHA);
    expect(r.parsed).toMatchObject({ merged: false, movedTo: moved });
    expect(r.log).not.toContain("pr merge");
  });

  it("executado de verdade: o PR em conflito com a base NÃO é mergeado e sai como conflict", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA, { mergeable: "CONFLICTING" });
    expect(r.parsed).toMatchObject({ merged: false, conflict: true });
    expect(r.log).not.toContain("pr merge");
  });

  it("executado de verdade: mergeable ainda não calculado pelo GitHub (UNKNOWN) não segura o merge", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA, { mergeable: "UNKNOWN" });
    expect(r.parsed).toMatchObject({ merged: true });
    expect(r.parsed).not.toHaveProperty("conflict");
  });

  const BASE_MODIFIED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
  const countLogLines = (log: string, prefix: string) => log.split("\n").filter((line) => line.startsWith(prefix)).length;

  it("executado de verdade: a base que andou no meio do merge não derruba a entrega, o merge sai na tentativa seguinte", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA, { mergeErrors: [BASE_MODIFIED] });
    expect(r.parsed).toMatchObject({ merged: true });
    expect(countLogLines(r.log, "gh pr merge")).toBe(2);
    expect(countLogLines(r.log, "sleep ")).toBe(1);
  });

  it("executado de verdade: a base que segue andando esgota as tentativas e devolve o erro do GitHub", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA, { mergeErrors: [BASE_MODIFIED, BASE_MODIFIED, BASE_MODIFIED, BASE_MODIFIED] });
    expect(r.parsed).toMatchObject({ merged: false, output: expect.stringContaining("Base branch was modified") });
    expect(countLogLines(r.log, "gh pr merge")).toBe(3);
    expect(countLogLines(r.log, "sleep ")).toBe(2);
  });

  it.each(["MERGEABLE", "UNKNOWN"])("executado de verdade: o conflito que a leitura ainda dava como %s e o GitHub recusa no merge sai como conflict", async (mergeable) => {
    const { parsed, log } = await runMerge(HEAD_SHA, HEAD_SHA, {
      mergeable, mergeErrors: ["GraphQL: Pull Request has merge conflicts (mergePullRequest)"],
    });
    expect(parsed).toMatchObject({ merged: false, conflict: true });
    expect(countLogLines(log, "gh pr merge")).toBe(1);
  });

  it("executado de verdade: outra recusa do merge não é repetida", async () => {
    const r = await runMerge(HEAD_SHA, HEAD_SHA, { mergeErrors: ["GraphQL: Pull Request is not mergeable (mergePullRequest)"] });
    expect(r.parsed).toMatchObject({ merged: false, output: expect.stringContaining("not mergeable") });
    expect(countLogLines(r.log, "gh pr merge")).toBe(1);
    expect(countLogLines(r.log, "sleep ")).toBe(0);
  });

  it("executado de verdade: falha ao ler o head do PR não mergeia às cegas", async () => {
    const r = await runMerge("", HEAD_SHA);
    expect(r.parsed).toMatchObject({ merged: false });
    expect(r.log).not.toContain("pr merge");
  });

  it("executado de verdade: gh pr view com erro não mergeia e devolve o erro do gh", async () => {
    const { parsed, log } = await runMerge(HEAD_SHA, HEAD_SHA, { viewError: "HTTP 502: Bad Gateway" });
    expect(parsed).toMatchObject({ merged: false, output: expect.stringContaining("HTTP 502") });
    expect(parsed).not.toHaveProperty("movedTo");
    expect(log).not.toContain("pr merge");
  });
});

describe("parsePushAndPr / parseMerge", () => {
  it("a failed edit still names the open PR", async () => {
    const { deliver } = await load();
    expect(deliver.parsePushAndPr(`no permission\n__VIBEHUB_DELIVER__ error edit ${PR}`)).toEqual({
      ok: false, stage: "edit", output: "no permission", prUrl: PR,
    });
  });
  it("reads the PR url or the failed stage", async () => {
    const { deliver } = await load();
    expect(deliver.parsePushAndPr(`x\n__VIBEHUB_DELIVER__ pr ${PR}`)).toEqual({ ok: true, prUrl: PR });
    expect(deliver.parsePushAndPr("boom\n__VIBEHUB_DELIVER__ error push")).toMatchObject({ ok: false, stage: "push" });
  });
  it("reads the merge verdict", async () => {
    const { deliver } = await load();
    expect(deliver.parseMerge("__VIBEHUB_DELIVER__ merged\n").merged).toBe(true);
    expect(deliver.parseMerge("nope\n__VIBEHUB_DELIVER__ error merge\n")).toEqual({ merged: false, output: "nope" });
    expect(deliver.parseMerge(`__VIBEHUB_DELIVER__ error head_moved ${"e".repeat(40)}\n`))
      .toEqual({ merged: false, output: "", movedTo: "e".repeat(40) });
  });
});


describe("repositório com CI no GitHub: o merge espera o GitHub Actions, não o verify:changed", () => {
  const ciRun = (conclusion: string | null, status = "completed"): WorkflowRun => ({
    id: 11, name: "CI", status, conclusion, runAttempt: 2, url: "https://github.com/acme/repo/actions/runs/11",
  });
  const verifyRan = () => scripts().some((s) => s.includes("__VIBEHUB_VERIFY__"));

  it("CI verde no commit que subiu: mergeia preso a ele, sem rodar nada no runner para verificar", async () => {
    const { deliver, card } = await makeCard();
    wire();
    githubClient.readHasPullRequestWorkflow.mockResolvedValue(true);
    githubClient.listWorkflowRuns.mockResolvedValue([ciRun("success")]);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    expect(githubClient.readHasPullRequestWorkflow).toHaveBeenCalledWith(TOKEN, "acme/repo", "dev");
    expect(githubClient.listWorkflowRuns).toHaveBeenCalledWith(TOKEN, "acme/repo", HEAD_SHA);
    expect(verifyRan()).toBe(false);
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--match-head-commit '${HEAD_SHA}'`);
  });

  it("CI vermelho mesmo re-rodado: não mergeia e diz qual workflow caiu", async () => {
    const { deliver, card } = await makeCard();
    wire();
    githubClient.readHasPullRequestWorkflow.mockResolvedValue(true);
    githubClient.listWorkflowRuns.mockResolvedValue([ciRun("failure")]);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, queueWhileVerifying: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(out.output).toContain("https://github.com/acme/repo/actions/runs/11");
    expect(mergeRan()).toBe(false);
  });

  it("CI ainda rodando com a ordem do próprio card: a ordem volta guardada no commit", async () => {
    const { deliver, card } = await makeCard();
    wire();
    githubClient.readHasPullRequestWorkflow.mockResolvedValue(true);
    githubClient.listWorkflowRuns.mockResolvedValue([ciRun(null, "in_progress")]);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, queueWhileVerifying: true });
    expect(out).toMatchObject({ merged: false, reason: "merge_queued", queuedSha: HEAD_SHA });
    expect(verifyRan()).toBe(false);
  });

  it("falha do GitHub ao ler se o repositório tem CI não mergeia nem cai no verify:changed", async () => {
    const { deliver, card } = await makeCard();
    wire();
    githubClient.readHasPullRequestWorkflow.mockRejectedValue(new Error("GitHub returned 502 while listing the repository's workflows"));
    await expect(deliver.deliver(card.id, { branch: "dev", authorized: true })).rejects.toThrow(/502/);
    expect(verifyRan()).toBe(false);
    expect(mergeRan()).toBe(false);
  });
});

describe("deliver só mergeia com a verificação verde (verify:changed no commit que entra)", () => {
  const verifyRan = () => scripts().some((s) => s.includes("__VIBEHUB_VERIFY__"));
  const verifyScript = () => scripts().find((s) => s.includes("__VIBEHUB_VERIFY__")) ?? "";

  it("verde: mergeia preso ao commit verificado, o HEAD da worktree que subiu", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    expect(verifyScript()).toContain(`= '${HEAD_SHA}' ]`);
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--merge --match-head-commit '${HEAD_SHA}'`);
  });

  it("a verificação recebe a base do PR", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await deliver.deliver(card.id, { branch: "prod", authorized: true });
    expect(verifyScript()).toContain("-- 'origin/prod'");
  });

  it("vermelho: não mergeia e devolve ao card o fim da saída com os erros", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate", prUrl: PR });
    expect(out.output).toContain("FAIL back/x.test.ts");
    expect(mergeRan()).toBe(false);
  });

  it("repo sem verify:changed: merge recusado com no_verify_script e a mensagem que manda adicionar o script", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_MISSING });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "no_verify_script", prUrl: PR });
    expect(out.output).toContain("adicione o script verify:changed ao package.json");
    expect(mergeRan()).toBe(false);
  });

  it("verificação que não rodou (worktree fora do commit) não mergeia", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: `__VIBEHUB_VERIFY__ off_commit ${"e".repeat(40)}\n` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("HEAD da worktree que não deu para ler: sem commit a que prender, nada roda nem mergeia", async () => {
    const { deliver, card } = await makeCard();
    wire({ worktreeHead: "fatal: not a git repository" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(verifyRan()).toBe(false);
    expect(mergeRan()).toBe(false);
  });

  it("sem pedido de merge a verificação não roda: ela é só da hora do merge", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev" });
    expect(out).toMatchObject({ merged: false, reason: "unauthorized" });
    expect(out.output).toContain("verificação");
    expect(verifyRan()).toBe(false);
  });

  it("card trancado não roda a verificação: o merge é de quem revisa, que verifica na hora dele", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { locked: true });
    wire({ verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true });
    expect(verifyRan()).toBe(false);
  });

  it("o CI do GitHub não barra mais: nenhuma leitura de checks antes do merge", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(scripts().filter((s) => !s.includes("__VIBEHUB_VERIFY__")).some((s) => s.includes("gh pr checks"))).toBe(false);
  });

  it("ordem de merge do próprio card volta guardada, presa ao commit, com a verificação na fila", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, queueWhileVerifying: true });
    expect(out).toMatchObject({ merged: false, reason: "merge_queued", queuedSha: HEAD_SHA, prUrl: PR });
    expect(mergeRan()).toBe(false);
    await vi.waitFor(() => expect(verifyRan()).toBe(true));
  });

  it("a ordem guardada, relida pelo servidor depois do verde, mergeia sem rodar a verificação de novo", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await deliver.deliver(card.id, { branch: "dev", authorized: true, queueWhileVerifying: true });
    await vi.waitFor(() => expect(verifyRan()).toBe(true));
    runScript.mockClear();
    wireMergeOnly(HEAD_SHA, { verify: VERIFY_RED });
    await vi.waitFor(async () => {
      const out = await deliver.deliver(card.id, {
        branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA, queueWhileVerifying: true,
      });
      expect(out).toMatchObject({ merged: true, reason: "merged" });
    });
    expect(scripts().some((s) => s.includes("__VIBEHUB_VERIFY__"))).toBe(false);
  });

  it("a ordem guardada relida depois de um vermelho devolve o vermelho, sem merge", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    await deliver.deliver(card.id, { branch: "dev", authorized: true, queueWhileVerifying: true });
    await vi.waitFor(() => expect(verifyRan()).toBe(true));
    wireMergeOnly(HEAD_SHA, { verify: VERIFY_RED });
    await vi.waitFor(async () => {
      const out = await deliver.deliver(card.id, {
        branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA, queueWhileVerifying: true,
      });
      expect(out).toMatchObject({ merged: false, reason: "gate", output: expect.stringContaining("FAIL back/x.test.ts") });
    });
  });

  it("card trancado com a fila pedida: o PR abre e nada fica na fila", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { locked: true });
    wire();
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, queueWhileVerifying: true });
    expect(out).toMatchObject({ merged: false, reason: "locked" });
    expect(verifyRan()).toBe(false);
  });

  it("o PR conflita com a base na hora do merge: conflict, com a base, sem merge", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ merge: "__VIBEHUB_DELIVER__ error conflict\n" });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "conflict", prUrl: PR });
    expect(out.output).toBe("o PR tem conflito com main: o merge commit não sai limpo até a branch do card receber main");
    expect((await registry.getCard(card.id))?.prs?.[0]?.mergedAt).toBeUndefined();
  });

  it("o PR andou entre a verificação e o merge: head_moved, com os dois commits, sem merge", async () => {
    const { deliver, card } = await makeCard();
    const moved = "e".repeat(40);
    wire({ merge: `__VIBEHUB_DELIVER__ error head_moved ${moved}\n` });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "head_moved", prUrl: PR });
    expect(out.output).toBe(`o PR está em ${moved.slice(0, 7)}, a verificação passou em ${HEAD_SHA.slice(0, 7)}`);
  });
});

describe("deliver orchestration", () => {
  it("push → PR → gate → merge, and merges ONLY with authorized:true and a green gate", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, branch: "dev" });
    expect(mergeRan()).toBe(true);
    // the token never appears on any docker exec argv line, in ANY of the phase scripts
    for (const s of scripts()) {
      for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) {
        expect(line).not.toContain(TOKEN);
      }
    }
  });

  it("STOPS at a red gate and never merges", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate", prUrl: PR });
    expect(out.output).toContain("FAIL back/x.test.ts");
    expect(mergeRan()).toBe(false);
  });

  it("prepares the PR but does NOT merge when unauthorized", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev" }); // authorized omitted
    expect(out).toMatchObject({ merged: false, reason: "unauthorized", prUrl: PR });
    expect(out.output).toContain("authorized: true");
    expect(mergeRan()).toBe(false);
  });

  it("authorized:true is the ONLY thing that merges — a truthy-but-not-true value does not", async () => {
    const { deliver, card } = await makeCard();
    wire();
    // @ts-expect-error — deliberately passing a non-boolean to prove it is not coerced
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: "yes" });
    expect(out.merged).toBe(false);
    expect(out.reason).toBe("unauthorized");
    expect(mergeRan()).toBe(false);
  });

  it("a push failure stops before the gate", async () => {
    const { deliver, card } = await makeCard();
    wire({ push: "fatal: rejected\n__VIBEHUB_DELIVER__ error push" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "push_failed" });
    expect(runScript).toHaveBeenCalledOnce(); // push only — no gate, no merge
  });

  it("a LOCKED card opens the PR against its OWN base, ignoring the branch it was asked for", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.updateProject(project.id, { baseBranch: "dev" });
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wire();
    // The agent read "sobe pra prod" and passed it along, authorized and all. Neither word counts.
    const out = await deliver.deliver(card.id, { branch: "prod", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true, branch: "dev", prUrl: PR });
    expect(mergeRan()).toBe(false);
    expect(scripts().some((s) => s.includes("--base 'dev'"))).toBe(true);
    expect(scripts().some((s) => s.includes("prod"))).toBe(false);
  });

  it("unlocking the card gives the merge back", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { locked: true });
    await registry.updateCard(card.id, { locked: null });
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    expect(out.locked).toBeUndefined();
    expect(mergeRan()).toBe(true);
  });

  it("o alvo padrão é a base do card, herdada na criação, e não a base que o projeto tem hoje", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.updateProject(project.id, { baseBranch: "main" });
    wire();
    const out = await deliver.deliver(card.id, { authorized: true });
    expect(out.branch).toBe(card.base);
    expect(scripts().some((script) => script.includes(`--base '${card.base}'`))).toBe(true);
  });
});

describe("deliver respeita a branch de origem do card", () => {
  async function cardFrom(base: string | undefined, server: Record<string, unknown> = {}) {
    const { deliver, registry } = await load();
    const project = await registry.createProject({ name: "erp-aux", baseBranch: "dev" });
    const card = await registry.createCard({ projectId: project.id, title: "hotfix" }, base ? { base } : {}, server);
    return { deliver, registry, project, card };
  }
  const pushScript = () => scripts().find((script) => script.includes("git push "))!;

  it("card criado de prod, sem branch: o PR vai para prod, não para a base do projeto", async () => {
    const { deliver, card } = await cardFrom("prod");
    wire();
    const out = await deliver.deliver(card.id, {});
    expect(out).toMatchObject({ branch: "prod", reason: "unauthorized" });
    expect(pushScript()).toContain("--base 'prod'");
    expect(pushScript()).not.toContain("error base_divergente");
  });

  it("card sem origem escolhida, sem branch: o PR vai para a base do projeto", async () => {
    const { deliver, card } = await cardFrom(undefined);
    wire();
    const out = await deliver.deliver(card.id, {});
    expect(out.branch).toBe("dev");
    expect(pushScript()).toContain("--base 'dev'");
  });

  it("branch diferente da origem: o script para antes do push, no mesmo docker exec, e diz a origem e o alvo", async () => {
    const { deliver, card } = await cardFrom("prod");
    wire();
    await deliver.deliver(card.id, { branch: "dev" });
    const script = pushScript();
    expect(script).toContain("error base_divergente");
    expect(script.indexOf("error base_divergente")).toBeLessThan(script.indexOf("git push "));
  });

  it("branch divergente para com base_divergente: sem PR, sem gate, sem merge, mesmo autorizado", async () => {
    const { deliver, registry, card } = await cardFrom("prod");
    const said = "Este card nasceu de `prod`, e o PR foi pedido para `dev`: ele levaria 60 commit(s) e 59 arquivo(s)";
    wire({ push: `${said}\n__VIBEHUB_DELIVER__ error base_divergente 60 59` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "base_divergente", branch: "dev" });
    expect(out.prUrl).toBeUndefined();
    expect(out.output).toContain(said);
    expect(runScript).toHaveBeenCalledOnce();
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
  });

  it("com confirmTarget o usuário confirmou o outro alvo: segue sem a parada", async () => {
    const { deliver, card } = await cardFrom("prod");
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", confirmTarget: true });
    expect(out).toMatchObject({ branch: "dev", reason: "unauthorized", prUrl: PR });
    expect(pushScript()).not.toContain("error base_divergente");
  });

  it("alvo que já tem PR do card registrado conta como confirmado: a próxima entrega para lá não para", async () => {
    const { deliver, registry, card } = await cardFrom("prod");
    wire();
    await deliver.deliver(card.id, { branch: "dev", confirmTarget: true });
    expect((await registry.getCard(card.id))?.prs?.map((pr) => pr.base)).toEqual(["dev"]);
    runScript.mockClear();
    const out = await deliver.deliver(card.id, { branch: "dev" });
    expect(out.reason).toBe("unauthorized");
    expect(pushScript()).not.toContain("error base_divergente");
  });

  it("card de análise sem branch continua mirando a base do projeto, sem a parada", async () => {
    const { deliver, card } = await cardFrom("feat-7", { pushBranch: "feat-7" });
    wire();
    const out = await deliver.deliver(card.id, {});
    expect(out.branch).toBe("dev");
    expect(pushScript()).not.toContain("error base_divergente");
  });

  it("card de análise com a branch do PR (o que o prompt dele manda) não para", async () => {
    const { deliver, card } = await cardFrom("feat-7", { pushBranch: "feat-7" });
    wire();
    await deliver.deliver(card.id, { branch: "main" });
    expect(pushScript()).not.toContain("error base_divergente");
  });

  it("card preso continua indo só para a própria base, sem a parada", async () => {
    const { deliver, registry, card } = await cardFrom("prod");
    await registry.updateCard(card.id, { locked: true });
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ branch: "prod", locked: true, reason: "locked" });
    expect(pushScript()).not.toContain("error base_divergente");
  });
});

describe("buildBaseDivergenceStop (git de verdade): conta o que o PR para outro alvo arrastaria", () => {
  async function repoCutFromProd() {
    const root = await mkdtemp(join(tmpdir(), "vibehub-base-stop-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const gitEnv = { ...env, ...ISOLATED_GIT_CONFIG };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (file: string) => `echo ${file} > ${file} && git add ${file} && git -c user.name=t -c user.email=t@t commit -q -m ${file}`;
    sh(root, "git init -q --bare remote.git && git clone -q remote.git repo 2>/dev/null");
    const repo = join(root, "repo");
    sh(repo, `${commit("base")} && git push -q origin HEAD:dev HEAD:prod`);
    sh(repo, `git checkout -q -b p origin/prod && ${commit("a")} && ${commit("b")} && git push -q origin HEAD:prod`);
    sh(repo, `git fetch -q origin && git checkout -q -b card/x origin/prod && ${commit("mine")}`);
    return { repo, sh };
  }

  it("cortado de prod e pedido para dev: para e diz a origem, o alvo e os commits e arquivos de origin/dev..card", async () => {
    const { deliver } = await load();
    const { repo, sh } = await repoCutFromProd();
    const out = sh(repo, `${deliver.buildBaseDivergenceStop("card/x", "dev", "prod").join("\n")}\necho continued`);
    expect(out).toContain("__VIBEHUB_DELIVER__ error base_divergente 3 3");
    expect(out).toContain("nasceu de `prod`");
    expect(out).toContain("pedido para `dev`");
    expect(out).toContain("3 commit(s) e 3 arquivo(s)");
    expect(out).toContain("confirmTarget");
    expect(out).not.toContain("continued");
  });

  it("o alvo pedido não existe no GitHub: para à vista em vez de contar contra um ref velho", async () => {
    const { deliver } = await load();
    const { repo, sh } = await repoCutFromProd();
    const out = sh(repo, `${deliver.buildBaseDivergenceStop("card/x", "nope", "prod").join("\n")}\necho continued`);
    expect(out).toContain("__VIBEHUB_DELIVER__ error base_check");
    expect(out).not.toContain("continued");
  });
});

describe("deliver sobe na conta de QUEM trabalhou o card", () => {
  it("o PR usa a conexão do ATOR, não a do projeto", async () => {
    const { deliver, registry } = await load();
    const { addGithubConnection } = registry;
    const cesar = await addGithubConnection({ label: "pessoal", login: "cesarvcanal" });
    const mussa = await addGithubConnection({ label: "mussa", login: "wellesley-mussolini" });
    const p = await registry.createProject({ name: "billing", githubConnectionId: cesar.id });
    const card = await registry.createCard({ projectId: p.id, title: "the fix" });

    const { setUserGit } = await import("../../auth/userGit.js");
    await setUserGit("u-mussa", {
      githubConnectionId: mussa.id, gitName: "wellesley-mussolini", gitEmail: "xerif.off@gmail.com",
    });
    await registry.stampCardActor(card.id, "u-mussa");

    wire();
    await deliver.deliver(card.id, { branch: "dev" });
    expect(tokenFor).toHaveBeenCalledWith(mussa.id);
    expect(tokenFor).not.toHaveBeenCalledWith(cesar.id);
  });

  it("card sem ator mantém o comportamento de sempre: a conexão do projeto", async () => {
    const { deliver, registry } = await load();
    const cesar = await registry.addGithubConnection({ label: "pessoal", login: "cesarvcanal" });
    const p = await registry.createProject({ name: "billing", githubConnectionId: cesar.id });
    const card = await registry.createCard({ projectId: p.id, title: "the fix" });

    wire();
    await deliver.deliver(card.id, { branch: "dev" });
    expect(tokenFor).toHaveBeenCalledWith(cesar.id);
  });

  it("ator SEM identidade própria também cai na conexão do projeto", async () => {
    const { deliver, registry } = await load();
    const cesar = await registry.addGithubConnection({ label: "pessoal", login: "cesarvcanal" });
    const p = await registry.createProject({ name: "billing", githubConnectionId: cesar.id });
    const card = await registry.createCard({ projectId: p.id, title: "the fix" });
    await registry.stampCardActor(card.id, "u-sem-nada");

    wire();
    await deliver.deliver(card.id, { branch: "dev" });
    expect(tokenFor).toHaveBeenCalledWith(cesar.id);
  });
});

describe("deliver grava o PR no card (revisão de PR)", () => {
  const prUrl = (n: number) => `https://github.com/acme/repo/pull/${n}`;
  const pushOut = (n: number) => `pushed\n__VIBEHUB_DELIVER__ pr ${prUrl(n)}`;

  it("deliver grava o PR no card, um por base", async () => {
    const { deliver, registry, card } = await makeCard();

    wire({ push: pushOut(7) });
    await deliver.deliver(card.id, { branch: "dev" });
    wire({ push: pushOut(8) });
    await deliver.deliver(card.id, { branch: "prod" });

    const prs = (await registry.getCard(card.id))?.prs;
    expect(prs).toHaveLength(2);
    // the head is the card's branch; the base is the delivery's target; the number comes from the PR's URL
    expect(prs?.find((p) => p.base === "dev")).toMatchObject({ number: 7, url: prUrl(7), branch: card.branch ?? `card/${card.worktreeSlug}` });
    expect(prs?.find((p) => p.base === "prod")).toMatchObject({ number: 8, url: prUrl(8) });

    // repeating `dev` (the PR was closed and another opened) updates the item instead of stacking
    const firstOpenedAt = prs!.find((p) => p.base === "dev")!.openedAt;
    wire({ push: pushOut(9) });
    await deliver.deliver(card.id, { branch: "dev" });
    const again = (await registry.getCard(card.id))?.prs;
    expect(again).toHaveLength(2);
    expect(again?.find((p) => p.base === "dev")).toMatchObject({ number: 9, url: prUrl(9), openedAt: firstOpenedAt });
  });

  it("o PR fica gravado mesmo com o gate vermelho e mesmo sem autorização", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: pushOut(7), verify: VERIFY_RED });
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ reason: "gate" });
    expect((await registry.getCard(card.id))?.prs).toMatchObject([{ number: 7, base: "dev" }]);

    wire({ push: pushOut(8) });
    expect(await deliver.deliver(card.id, { branch: "prod" })).toMatchObject({ reason: "unauthorized" });
    expect((await registry.getCard(card.id))?.prs).toHaveLength(2);
  });

  it("push que falha não grava PR nenhum", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: "boom\n__VIBEHUB_DELIVER__ error push" });
    await deliver.deliver(card.id, { branch: "dev" });
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
  });

  it("card trancado grava o PR contra a própria base, não a pedida", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wire({ push: pushOut(7) });
    await deliver.deliver(card.id, { branch: "prod" });
    expect((await registry.getCard(card.id))?.prs).toMatchObject([{ number: 7, base: "dev" }]);
  });

  it("uma URL de PR sem número não derruba a entrega: segue sem gravar", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: "pushed\n__VIBEHUB_DELIVER__ pr https://example.test/sem-numero" });
    const out = await deliver.deliver(card.id, { branch: "dev" });
    expect(out).toMatchObject({ reason: "unauthorized", prUrl: "https://example.test/sem-numero" });
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
  });

  it("merge grava mergedAt no PR do card", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: pushOut(7) });
    const before = Date.now();
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, reason: "merged" });

    const dev = (await registry.getCard(card.id))?.prs?.find((p) => p.base === "dev");
    expect(dev).toMatchObject({ number: 7 });
    expect(dev?.mergedAt).toBeGreaterThanOrEqual(before);

    // the next PR on the same base is another PR: it is born without the previous one's mark
    wire({ push: pushOut(8) });
    await deliver.deliver(card.id, { branch: "dev" });
    expect((await registry.getCard(card.id))?.prs?.find((p) => p.base === "dev")).toMatchObject({ number: 8 });
    expect((await registry.getCard(card.id))?.prs?.find((p) => p.base === "dev")?.mergedAt).toBeUndefined();
  });

  it("só marca o PR que foi mergeado: sem autorização, gate vermelho e merge que falha não gravam mergedAt", async () => {
    const { deliver, registry, card } = await makeCard();
    const merged = async () => (await registry.getCard(card.id))?.prs?.[0]?.mergedAt;

    wire({ push: pushOut(7) });
    await deliver.deliver(card.id, { branch: "dev" });
    expect(await merged()).toBeUndefined();

    wire({ push: pushOut(7), verify: VERIFY_RED });
    await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(await merged()).toBeUndefined();

    wire({ push: pushOut(7), merge: "boom\n__VIBEHUB_DELIVER__ error merge\n" });
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: false, reason: "merge_failed" });
    expect(await merged()).toBeUndefined();
  });

  it("o card do revisor NUNCA empurra: devolve locked antes de qualquer script", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.createAccount({ name: "Mussa" });
    const reviewer = await registry.createReviewerCard({
      authorCard: card, reviewerAccountSlug: "mussa", prBranch: "card/the-fix-ab12", title: "Revisão: the fix",
    });
    wire({ push: pushOut(7) });
    // neither the agent's authorization nor the requested target change anything: the reviewer has no way out
    const out = await deliver.deliver(reviewer.id, { branch: "prod", authorized: true });
    expect(out).toMatchObject({
      merged: false,
      reason: "locked",
      locked: true,
      branch: "card/the-fix-ab12",
      cardBranch: `review/${reviewer.worktreeSlug}`,
    });
    expect(out.prUrl).toBeUndefined();
    expect(runScript).not.toHaveBeenCalled();
    expect(tokenFor).not.toHaveBeenCalled();
    expect((await registry.getCard(reviewer.id))?.prs).toBeUndefined();
    expect(project.id).toBe(reviewer.projectId);
  });
});

describe("deliver no modo só-merge (botão de merge da revisão de PR)", () => {
  const REVIEWED = "a".repeat(40);
  const MOVED = "b".repeat(40);

  it("mergeOnly não dá push e recusa head_moved", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(MOVED);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "head_moved", prUrl: PR, branch: "dev" });
    expect(out.output).toContain(MOVED.slice(0, 7));
    // no script pushes: the push would carry a commit nobody reviewed
    expect(scripts().some((s) => s.includes("git push"))).toBe(false);
    // the PR is found by the card's branch AND by the requested base (two PRs from the same branch do not get mixed up)
    const resolve = scripts().find((s) => s.includes("gh pr list"))!;
    expect(resolve).toContain(`--head '${card.branch ?? `card/${card.worktreeSlug}`}'`);
    expect(resolve).toContain("--base 'dev'");
    expect(resolve).toContain("headRefOid");
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly com o head igual ao revisado: verificação presa ao sha revisado e merge preso a ele", async () => {
    const { deliver, registry, card } = await makeCard();
    wireMergeOnly(REVIEWED.toUpperCase());
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, branch: "dev" });
    expect(scripts().some((s) => s.includes("git push"))).toBe(false);
    expect(scripts().find((s) => s.includes("__VIBEHUB_VERIFY__"))).toContain(`= '${REVIEWED}' ]`);
    // and the merge only goes through if GitHub still sees that head (a push between the gate and the merge is refused there)
    const merge = scripts().find((s) => s.includes("gh pr merge"))!;
    expect(merge).toContain(`--merge --match-head-commit '${REVIEWED}'`);
    expect(merge).not.toContain("--squash");
    // merge-only does not rewrite the card's PR (it neither opened nor pushed anything)
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
    // and the token stays out of argv in every script, the one that finds the PR included
    for (const s of scripts()) {
      for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    }
  });

  it("mergeOnly com o gate já verde no sha revisado (gatePassed): mergeia sem rodar a verificação de novo", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED, gatePassed: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    expect(scripts().some((s) => s.includes("__VIBEHUB_VERIFY__"))).toBe(false);
    // the merge stays pinned to the commit on which the gate passed
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--match-head-commit '${REVIEWED}'`);
  });

  it("gatePassed fora do só-merge não pula o gate (só vale preso ao commit revisado)", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, gatePassed: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly: o merge grava mergedAt no PR do card (o PR #7 gravado pela entrega); head movido não grava", async () => {
    const { deliver, registry, card } = await makeCard();
    // the delivery that opened the PR recorded the base's slot
    wire({ push: `pushed\n__VIBEHUB_DELIVER__ pr ${PR}` });
    await deliver.deliver(card.id, { branch: "dev" });
    const mergedAt = async () => (await registry.getCard(card.id))?.prs?.[0]?.mergedAt;
    expect(await mergedAt()).toBeUndefined();

    wireMergeOnly(MOVED);
    await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(await mergedAt()).toBeUndefined();

    wireMergeOnly(REVIEWED);
    const before = Date.now();
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED }))
      .toMatchObject({ merged: true });
    expect(await mergedAt()).toBeGreaterThanOrEqual(before);
  });

  it("mergeOnly: o PR andou durante o gate — head_moved (a revisão reabre), sem merge", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { merge: `__VIBEHUB_DELIVER__ error head_moved ${MOVED}\n` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "head_moved", prUrl: PR });
    expect(out.output).toBe(`o PR está em ${MOVED.slice(0, 7)}, a revisão aprovou ${REVIEWED.slice(0, 7)}`);
  });

  it("mergeOnly em repo sem verify:changed: o merge do commit revisado é recusado com no_verify_script", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { verify: VERIFY_MISSING });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "no_verify_script" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly: gate vermelho continua barrando", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { verify: VERIFY_RED });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly sem PR aberto para a base para em pr_failed, sem merge", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { resolve: "__VIBEHUB_DELIVER__ error nopr\n" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "pr_failed" });
    expect(scripts().filter((script) => !script.includes("VIBEHUB_WS_PROBE"))).toHaveLength(1);
  });

  it("mergeOnly sem PR aberto nem mergeado no commit revisado diz qual PR faltou", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED, { resolve: "__VIBEHUB_DELIVER__ error nopr\n" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out.output).toBe(`nenhum PR aberto de card/${card.worktreeSlug} para dev, nem mergeado no commit ${REVIEWED.slice(0, 7)}`);
  });

  it("mergeOnly com o PR já mergeado no commit revisado (outra entrega chegou antes) dá merged, sem mergear de novo", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: `pushed\n__VIBEHUB_DELIVER__ pr ${PR}` });
    await deliver.deliver(card.id, { branch: "dev" });
    runScript.mockClear();
    wireMergeOnly(REVIEWED, { resolve: `__VIBEHUB_DELIVER__ merged_pr ${PR} ${REVIEWED}\n__VIBEHUB_DELIVER__ error nopr\n` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, branch: "dev", alreadyMerged: true });
    expect(mergeRan()).toBe(false);
    expect(scripts().some((script) => script.includes("__VIBEHUB_VERIFY__"))).toBe(false);
    expect((await registry.getCard(card.id))?.prs?.[0]?.mergedAt).toBeTypeOf("number");
  });

  it("mergeOnly do card de análise com o PR já mergeado no commit revisado marca o PR e apaga a branch do PR analisado", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wire();
    await deliver.deliver(analysis.id, { branch: "dev", pushOnly: true });
    runScript.mockClear();
    wireMergeOnly(REVIEWED, { resolve: `__VIBEHUB_DELIVER__ merged_pr ${PR} ${REVIEWED}\n__VIBEHUB_DELIVER__ error nopr\n` });
    const resolveOrMerge = runScript.getMockImplementation()!;
    runScript.mockImplementation(async (script: string) => (script.includes("git/refs/heads/")
      ? { stdout: "__VIBEHUB_DELIVER__ branch deleted\n", stderr: "" }
      : await resolveOrMerge(script)));
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: true, alreadyMerged: true, headBranch: "deleted" });
    const deleteScript = scripts().find((script) => script.includes("git/refs/heads/"));
    expect(deleteScript).toContain("git/refs/heads/feat-7");
    expect(deleteScript).toContain("--base 'feat-7' --state open");
    expect((await registry.getCard(analysis.id))?.prs?.[0]?.mergedAt).toBeTypeOf("number");
  });

  it("mergeOnly com um PR antigo da mesma branch mergeado em outro commit continua pr_failed, sem merge", async () => {
    const { deliver, card } = await makeCard();
    const oldPr = "https://github.com/acme/repo/pull/3";
    wireMergeOnly(REVIEWED, { resolve: `__VIBEHUB_DELIVER__ merged_pr ${oldPr} ${MOVED}\n__VIBEHUB_DELIVER__ error nopr\n` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "pr_failed" });
    expect(out.prUrl).toBeUndefined();
    expect(mergeRan()).toBe(false);
  });

  it("card locked mergeia pelo botão do responsável quando a base é a do card", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    // a locked card's merge belongs to whoever reviews: the owner's button is that way out
    expect(out).toMatchObject({ merged: true, reason: "merged", branch: "dev", locked: true });
    expect(mergeRan()).toBe(true);
  });

  it("card locked: PR de outra base que não a do card continua locked, sem script nenhum", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, { branch: "prod", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true, branch: "dev" });
    expect(runScript).not.toHaveBeenCalled();
  });

  it("connectionId: o só-merge sai com o token dessa conexão, não com o do ator do card", async () => {
    const { deliver, registry, card } = await makeCard();
    const ator = await registry.addGithubConnection({ label: "autor", login: "autor-gh" });
    const merger = await registry.addGithubConnection({ label: "merger", login: "merger-gh" });
    const { setUserGit } = await import("../../auth/userGit.js");
    await setUserGit("u-autor", { githubConnectionId: ator.id });
    await registry.stampCardActor(card.id, "u-autor");
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, {
      branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED, connectionId: merger.id,
    });
    expect(out.merged).toBe(true);
    expect(tokenFor).toHaveBeenCalledWith(merger.id);
    expect(tokenFor).not.toHaveBeenCalledWith(ator.id);
  });

  it("mergeOnly exige o sha completo do commit revisado", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED);
    await expect(deliver.deliver(card.id, { authorized: true, mergeOnly: true })).rejects.toThrow(/expectedHeadSha/);
    await expect(deliver.deliver(card.id, { authorized: true, mergeOnly: true, expectedHeadSha: "abc1234" })).rejects.toThrow(/expectedHeadSha/);
    expect(runScript).not.toHaveBeenCalled();
  });
});

describe("a branch do card sai do GitHub depois do merge (o trabalho já está na base)", () => {
  /** The delete-branch step answers with this; the rest of the wiring as usual. */
  function wireDelete(answer: string) {
    wire();
    const merged = runScript.getMockImplementation()!;
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("git/refs/heads/")) return { stdout: `${answer}\n`, stderr: "" };
      return await merged(script);
    });
  }
  const deleteScript = () => scripts().find((s) => s.includes("git/refs/heads/"));

  it("merge apaga a branch do card quando não sobra PR aberto saindo dela", async () => {
    const { deliver, card } = await makeCard();
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged", headBranch: "deleted" });
    const script = deleteScript()!;
    expect(script).toContain(`git/refs/heads/${out.cardBranch}`);
    expect(script).toContain("repos/acme/repo/");
    // the token goes through stdin, never in the docker exec's argv
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
  });

  it("branch com outro PR aberto (o mesmo card com PR pra outra base) fica: apagar fecharia esse PR", async () => {
    const { deliver, card } = await makeCard();
    wireDelete("__VIBEHUB_DELIVER__ branch kept");
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, headBranch: "kept" });
  });

  it("branch que uma pessoa nomeou (não é a card/<slug> do vibehub) nunca é apagada", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { branch: "feature-longa" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, headBranch: "kept", cardBranch: "feature-longa" });
    expect(deleteScript()).toBeUndefined();
  });

  it("a branch card/<slug> do card sai mesmo com outro card empilhado nela: o GitHub leva o PR de cima para a base", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.createCard({ projectId: project.id, title: "empilhado" }, { base: `card/${card.worktreeSlug}` });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, headBranch: "deleted" });
    expect(deleteScript()).not.toContain("--base");
  });

  it("merge de um card de análise apaga a branch do PR analisado, que não é a card/<slug> dele", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, cardBranch: "feat-7", headBranch: "deleted" });
    expect(deleteScript()).toContain("git/refs/heads/feat-7");
    expect(deleteScript()).toContain("--base 'feat-7' --state open");
    expect((await registry.getCard(analysis.id))?.prs?.[0]?.mergedAt).toBeTypeOf("number");
  });

  it("a conferência do PR mergeado fora do painel, que roda na leitura, não apaga a branch do PR analisado", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    expect(await deliver.deliverService.afterPrMerged(analysis.id, PR, "dev", "feat-7")).toBe("kept");
    expect(deleteScript()).toBeUndefined();
  });

  it.each([
    ["que só o card revisor do PR usa como base", (seed: CardSeed) => seed.registry.createReviewerCard({
      authorCard: seed.card, reviewerAccountSlug: undefined, prBranch: "feat-7", title: "Revisão PR #7",
    })],
    ["que só um card concluído usava como base", async (seed: CardSeed) => {
      const done = await seed.registry.createCard({ projectId: seed.project.id, title: "antigo" }, { base: "feat-7" });
      await seed.registry.updateCard(done.id, { column: "done" });
    }],
  ])("branch do PR analisado %s é apagada", async (_case, seedCard) => {
    const seed = await makeCard("acme/repo");
    await seedCard(seed);
    const analysis = await seed.registry.createAnalysisCard({ projectId: seed.project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    expect(await seed.deliver.deliver(analysis.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, headBranch: "deleted" });
  });

  it.each([
    ["a base do projeto", "dev", async () => undefined],
    ["a base de outro card do projeto", "release", async (seed: CardSeed) => {
      await seed.registry.createCard({ projectId: seed.project.id, title: "da release" }, { base: "release" });
    }],
    ["a branch de outro card aberto (o card de correção do PR)", "feature-longa", async (seed: CardSeed) => {
      const fixCard = await seed.registry.createCard({ projectId: seed.project.id, title: "correção" });
      await seed.registry.updateCard(fixCard.id, { branch: "feature-longa" });
    }],
    ["o destino de um PR registrado num card", "hotfix-x", async (seed: CardSeed) => {
      await seed.registry.recordCardPr(seed.card.id, { number: 9, url: "https://github.com/acme/repo/pull/9", base: "hotfix-x", branch: "card/y" });
    }],
    ["a base de outro projeto do mesmo repositório", "staging", async (seed: CardSeed) => {
      await seed.registry.createProject({ name: "staging", repoFullName: "acme/repo", baseBranch: "staging" });
    }],
    ["a base de outro projeto do mesmo repositório cadastrado com outras maiúsculas", "staging", async (seed: CardSeed) => {
      await seed.registry.createProject({ name: "staging", repoFullName: "Acme/Repo", baseBranch: "staging" });
    }],
  ])("branch do PR analisado que é %s fica, sem script nenhum", async (_case, prBranch, seedFixedBranch) => {
    const seed = await makeCard("acme/repo");
    await seedFixedBranch(seed);
    const analysis = await seed.registry.createAnalysisCard({ projectId: seed.project.id, accountSlug: undefined, prBranch, title: "Análise PR #7" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    const out = await seed.deliver.deliver(analysis.id, { branch: "prod", authorized: true, confirmTarget: true });
    expect(out).toMatchObject({ merged: true, headBranch: "kept" });
    expect(deleteScript()).toBeUndefined();
    expect((await seed.registry.getCard(analysis.id))?.prs?.[0]?.mergedAt).toBeTypeOf("number");
  });

  it("falha ao apagar não desfaz o merge: volta merged, com a branch marcada como falha", async () => {
    const { deliver, card } = await makeCard();
    wireDelete("boom\n__VIBEHUB_DELIVER__ branch error delete");
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, reason: "merged", headBranch: "failed" });
  });

  it("sem merge, nada é apagado: sem autorização, gate vermelho ou merge que falha", async () => {
    const { deliver, card } = await makeCard();
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    expect((await deliver.deliver(card.id, { branch: "dev" })).headBranch).toBeUndefined();
    wire({ merge: "nope\n__VIBEHUB_DELIVER__ error merge\n" });
    expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: false });
    expect(deleteScript()).toBeUndefined();
  });
});

describe("buildResolvePrScript executado de verdade (gh falso): o só-merge acha o PR aberto ou o já mergeado", () => {
  const REVIEWED = "a".repeat(40);

  async function runResolve({ open = "", merged = "", mergedError = "" }) {
    const { deliver } = await load();
    const { root, PATH } = await writeFakeGhLoggingTo("vibehub-resolve-", [
      '  *"--state open"*) printf "%s" "$FAKE_OPEN" ;;',
      '  *"--state merged"*) [ -z "$FAKE_MERGED_ERROR" ] || { echo "$FAKE_MERGED_ERROR" >&2; exit 1; }; printf "%s" "$FAKE_MERGED" ;;',
    ]);
    const script = deliver.buildResolvePrScript("vibehub-runner", TOKEN, root, "card/x", "dev");
    const env = { PATH, FAKE_OPEN: open, FAKE_MERGED: merged, FAKE_MERGED_ERROR: mergedError };
    const stdout = execFileSync("bash", ["-c", script], { env, encoding: "utf8" });
    const log = await readFile(join(root, "log"), "utf8");
    return { log, parsed: deliver.parseResolvePr(stdout, REVIEWED) };
  }

  it("PR aberto: devolve a cabeça dele sem procurar os mergeados", async () => {
    const { parsed, log } = await runResolve({ open: `${PR} ${REVIEWED}` });
    expect(parsed).toEqual({ found: "open", prUrl: PR, headSha: REVIEWED });
    expect(log).not.toContain("--state merged");
  });

  it("sem PR aberto e com o PR mergeado no commit revisado: devolve o PR como já mergeado", async () => {
    const oldPr = "https://github.com/acme/repo/pull/3";
    const { parsed, log } = await runResolve({ merged: `${oldPr} ${"b".repeat(40)}\n${PR} ${REVIEWED}` });
    expect(parsed).toEqual({ found: "merged", prUrl: PR });
    expect(log).toContain("gh pr list --head card/x --base dev --state merged");
  });

  it("sem PR aberto e sem mergeado no commit revisado: nopr, sem texto do gh", async () => {
    const { parsed } = await runResolve({ merged: `https://github.com/acme/repo/pull/3 ${"b".repeat(40)}` });
    expect(parsed).toEqual({ found: "none" });
  });

  it("a leitura dos mergeados falhou: ilegível, com o erro do gh na saída", async () => {
    const { parsed } = await runResolve({ mergedError: "HTTP 502: Bad Gateway" });
    expect(parsed).toEqual({ found: "unreadable", stage: "view", output: "HTTP 502: Bad Gateway" });
  });
});

describe("buildDeleteBranchScript / parseDeleteBranch", () => {
  it("guarda a branch padrão e a que ainda tem PR aberto; apaga pela API com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.deliverService.buildDeleteBranchScript("vibehub-runner", TOKEN, PR, "card/the-fix-ab12", { keepTargetOfOpenPr: false });
    expect(script).toContain("defaultBranchRef");
    // unable to read the default branch, it deletes nothing (the guard must not fail open)
    expect(script).toContain('if [ -z "$DEF" ]; then');
    expect(script).toContain("gh pr list --repo 'acme/repo' --head 'card/the-fix-ab12' --state open");
    expect(script).toContain("gh api -X DELETE 'repos/acme/repo/git/refs/heads/card/the-fix-ab12'");
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    expect(() => deliver.deliverService.buildDeleteBranchScript("vibehub-runner", TOKEN, "https://example.com/x", "b", { keepTargetOfOpenPr: false }))
      .toThrow(/PR/);
  });

  it.each([
    ["sem PR aberto saindo dela nem entrando nela, é apagada", true, '  *"--base feat-7"*) echo 0 ;;', "deleted"],
    ["com outro PR aberto saindo dela, fica", true, '  *"--head feat-7"*) echo 1 ;;', "kept"],
    ["destino de um PR aberto (uma branch fixa como a dev), fica", true, '  *"--base feat-7"*) echo 2 ;;', "kept"],
    ["sem ler os PRs que entram nela, falha e não apaga", true, '  *"--base feat-7"*) echo "HTTP 502" >&2; exit 1 ;;', "failed"],
    ["branch card/<slug> com PR aberto entrando nela é apagada (o GitHub leva esse PR para a base)", false, '  *"--base feat-7"*) echo 2 ;;', "deleted"],
  ])("executado de verdade (gh falso): %s", async (_case, keepTargetOfOpenPr, openPrsLine, expected) => {
    const { deliver } = await load();
    const { root, PATH } = await writeFakeGhLoggingTo("vibehub-delete-branch-", [
      '  "repo view"*) echo main ;;',
      openPrsLine,
      '  "pr list"*) echo 0 ;;',
    ]);
    const script = deliver.deliverService.buildDeleteBranchScript("vibehub-runner", TOKEN, PR, "feat-7", { keepTargetOfOpenPr });
    const stdout = execFileSync("bash", ["-c", script], { env: { PATH }, encoding: "utf8" });
    expect(deliver.parseDeleteBranch(stdout)).toBe(expected);
    expect((await readFile(join(root, "log"), "utf8")).includes("api -X DELETE repos/acme/repo/git/refs/heads/feat-7")).toBe(expected === "deleted");
  });

  it("lê o resultado: apagada, mantida ou falha (uma branch que já não existe conta como apagada)", async () => {
    const { deliver } = await load();
    expect(deliver.parseDeleteBranch("__VIBEHUB_DELIVER__ branch deleted")).toBe("deleted");
    expect(deliver.parseDeleteBranch("__VIBEHUB_DELIVER__ branch kept")).toBe("kept");
    expect(deliver.parseDeleteBranch("x\n__VIBEHUB_DELIVER__ branch error delete")).toBe("failed");
    expect(deliver.parseDeleteBranch("")).toBe("failed");
  });
});

describe("buildPrStateScript / parsePrState", () => {
  it("lê o estado e o head do PR pela URL, com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildPrStateScript("vibehub-runner", TOKEN, PR);
    expect(script).toContain(`gh pr view '${PR}' --json state,headRefOid,mergeable`);
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    const sha = "b".repeat(40);
    expect(deliver.parsePrState(`__VIBEHUB_DELIVER__ prstate MERGED ${sha} UNKNOWN`)).toEqual({ ok: true, state: "MERGED", headSha: sha, mergeable: "UNKNOWN" });
    expect(deliver.parsePrState(`__VIBEHUB_DELIVER__ prstate OPEN ${sha.toUpperCase()} MERGEABLE`)).toEqual({ ok: true, state: "OPEN", headSha: sha, mergeable: "MERGEABLE" });
    expect(deliver.parsePrState(`__VIBEHUB_DELIVER__ prstate OPEN ${sha} CONFLICTING`)).toEqual({ ok: true, state: "OPEN", headSha: sha, mergeable: "CONFLICTING" });
    expect(deliver.parsePrState("denied\n__VIBEHUB_DELIVER__ error view")).toMatchObject({ ok: false, stage: "view" });
  });
});

describe("buildPrDiffScript / parsePrDiff / readPrDiffUnchanged: o diff líquido do PR em dois commits", () => {
  const FROM = "a".repeat(40);
  const TO = "b".repeat(40);
  const DIGEST = "1".repeat(64);
  const OTHER_DIGEST = "2".repeat(64);
  const PR_COMMIT = { sha: "c".repeat(40), parents: 1 };
  const BASE_MERGE = { sha: "d".repeat(40), parents: 2 };
  const AUTHOR_COMMIT = { sha: "e".repeat(40), parents: 1 };
  type Side = { digest?: string; unknown?: boolean; commits?: { sha: string; parents: number }[]; files?: string[] };
  const sideLine = (name: string, side: Side) => {
    const listed = { unknown: side.unknown ?? false, commits: side.commits ?? [], files: side.files ?? [] };
    return `__VIBEHUB_DELIVER__ prside ${name} ${side.digest ?? DIGEST} ${Buffer.from(JSON.stringify(listed)).toString("base64")}`;
  };
  const reviewed: Side = { commits: [PR_COMMIT], files: ["src/auth.ts"] };
  const cleanMerge: Side = { commits: [PR_COMMIT, BASE_MERGE], files: ["src/auth.ts"] };
  const baseOnlyStep: Side = { commits: [BASE_MERGE], files: ["src/billing.ts"] };
  const stdoutOf = (from: Side, to: Side, step: Side) => [sideLine("from", from), sideLine("to", to), sideLine("step", step)].join("\n");

  const digestOf = (jq: string, files: object[]) => {
    const compare = JSON.stringify({ total_commits: 1, commits: [{ sha: "a", parents: [{}] }], files });
    const out = execFileSync("jq", ["-r", jq], { input: compare, encoding: "utf8" });
    return createHash("sha256").update(out.split("\n").slice(1).join("\n")).digest("hex");
  };

  it.each([
    ["binário sem patch com outro blob", { filename: "b.png", status: "modified", sha: "s1" }, { filename: "b.png", status: "modified", sha: "s2" }],
    ["arquivo com patch com outra linha +", { filename: "a.ts", status: "modified", sha: "s1", patch: "@@ -1 +1 @@\n-x\n+y" },
      { filename: "a.ts", status: "modified", sha: "s2", patch: "@@ -1 +1 @@\n-x\n+z" }],
    ["renomeado de outro arquivo", { filename: "b.ts", previous_filename: "a.ts", status: "renamed", sha: "s1" },
      { filename: "b.ts", previous_filename: "c.ts", status: "renamed", sha: "s1" }],
  ])("o digest do lado do PR muda quando muda o arquivo: %s", async (_case, before, after) => {
    const { deliver } = await load();
    expect(digestOf(deliver.PR_SIDE_JQ, [before])).not.toBe(digestOf(deliver.PR_SIDE_JQ, [after]));
  });

  it("o digest ignora o contexto do patch: as mesmas linhas +/- em outro ponto do arquivo dão o mesmo digest", async () => {
    const { deliver } = await load();
    const file = (patch: string) => ({ filename: "a.ts", status: "modified", sha: "s", patch });
    expect(digestOf(deliver.PR_SIDE_JQ, [file("@@ -1 +1 @@\n ctx1\n-x\n+y")]))
      .toBe(digestOf(deliver.PR_SIDE_JQ, [file("@@ -9 +9 @@\n ctx2\n-x\n+y")]));
  });

  it("lê base...commit dos dois commits e o passo revisado...head pela API do GitHub, com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildPrDiffScript("vibehub-runner", TOKEN, PR, "main", FROM, TO);
    expect(script).toContain(`pr_side from 'repos/acme/repo/compare/main...${FROM}'`);
    expect(script).toContain(`pr_side to 'repos/acme/repo/compare/main...${TO}'`);
    expect(script).toContain(`pr_side step 'repos/acme/repo/compare/${FROM}...${TO}'`);
    for (const scriptLine of script.split("\n").filter((line) => line.startsWith("docker exec"))) expect(scriptLine).not.toContain(TOKEN);
  });

  it.each([
    ["só merges da base fora dos arquivos do PR e o mesmo diff: same", reviewed, cleanMerge, baseOnlyStep, "same"],
    ["commit comum do autor com o mesmo diff (linha trocada de lugar): changed",
      reviewed, { ...cleanMerge, commits: [PR_COMMIT, AUTHOR_COMMIT] }, { ...baseOnlyStep, commits: [AUTHOR_COMMIT] }, "changed"],
    ["merge cuja resolução mexe num arquivo do PR, mesmo com as mesmas linhas +/-: changed",
      reviewed, cleanMerge, { ...baseOnlyStep, files: ["src/billing.ts", "src/auth.ts"] }, "changed"],
    ["merge que muda o diff do PR: changed", reviewed, { ...cleanMerge, digest: OTHER_DIGEST }, baseOnlyStep, "changed"],
    ["histórico reescrito (rebase com force-push): changed", reviewed, { ...cleanMerge, commits: [AUTHOR_COMMIT, BASE_MERGE] }, baseOnlyStep, "changed"],
    ["nenhum commit novo: changed", reviewed, reviewed, { ...baseOnlyStep, commits: [] }, "changed"],
    ["PR grande demais (300 arquivos ou commits além da lista): unknown", reviewed, { ...cleanMerge, unknown: true }, baseOnlyStep, "unknown"],
  ])("%s", async (_name, from, to, step, verdict) => {
    const { deliver } = await load();
    expect(deliver.parsePrDiff(stdoutOf(from, to, step))).toBe(verdict);
  });

  it("falha da API ou lado faltando não tem veredito", async () => {
    const { deliver } = await load();
    expect(deliver.parsePrDiff("Not Found\n__VIBEHUB_DELIVER__ error compare")).toBeNull();
    expect(deliver.parsePrDiff([sideLine("from", reviewed), sideLine("to", cleanMerge)].join("\n"))).toBeNull();
  });

  it.each([
    ["base com aspas", "main'; rm -rf /", FROM],
    ["sha abreviado", "main", "abc1234"],
  ])("recusa entrada que não pode virar comando: %s", async (_name, base, sha) => {
    const { deliver } = await load();
    expect(() => deliver.buildPrDiffScript("vibehub-runner", TOKEN, PR, base, sha, TO)).toThrow();
  });

  it.each([
    ["diff igual: não reabre", stdoutOf(reviewed, cleanMerge, baseOnlyStep), true],
    ["diff diferente: reabre", stdoutOf(reviewed, { ...cleanMerge, digest: OTHER_DIGEST }, baseOnlyStep), false],
    ["PR grande demais: reabre", stdoutOf(reviewed, { ...cleanMerge, unknown: true }, baseOnlyStep), false],
    ["leitura que falha: reabre", "Not Found\n__VIBEHUB_DELIVER__ error compare", false],
  ])("readPrDiffUnchanged pelo runner do card — %s", async (_name, stdout, unchanged) => {
    const { deliver, card } = await makeCard();
    runScript.mockResolvedValue({ stdout, stderr: "" });
    expect(await deliver.readPrDiffUnchanged(card.id, PR, "main", FROM, TO)).toBe(unchanged);
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("readPrDiffUnchanged com o runner fora do ar reabre", async () => {
    const { deliver, card } = await makeCard();
    runScript.mockRejectedValue(new Error("runner down"));
    expect(await deliver.readPrDiffUnchanged(card.id, PR, "main", FROM, TO)).toBe(false);
  });
});

describe("reviews do PR: o Approve que o merge automático exige", () => {
  const SHA = "c".repeat(40);
  const OLD = "d".repeat(40);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");

  it("lê as reviews pela API REST, com o número e o commit de cada uma, com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildPrReviewsScript("vibehub-runner", TOKEN, PR);
    expect(script).toContain("gh api 'repos/acme/repo/pulls/7/reviews' --paginate");
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    const pages = [{ a: "albert", s: "CHANGES_REQUESTED", c: SHA.toUpperCase(), id: 6137233687 }, { a: "albert", s: "APPROVED", c: SHA, id: 6137299999 }]
      .map((review) => JSON.stringify(review)).join("\n");
    expect(deliver.parsePrReviews(`__VIBEHUB_DELIVER__ prreviews ${Buffer.from(pages).toString("base64")}`)).toEqual({
      ok: true,
      reviews: [
        { id: 6137233687, author: "albert", state: "CHANGES_REQUESTED", commit: SHA },
        { id: 6137299999, author: "albert", state: "APPROVED", commit: SHA },
      ],
    });
    expect(deliver.parsePrReviews("__VIBEHUB_DELIVER__ prreviews ")).toEqual({ ok: true, reviews: [] });
    expect(deliver.parsePrReviews("denied\n__VIBEHUB_DELIVER__ error view")).toEqual({ ok: false, stage: "view" });
    expect(deliver.parsePrReviews(`__VIBEHUB_DELIVER__ prreviews ${Buffer.from("not json").toString("base64")}`)).toEqual({ ok: false, stage: "parse" });
    expect(deliver.parsePrReviews(`__VIBEHUB_DELIVER__ prreviews ${enc({ a: "albert", s: "APPROVED", c: SHA })}`)).toEqual({ ok: false, stage: "parse" });
    expect(deliver.parsePrReviews("")).toEqual({ ok: false, stage: "unknown" });
  });

  it("URL que não é de PR do GitHub é recusada antes do shell", async () => {
    const { deliver } = await load();
    expect(() => deliver.buildPrReviewsScript("vibehub-runner", TOKEN, "https://example.com/x';rm -rf /")).toThrow(/PR/);
  });

  it("aprovado = APPROVED no commit revisado e nenhum changes requested de pé", async () => {
    const { deliver } = await load();
    const r = (author: string, state: string, commit = SHA) => ({ author, state, commit });
    // the real case of f9: round 1 requested changes and the Approve failed — only the CHANGES_REQUESTED exists
    expect(deliver.prApprovedAt([r("albert", "CHANGES_REQUESTED", OLD), r("albert", "COMMENTED")], SHA)).toBe(false);
    expect(deliver.prApprovedAt([], SHA)).toBe(false);
    // requested changes and then approved the reviewed commit: approved (a comment afterwards does not change the verdict)
    expect(deliver.prApprovedAt([r("albert", "CHANGES_REQUESTED", OLD), r("albert", "APPROVED"), r("albert", "COMMENTED")], SHA)).toBe(true);
    // An Approve of ANOTHER commit does not approve the reviewed code
    expect(deliver.prApprovedAt([r("albert", "APPROVED", OLD)], SHA)).toBe(false);
    // another person with changes requested still standing holds it
    expect(deliver.prApprovedAt([r("albert", "APPROVED"), r("mussa", "CHANGES_REQUESTED")], SHA)).toBe(false);
    // approved and then requested changes: the verdict that counts is the last one
    expect(deliver.prApprovedAt([r("albert", "APPROVED"), r("albert", "CHANGES_REQUESTED")], SHA)).toBe(false);
    // a dismissed Approve (DISMISSED) does not count
    expect(deliver.prApprovedAt([r("albert", "APPROVED"), r("albert", "DISMISSED")], SHA)).toBe(false);
    expect(deliver.prApprovedAt([r("albert", "APPROVED")], "")).toBe(false);
  });
});

describe("buildPrInfoScript / parsePrInfo (anexar um PR ao card)", () => {
  const info = {
    number: 599, url: "https://github.com/acme/widgets/pull/599", headRefName: "feat/aviso", baseRefName: "dev",
    author: { login: "albert-gh" }, state: "OPEN", title: "Aviso não saiu", isCrossRepository: false,
  };
  const out = (o: unknown) => `__VIBEHUB_DELIVER__ prinfo ${Buffer.from(JSON.stringify(o)).toString("base64")}`;

  it("lê o PR pelo número ou pela URL, com o token do stdin; referência fora do formato é recusada antes do shell", async () => {
    const { deliver } = await load();
    const byNumber = deliver.buildPrInfoScript("vibehub-runner", TOKEN, "/work/x", 599);
    expect(byNumber).toContain("gh pr view '599' --json number,url,headRefName,baseRefName,author,state,title,isCrossRepository");
    for (const line of byNumber.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    expect(deliver.buildPrInfoScript("vibehub-runner", TOKEN, "/work/x", PR)).toContain(`gh pr view '${PR}'`);
    expect(() => deliver.buildPrInfoScript("vibehub-runner", TOKEN, "/work/x", "1;rm -rf /")).toThrow(/PR/);
    expect(() => deliver.buildPrInfoScript("vibehub-runner", TOKEN, "/work/x", 0)).toThrow(/PR/);
  });

  it("devolve o PR como o card guarda: branch, base, autor, título, estado e se é de fork", async () => {
    const { deliver } = await load();
    expect(deliver.parsePrInfo(`noise\n${out(info)}`)).toEqual({
      ok: true,
      pr: { number: 599, url: info.url, branch: "feat/aviso", base: "dev", author: "albert-gh", title: "Aviso não saiu", state: "OPEN", fork: false },
    });
    expect(deliver.parsePrInfo(out({ ...info, state: "MERGED", isCrossRepository: true, author: null }))).toMatchObject({
      ok: true, pr: { state: "MERGED", fork: true, author: undefined },
    });
  });

  it("falha do gh, JSON quebrado ou sem os campos viram erro com o estágio", async () => {
    const { deliver } = await load();
    expect(deliver.parsePrInfo("no pull requests found\n__VIBEHUB_DELIVER__ error view")).toMatchObject({ ok: false, stage: "view" });
    expect(deliver.parsePrInfo("__VIBEHUB_DELIVER__ prinfo !!!")).toMatchObject({ ok: false, stage: "parse" });
    expect(deliver.parsePrInfo(out({ number: 1 }))).toMatchObject({ ok: false, stage: "parse" });
    expect(deliver.parsePrInfo("")).toMatchObject({ ok: false, stage: "unknown" });
  });
});

describe("gateAtCommit (a verificação do merge da revisão e da análise, no commit aprovado)", () => {
  const SHA = "a".repeat(40);

  it("roda a verificação presa ao sha aprovado e com a base do PR", async () => {
    const { deliver, card } = await makeCard();
    wire();
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({ passed: true });
    const verifyScript = scripts().find((s) => s.includes("__VIBEHUB_VERIFY__")) ?? "";
    expect(verifyScript).toContain(`= '${SHA}' ]`);
    expect(verifyScript).toContain("-- 'origin/dev'");
  });

  it("repo sem verify:changed: vermelho marcado, sem rodar nada", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_MISSING });
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({ passed: false, noVerifyScript: true });
  });

  it("runner fora do ar: a verificação não rodou, marcada assim, não é vermelho de código", async () => {
    const { deliver, card } = await makeCard();
    runScript.mockRejectedValue(new Error("Error: No such container: vibehub-runner"));
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({ passed: false, notRun: true });
  });

  it("vermelho de verdade não é marcado como verificação que não rodou", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    const gate = await deliver.gateAtCommit(card.id, PR, SHA, "dev");
    expect(gate).toMatchObject({ passed: false });
    expect(gate.notRun).toBeUndefined();
  });

  it("um pedido novo depois de um vermelho roda de novo (o \"Tentar de novo\")", async () => {
    const { deliver, card } = await makeCard();
    wire({ verify: VERIFY_RED });
    await deliver.gateAtCommit(card.id, PR, SHA, "dev");
    wire();
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({ passed: true });
  });

  it("sha que não é completo é recusado antes de qualquer script", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await expect(deliver.gateAtCommit(card.id, PR, "abc1234", "dev")).rejects.toThrow(/sha/);
    expect(runScript).not.toHaveBeenCalled();
  });

  it("revisão aprovada sem repasse ao autor: o card de correção que nunca abriu ganha a worktree antes da verificação", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wire({ worktreeMissing: true });
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({ passed: true });
    const provisionIndex = scripts().findIndex((script) => script.includes("worktree add"));
    expect(provisionIndex).toBeGreaterThan(-1);
    expect(provisionIndex).toBeLessThan(scripts().findIndex((script) => script.includes("__VIBEHUB_VERIFY__")));
  });

  it("o Claude que o provisionamento sobe no card que nunca abriu é encerrado: só a worktree fica", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wire({ worktreeMissing: true });
    await deliver.gateAtCommit(card.id, PR, SHA, "dev");
    const provisionIndex = scripts().findIndex((script) => script.includes("worktree add"));
    const killIndex = scripts().findIndex((script) => script.includes(`tmux kill-session -t '${card.tmuxSession}'`));
    expect(killIndex).toBeGreaterThan(provisionIndex);
    expect(killIndex).toBeLessThan(scripts().findIndex((script) => script.includes("__VIBEHUB_VERIFY__")));
  });

  it("provisionamento que falha chega a quem pediu a verificação, com o motivo, e nada é verificado", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wire({ worktreeMissing: true });
    const wired = runScript.getMockImplementation()!;
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("worktree add")) throw new Error("fatal: could not read Username for 'https://github.com'");
      return await wired(script);
    });
    expect(await deliver.gateAtCommit(card.id, PR, SHA, "dev")).toMatchObject({
      passed: false, notRun: true, output: expect.stringContaining("could not read Username"),
    });
    expect(scripts().some((script) => script.includes("__VIBEHUB_VERIFY__"))).toBe(false);
  });

  it("card com a worktree no lugar: só a sondagem, nada é provisionado", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wire();
    await deliver.gateAtCommit(card.id, PR, SHA, "dev");
    expect(scripts().some((script) => script.includes("VIBEHUB_WS_PROBE"))).toBe(true);
    expect(scripts().some((script) => script.includes("worktree add"))).toBe(false);
  });
});

describe("botão de merge da revisão num card de correção que nunca abriu", () => {
  it("o só-merge provisiona a worktree antes de procurar o PR e verificar", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wire({ worktreeMissing: true });
    await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA });
    const provisionIndex = scripts().findIndex((script) => script.includes("worktree add"));
    expect(provisionIndex).toBeGreaterThan(-1);
    expect(provisionIndex).toBeLessThan(scripts().findIndex((script) => script.includes("gh pr list")));
  });
});

describe("buildPrPeopleScript / parsePrPeople (assignee e reviewer do PR)", () => {
  it("marca o assignee e pede o reviewer em chamadas separadas, com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildPrPeopleScript("vibehub-runner", TOKEN, PR, { assignee: "wellesley-mussolini", reviewer: "albert-gh" });
    expect(script).toContain(`gh pr edit '${PR}' --add-assignee 'wellesley-mussolini'`);
    expect(script).toContain(`gh pr edit '${PR}' --add-reviewer 'albert-gh'`);
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    // a single one, when only one is known
    const onlyReviewer = deliver.buildPrPeopleScript("vibehub-runner", TOKEN, PR, { reviewer: "albert-gh" });
    expect(onlyReviewer).not.toContain("--add-assignee");
    // a login with a character outside GitHub's pattern is refused before it becomes shell
    expect(() => deliver.buildPrPeopleScript("vibehub-runner", TOKEN, PR, { reviewer: "a b;rm" })).toThrow(/login/);
  });

  it("lê o resultado de cada um", async () => {
    const { deliver } = await load();
    expect(deliver.parsePrPeople("__VIBEHUB_DELIVER__ people assignee ok\nnope\n__VIBEHUB_DELIVER__ people reviewer error"))
      .toEqual({ assignee: "ok", reviewer: "failed" });
    expect(deliver.parsePrPeople("")).toEqual({});
  });
});

type Deliver = typeof import("./deliver.js");

describe("leituras e marcações do PR pela URL num card que ainda não abriu (sem worktree)", { timeout: 30_000 }, () => {
  const REVIEWED = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const PR_COMMIT = { sha: "c".repeat(40), parents: 1 };
  const BASE_MERGE = { sha: "e".repeat(40), parents: 2 };
  const side = (commits: object[], files: string[]) => JSON.stringify({ unknown: false, commits, files });

  async function cardWithoutWorktreeAndFakeGh() {
    const made = await makeCard();
    const { PATH } = await writeFakeGhLoggingTo("vibehub-pr-by-url-", [
      `  "pr view ${PR} --json state,headRefOid,mergeable"*) echo "OPEN ${HEAD} MERGEABLE" ;;`,
      `  "api repos/acme/repo/pulls/7/reviews --paginate"*) ;;`,
      `  "pr edit ${PR} --add-assignee"*) ;;`,
      `  "repo view acme/repo"*) echo main ;;`,
      `  "pr list --repo acme/repo"*) echo 0 ;;`,
      `  "api -X DELETE repos/acme/repo/git/refs/heads/"*) ;;`,
      `  "api repos/acme/repo/compare/main...${REVIEWED} "*) echo '${side([PR_COMMIT], ["src/auth.ts"])}' ;;`,
      `  "api repos/acme/repo/compare/main...${HEAD} "*) echo '${side([PR_COMMIT, BASE_MERGE], ["src/auth.ts"])}' ;;`,
      `  "api repos/acme/repo/compare/${REVIEWED}...${HEAD} "*) echo '${side([BASE_MERGE], ["src/billing.ts"])}' ;;`,
      "  *) echo \"gh falso não conhece: $*\"; exit 1 ;;",
    ]);
    runScript.mockImplementation(async (script: string) => ({
      stdout: execFileSync("bash", ["-c", script], { env: { PATH }, encoding: "utf8" }),
      stderr: "",
    }));
    return made;
  }

  it("lê o estado do PR pela URL num card cuja worktree não existe", async () => {
    const { deliver, card } = await cardWithoutWorktreeAndFakeGh();
    expect(await deliver.readPrState(card.id, PR)).toEqual({ state: "OPEN", headSha: HEAD, mergeable: "MERGEABLE" });
  });

  it.each([
    ["marca o assignee do PR", (deliver: Deliver, cardId: string) => deliver.setPrPeople(cardId, PR, { assignee: "wellesley-mussolini" }), { assignee: "ok" }],
    ["lê as reviews do PR", (deliver: Deliver, cardId: string) => deliver.readPrApproval(cardId, PR, HEAD), false],
    ["compara o diff do PR entre dois commits", (deliver: Deliver, cardId: string) => deliver.readPrDiffUnchanged(cardId, PR, "main", REVIEWED, HEAD), true],
    ["apaga a branch do PR mergeado", (deliver: Deliver, cardId: string) => deliver.deliverService.deleteMergedBranch(cardId, PR, "card/the-fix-ab12", { keepTargetOfOpenPr: false }), "deleted"],
  ])("%s mesmo sem a worktree do card", async (_what, run, expected) => {
    const { deliver, card } = await cardWithoutWorktreeAndFakeGh();
    expect(await run(deliver, card.id)).toEqual(expected);
  });
});

describe("deliver com revisão de PR ativa no card", () => {
  async function withActiveReview(phase: "reviewing" | "fixing" | "ready" | "merged" | "cancelled" = "reviewing") {
    const made = await makeCard();
    const store = await import("../review/store.js");
    const now = Date.now();
    await store.insertReview({
      id: "rev-1", cardId: made.card.id, projectId: made.project.id, prNumber: 7, prUrl: PR, prBranch: "card/x", base: "dev",
      reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
      round: 1, phase, findings: [], log: [], nudges: 0, createdAt: now, updatedAt: now,
    });
    return made;
  }

  const pushRan = () => scripts().some((s) => s.includes("git push --force-with-lease"));

  it("deliver autorizado com revisão ativa empurra e roda o gate, mas o merge é recusado (o merge é da revisão)", async () => {
    const { deliver, card } = await withActiveReview("ready");
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "review_active", branch: "dev", prUrl: PR });
    expect(pushRan()).toBe(true);
    expect(mergeRan()).toBe(false);
  });

  it("card de análise: empurra o HEAD na branch da PR e grava o PR com a branch dela", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wire();
    const out = await deliver.deliver(analysis.id, { branch: "dev", pushOnly: true });
    expect(out).toMatchObject({ reason: "pushed", prUrl: PR, cardBranch: "feat-7" });
    expect(scripts().some((s) => s.includes("git push origin 'HEAD:refs/heads/feat-7'"))).toBe(true);
    expect((await registry.getCard(analysis.id))?.prs?.[0]).toMatchObject({ number: 7, branch: "feat-7" });
  });

  it("card de análise com authorized mergeia a PR pelo caminho de um card comum: merge commit preso ao commit do gate", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wire();
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, branch: "dev", cardBranch: "feat-7" });
    const merge = scripts().find((s) => s.includes("gh pr merge"))!;
    expect(merge).toContain(`--merge --match-head-commit '${HEAD_SHA}'`);
    expect(merge).not.toContain("--squash");
  });

  it("card de análise sem authorized não mergeia, e a recusa diz que faltou a ordem de merge", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wire();
    const out = await deliver.deliver(analysis.id, { branch: "dev" });
    expect(out).toMatchObject({ merged: false, reason: "unauthorized", prUrl: PR });
    expect(out.output).toContain("authorized: true");
    expect(mergeRan()).toBe(false);
  });

  it("card de análise numa PR em revisão no card do autor: o merge autorizado é recusado com review_active", async () => {
    const { deliver, registry, project } = await withActiveReview("ready");
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "card/x", title: "Análise PR #7" });
    wire();
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "review_active", prUrl: PR });
    expect(out.output).toContain("#7");
    expect(mergeRan()).toBe(false);
  });

  it("card de análise não mergeia a PR de um card bloqueado: a trava do dono vence a ordem dada na análise", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.updateCard(card.id, { base: "dev", locked: true });
    await registry.recordCardPr(card.id, { number: 7, url: PR, base: "dev", branch: "card/x" });
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "card/x", title: "Análise PR #7" });
    wire();
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true, prUrl: PR });
    expect(out.output).toContain("bloqueado");
    expect(mergeRan()).toBe(false);
  });

  it("caso real (PR #649): o botão da análise mergeia em só-merge, sem push, achando a PR pela branch dela e preso ao commit analisado", async () => {
    const { deliver, registry, project } = await makeCard();
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" });
    wireMergeOnly(HEAD_SHA);
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA, gatePassed: true });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, cardBranch: "feat-7" });
    expect(pushRan()).toBe(false);
    expect(scripts().find((s) => s.includes("gh pr list"))).toContain("--head 'feat-7'");
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--merge --match-head-commit '${HEAD_SHA}'`);
  });

  it("o só-merge da análise numa PR em revisão no card do autor é recusado com review_active, como o merge autorizado", async () => {
    const { deliver, registry, project } = await withActiveReview("ready");
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "card/x", title: "Análise PR #7" });
    wireMergeOnly(HEAD_SHA);
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA, gatePassed: true });
    expect(out).toMatchObject({ merged: false, reason: "review_active", prUrl: PR });
    expect(mergeRan()).toBe(false);
  });

  it("o só-merge da análise não mergeia a PR de um card bloqueado", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.updateCard(card.id, { base: "dev", locked: true });
    await registry.recordCardPr(card.id, { number: 7, url: PR, base: "dev", branch: "card/x" });
    const analysis = await registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "card/x", title: "Análise PR #7" });
    wireMergeOnly(HEAD_SHA);
    const out = await deliver.deliver(analysis.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: HEAD_SHA, gatePassed: true });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true });
    expect(mergeRan()).toBe(false);
  });

  it("pushOnly: empurra e acha o PR, sem gate e sem merge, mesmo autorizado", async () => {
    const { deliver, registry, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", pushOnly: true, authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "pushed", prUrl: PR, branch: "dev" });
    expect(pushRan()).toBe(true);
    expect(scripts().some((s) => s.includes("__VIBEHUB_VERIFY__"))).toBe(false);
    expect(mergeRan()).toBe(false);
    // the PR is recorded on the card, as in every delivery
    expect((await registry.getCard(card.id))?.prs?.[0]).toMatchObject({ number: 7, base: "dev" });
  });

  it("revisão iniciada durante a verificação barra o merge autorizado", async () => {
    const { deliver, project, card } = await makeCard();
    const store = await import("../review/store.js");
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("gh pr merge")) return { stdout: "__VIBEHUB_DELIVER__ merged\n", stderr: "" };
      if (script.includes("__VIBEHUB_VERIFY__")) {
        const now = Date.now();
        await store.insertReview({
          id: "rev-late", cardId: card.id, projectId: project.id, prNumber: 7, prUrl: PR, prBranch: "card/x", base: "dev",
          reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
          round: 1, phase: "reviewing", findings: [], log: [], nudges: 0, createdAt: now, updatedAt: now,
        });
        return { stdout: VERIFY_GREEN, stderr: "" };
      }
      if (script.includes("git push --force-with-lease")) return { stdout: `__VIBEHUB_DELIVER__ pr ${PR}`, stderr: "" };
      if (script.includes("rev-parse HEAD")) return { stdout: `${HEAD_SHA}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "review_active", prUrl: PR });
    expect(mergeRan()).toBe(false);
  });

  it("sem autorização o autor segue empurrando e atualizando o PR durante a revisão", async () => {
    const { deliver, card } = await withActiveReview("fixing");
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev" });
    expect(out).toMatchObject({ merged: false, reason: "unauthorized", prUrl: PR });
    expect(scripts().some((s) => s.includes("git push --force-with-lease"))).toBe(true);
  });

  it("revisão encerrada (mergeada ou cancelada) não segura o deliver autorizado", async () => {
    for (const phase of ["merged", "cancelled"] as const) {
      const { deliver, card } = await withActiveReview(phase);
      runScript.mockClear();
      wire();
      expect(await deliver.deliver(card.id, { branch: "dev", authorized: true })).toMatchObject({ merged: true, reason: "merged" });
      await rm(dir, { recursive: true, force: true });
      dir = await mkdtemp(join(tmpdir(), "vibehub-deliver-"));
    }
  });
});

/* ------------------------------------------------------------- PR documentation */

/** A description with every section of the standard (prDocs.PR_SECTIONS). */
const DOC_BODY = [
  "## Contexto", "c", "## Problema identificado", "p", "## Objetivo", "o", "## Solução implementada", "s",
  "## Detalhamento técnico", "d", "## Comportamento esperado", "e", "## Impactos", "i",
  "## Testes e validações", "t", "## Pontos de atenção", "a", "## Conformidade com o AGENTS.md", "r",
].join("\n");
const DOCS = { title: "feat: PR documentado", body: DOC_BODY };

describe("entrega de um card cujo trabalho já está todo na base (git de verdade, gh falso)", () => {
  const MERGED_REMOTELY = "git --git-dir=remote.git update-ref refs/heads/main refs/heads/card/x";
  const BRANCH_DELETED_REMOTELY = "git --git-dir=remote.git update-ref -d refs/heads/card/x";

  async function createPushedCard() {
    const { deliver } = await load();
    const { root, sh, commit } = await createGitSandbox("vibehub-nothing-to-deliver-");
    const fakeGh = await writeFakeGhLoggingTo("vibehub-nothing-to-deliver-gh-", [
      '  "pr list"*) ;;',
      `  "pr create"*) echo "${PR}" ;;`,
    ]);
    sh(`git init -q --bare remote.git && git clone -q remote.git repo 2>/dev/null && cd repo && ${commit("base")} && git push -q origin HEAD:main`);
    sh(`cd repo && git checkout -q -b card/x && ${commit("work")} && git push -q origin card/x`);
    const deliverCardBranch = (target: string, opts: { pushHeadOnto?: boolean } = {}) => execFileSync(
      "bash",
      ["-c", deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, join(root, "repo"), "card/x", target, DOCS, opts)],
      { env: { ...ISOLATED_GIT_CONFIG, PATH: fakeGh.PATH }, encoding: "utf8" },
    );
    const remoteCardBranch = () => sh("git --git-dir=remote.git rev-parse --verify -q refs/heads/card/x || true").trim();
    return { sh, commit, deliverCardBranch, remoteCardBranch, ghWasCalled: () => existsSync(join(fakeGh.root, "log")) };
  }

  it("PR mergeado e branch apagada no GitHub: para sem recriar a branch nem pedir PR ao GitHub", async () => {
    const card = await createPushedCard();
    card.sh(`${MERGED_REMOTELY} && ${BRANCH_DELETED_REMOTELY}`);
    const stdout = card.deliverCardBranch("main");
    expect(stdout).toContain("__VIBEHUB_DELIVER__ error nothing_to_deliver");
    expect(stdout).toContain("refs/heads/card/x não tem commit que origin/main já não tenha");
    expect(stdout).toContain("em outra branch");
    expect(card.remoteCardBranch()).toBe("");
    expect(card.ghWasCalled()).toBe(false);
  });

  it("card de análise com a PR já mergeada: para pelo HEAD dele, mesmo com a branch da PR ainda no GitHub", async () => {
    const card = await createPushedCard();
    card.sh(`${MERGED_REMOTELY} && cd repo && git checkout -q -b analysis/a && git branch -q -D card/x`);
    expect(card.deliverCardBranch("main", { pushHeadOnto: true })).toContain("__VIBEHUB_DELIVER__ error nothing_to_deliver");
    expect(card.ghWasCalled()).toBe(false);
  });

  it("commit novo depois do merge: a branch sobe de novo e o PR abre", async () => {
    const card = await createPushedCard();
    card.sh(`${MERGED_REMOTELY} && ${BRANCH_DELETED_REMOTELY} && cd repo && ${card.commit("more")}`);
    expect(card.deliverCardBranch("main")).toContain(`__VIBEHUB_DELIVER__ pr ${PR}`);
    expect(card.remoteCardBranch()).toBe(card.sh("git -C repo rev-parse card/x").trim());
  });

  it("base que não existe no GitHub: para à vista antes do push", async () => {
    const card = await createPushedCard();
    card.sh(BRANCH_DELETED_REMOTELY);
    expect(card.deliverCardBranch("nope")).toContain("__VIBEHUB_DELIVER__ error base_check");
    expect(card.remoteCardBranch()).toBe("");
  });
});

describe("buildPushAndPrScript executado de verdade (gh e git falsos): PR novo só abre documentado", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /** Runs the script's runner-side body (what `docker exec … bash -s` receives) with fake gh/git on PATH. */
  type FakeGhAnswers = { existing?: string; editResult?: string; listFailure?: string; listWarning?: string };

  async function run(docs: Parameters<typeof import("./deliver.js").deliverService.buildPushAndPrScript>[6], fakeGh: FakeGhAnswers = {}) {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-prdocs-"));
    roots.push(root);
    const bin = join(root, "bin");
    const fake = (name: string, body: string) =>
      execFileSync("bash", ["-c", `mkdir -p '${bin}' && cat > '${bin}/${name}' && chmod +x '${bin}/${name}'`], { input: body });
    fake("git", '#!/bin/bash\necho "git $*" >> "$ROOT/log"\nexit 0\n');
    fake("gh", [
      "#!/bin/bash",
      'echo "gh $1 $2" >> "$ROOT/log"',
      'case "$1 $2" in',
      '  "pr list") [ -n "$LIST_FAILURE" ] && { echo "$LIST_FAILURE" >&2; exit 1; }',
      '    [ -n "$LIST_WARNING" ] && echo "$LIST_WARNING" >&2',
      '    [ -n "$EXISTING" ] && echo "$EXISTING"; exit 0 ;;',
      '  "pr edit") [ -n "$EDIT_RESULT" ] && { echo "no permission"; $EDIT_RESULT; } ;;&',
      '  "pr create"|"pr edit")',
      '    while [ $# -gt 0 ]; do case "$1" in',
      '      --title) printf "%s" "$2" > "$ROOT/title"; shift ;;',
      '      --body-file) cp "$2" "$ROOT/body"; shift ;;',
      '    esac; shift; done',
      '    echo "https://github.com/acme/repo/pull/9"; exit 0 ;;',
      "esac",
    ].join("\n"));
    const script = deliver.deliverService.buildPushAndPrScript("vibehub-runner", TOKEN, root, "card/x", "dev", docs);
    const lines = script.split("\n");
    const inner = lines.slice(lines.findIndex((l) => l.startsWith("docker exec")) + 1, -1).join("\n");
    const env = { PATH: `${bin}:${process.env.PATH}`, ROOT: root,
      EXISTING: fakeGh.existing ?? "",
      EDIT_RESULT: fakeGh.editResult ?? "",
      LIST_FAILURE: fakeGh.listFailure ?? "",
      LIST_WARNING: fakeGh.listWarning ?? "",
    };
    const stdout = execFileSync("bash", ["-s"], { input: inner, env, encoding: "utf8" });
    const read = (f: string) => execFileSync("bash", ["-c", `cat '${join(root, f)}' 2>/dev/null || true`], { encoding: "utf8" });
    return { stdout, log: read("log"), title: read("title"), body: read("body"), script };
  }

  it("sem documentação e sem PR aberto: empurra, mas NÃO abre o PR (undocumented)", async () => {
    const r = await run({});
    expect(r.log).toContain("git push");
    expect(r.log).not.toContain("gh pr create");
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ error undocumented");
  });

  it("PR novo com título e descrição, sem comentários no diff: abre o PR", async () => {
    const r = await run(DOCS);
    expect(r.log).toContain("gh pr create");
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ pr https://github.com/acme/repo/pull/9");
  });

  it("título e corpo chegam ao gh exatamente como a IA escreveu — aspas, $(…), crases e a linha do heredoc não escapam", async () => {
    const body = `${DOC_BODY}\nVIBEHUB_DELIVER\nit's \`rm -rf /\` and $(echo pwned) "quoted" ação`;
    const title = `fix: it's "$(echo pwned)" \`x\``;
    const r = await run({ title, body });
    expect(r.log).toContain("gh pr create");
    expect(r.title).toBe(title);
    expect(r.body).toBe(body);
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ pr https://github.com/acme/repo/pull/9");
    // the text travels base64-encoded: none of it is in the script as shell source
    expect(r.script).not.toContain("echo pwned");
  });

  it("PR já aberto: reaproveita; com título/corpo novos ele é reescrito (gh pr edit)", async () => {
    const r = await run(DOCS, { existing: PR });
    expect(r.log).not.toContain("gh pr create");
    expect(r.log).toContain("gh pr edit");
    expect(r.body).toBe(DOC_BODY);
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}`);
  });

  it("gh pr edit falhou: o marcador do erro leva a URL do PR que está aberto", async () => {
    const r = await run(DOCS, { existing: PR, editResult: "exit 1" });
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ error edit ${PR}`);
    expect(r.stdout).toContain("no permission");
  });

  it("a busca do PR aberto falhou no GitHub: a entrega para com o erro da busca, sem tentar criar outro PR", async () => {
    const r = await run(DOCS, {
      existing: PR, listFailure: "GraphQL: Something went wrong while executing your query",
    });
    expect(r.log).not.toMatch(/gh pr (create|edit)/);
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ error list");
    expect(r.stdout).toContain("GraphQL: Something went wrong while executing your query");
  });

  it("PR já aberto e nada de texto novo: reaproveitado sem tocar (a revisão empurra correção assim)", async () => {
    const r = await run({}, { existing: PR });
    expect(r.log).not.toMatch(/gh pr (create|edit)/);
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}`);
  });

  it("aviso do gh numa busca que deu certo não entra na URL do PR", async () => {
    const { deliver } = await load();
    const r = await run({}, { existing: PR, listWarning: "warning: a new release of gh is available" });
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}\n`);
    expect(deliver.parsePushAndPr(r.stdout)).toEqual({ ok: true, prUrl: PR });
  });
});

describe("deliver abre PR documentado (diretriz de PR de todo repositório)", () => {

  it("documentação inválida volta ANTES de qualquer script: nada é empurrado", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: { ...DOCS, body: "## Contexto\nsó" } });
    expect(out).toMatchObject({ merged: false, reason: "undocumented" });
    expect(out.output).toContain("Pontos de atenção");
    expect(runScript).not.toHaveBeenCalled();
  });

  it("o runner diz que não há PR e faltou documentação: undocumented, sem gate, sem merge, sem PR gravado", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: "pushed\n__VIBEHUB_DELIVER__ error undocumented" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "undocumented" });
    expect(out.output).toContain("falta title, body.");
    expect(runScript).toHaveBeenCalledOnce();
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
  });

  it("documentado: abre o PR com a descrição e segue para o gate, sem publicar nada nas linhas do diff", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    const push = scripts().find((s) => s.includes("git push --force-with-lease"))!;
    expect(push).toContain("--body-file");
    expect(scripts().some((s) => s.includes("/reviews' --input") || s.includes("/comments' --paginate"))).toBe(false);
    for (const s of scripts()) for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
  });

  it("gh pr edit falhou num PR aberto: pr_failed COM a URL, e o PR fica gravado no card", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ push: `no permission\n__VIBEHUB_DELIVER__ error edit ${PR}` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(out).toMatchObject({ merged: false, reason: "pr_failed", prUrl: PR });
    expect(out.output).toContain("no permission");
    expect((await registry.getCard(card.id))?.prs?.[0]?.number).toBe(7);
    expect(mergeRan()).toBe(false);
  });

  it("só-merge ignora documentação: não empurra, não escreve no PR", async () => {
    const { deliver, card } = await makeCard();
    const sha = "a".repeat(40);
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("gh pr merge")) return { stdout: "__VIBEHUB_DELIVER__ merged\n", stderr: "" };
      if (script.includes("__VIBEHUB_VERIFY__")) return { stdout: VERIFY_GREEN, stderr: "" };
      if (script.includes("gh pr list")) return { stdout: `__VIBEHUB_DELIVER__ head ${PR} ${sha}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: sha, docs: { body: "x" } });
    expect(out).toMatchObject({ merged: true });
    const deliverScripts = scripts().filter((s) => !s.includes("__VIBEHUB_VERIFY__"));
    expect(deliverScripts.some((s) => s.includes("/comments' --paginate") || s.includes("--body-file"))).toBe(false);
  });
});

describe("recusa do deliver vira aviso de erro no log, que o detector de falhas captura", () => {
  async function deliverAndReadCapturedFailures(over: Parameters<typeof wire>[0], authorized: boolean) {
    const { deliver, card } = await makeCard();
    const { onLogLine } = await import("../../utils/logger.js");
    const { isPlatformFailureLogLine } = await import("../platformFailures/backendError.js");
    const loggedLines: import("../../utils/logger.js").LogLine[] = [];
    onTestFinished(onLogLine("warn", (line) => loggedLines.push(line)));
    wire(over);
    const result = await deliver.deliver(card.id, { branch: "dev", authorized, docs: DOCS });
    const capturedFailures = loggedLines.filter((line) => isPlatformFailureLogLine(line, undefined, Date.now()));
    return { result, capturedFailures };
  }

  it.each([
    ["push recusado", { push: "fatal: rejected\n__VIBEHUB_DELIVER__ error push" }, "push_failed", "fatal: rejected"],
    ["base que o GitHub não deixou ler", { push: "fatal: could not read from remote\n__VIBEHUB_DELIVER__ error base_check" }, "base_unreadable", "could not read from remote"],
    ["merge que o GitHub recusou", { merge: "GraphQL: Base branch was modified\n__VIBEHUB_DELIVER__ error merge\n" }, "merge_failed", "Base branch was modified"],
  ])("%s vira falha capturada, com o motivo e a saída", async (_case, over, reason, outputExcerpt) => {
    const { result, capturedFailures } = await deliverAndReadCapturedFailures(over, true);
    expect(result.reason).toBe(reason);
    expect(capturedFailures).toEqual([expect.objectContaining({
      message: "deliver failed", fields: expect.objectContaining({ reason, detail: expect.stringContaining(outputExcerpt) }),
    })]);
  });

  it.each([
    ["sem autorização", {}, false, "unauthorized"],
    ["gate vermelho pelo teste do próprio card", { verify: VERIFY_RED }, true, "gate"],
    ["merge feito", {}, true, "merged"],
    ["card sem commit novo em relação à base", { push: "nada a entregar\n__VIBEHUB_DELIVER__ error nothing_to_deliver" }, true, "nothing_to_deliver"],
    [
      "PR que o GitHub não criou por erro interno do GraphQL",
      { push: "Everything up-to-date\npull request create failed: GraphQL: Something went wrong while executing your query on 2026-11-25T15:47:26Z. Please include `D168:3898C2:1DEDA56:2C96A11:6B0703F1` when reporting this issue.\n__VIBEHUB_DELIVER__ error create" },
      true, "pr_failed",
    ],
    ["PR que o gh pr create não criou por HTTP 502", { push: "Everything up-to-date\nHTTP 502 (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error create" }, true, "pr_failed"],
    ["merge que o gh pr merge não fez por HTTP 502", { merge: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error merge\n" }, true, "merge_failed"],
    ...[
      "HEAD -> fix/x (fetch first)",
      "HEAD -> fix/x (non-fast-forward)",
      "card/x -> card/x (stale info)",
      "card/x -> card/x (remote ref updated since checkout)",
    ].map((rejectedRef) => [
      `push que o git recusou porque a branch no GitHub andou (${rejectedRef})`,
      { push: `To https://github.com/o/r.git\n ! [rejected]            ${rejectedRef}\nerror: failed to push some refs to 'https://github.com/o/r.git'\n__VIBEHUB_DELIVER__ error push` },
      true, "push_failed",
    ] as const),
  ])("%s não é falha da plataforma", async (_case, over, authorized, reason) => {
    const { result, capturedFailures } = await deliverAndReadCapturedFailures(over, authorized);
    expect(result.reason).toBe(reason);
    expect(capturedFailures).toEqual([]);
  });

  it.each([
    [
      "erro interno do GitHub",
      { merge: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error merge\n" },
      "deliver failed: GitHub unavailable", "merge_failed", "HTTP 502: Bad Gateway",
    ],
    [
      "push recusado porque a branch no GitHub andou",
      { push: " ! [rejected]            HEAD -> fix/x (fetch first)\n__VIBEHUB_DELIVER__ error push" },
      "deliver failed: remote branch moved", "push_failed", "(fetch first)",
    ],
  ])("%s fica no log de info com a saída, para diagnóstico", async (_case, over, message, reason, outputExcerpt) => {
    const { deliver, card } = await makeCard();
    const { onLogLine } = await import("../../utils/logger.js");
    const loggedLines: import("../../utils/logger.js").LogLine[] = [];
    onTestFinished(onLogLine("info", (line) => loggedLines.push(line)));
    wire(over);
    await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(loggedLines).toContainEqual(expect.objectContaining({
      message,
      fields: expect.objectContaining({ reason, detail: expect.stringContaining(outputExcerpt) }),
    }));
  });
});

describe("leitura do estado do PR que falhou", () => {
  async function readPrStateAndCaptureLogs(ghOutput: string) {
    const { deliver, card } = await makeCard();
    const { onLogLine } = await import("../../utils/logger.js");
    const { isPlatformFailureLogLine } = await import("../platformFailures/backendError.js");
    const loggedLines: import("../../utils/logger.js").LogLine[] = [];
    onTestFinished(onLogLine("info", (line) => loggedLines.push(line)));
    runScript.mockResolvedValueOnce({ stdout: `${ghOutput}\n__VIBEHUB_DELIVER__ error view\n`, stderr: "" });
    const prState = await deliver.readPrState(card.id, PR);
    const capturedFailures = loggedLines.filter((line) => isPlatformFailureLogLine(line, undefined, Date.now()));
    return { prState, loggedLines, capturedFailures };
  }

  it.each([
    ["sem conseguir resolver o api.github.com", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com"],
    ["com erro interno do GitHub", "HTTP 502: Bad Gateway (https://api.github.com/graphql)"],
  ])("%s não vira falha da plataforma e fica no log de info com a saída", async (_case, ghOutput) => {
    const { prState, loggedLines, capturedFailures } = await readPrStateAndCaptureLogs(ghOutput);
    expect(prState).toBeNull();
    expect(capturedFailures).toEqual([]);
    expect(loggedLines).toContainEqual(expect.objectContaining({
      message: "could not read the PR state: GitHub unavailable", fields: expect.objectContaining({ detail: expect.stringContaining(ghOutput.split("\n")[0]!) }),
    }));
  });

  it("recusa do GitHub continua virando falha da plataforma", async () => {
    const { prState, capturedFailures } = await readPrStateAndCaptureLogs("GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)");
    expect(prState).toBeNull();
    expect(capturedFailures).toEqual([expect.objectContaining({ message: "could not read the PR state" })]);
  });
});
