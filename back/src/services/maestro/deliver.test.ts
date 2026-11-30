import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";

const runScript = vi.fn(async () => ({ stdout: "", stderr: "" }));

const tokenFor = vi.fn(async () => TOKEN);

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
  vi.doMock("../github/client.js", () => ({ tokenFor, gitAuthHeaderFor: vi.fn() }));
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
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const PR = "https://github.com/acme/repo/pull/7";
/** The commit the card pushed, as the comments step reads it back. */
const HEAD_SHA = "d".repeat(40);

const NO_CHECKS = "no checks reported on the 'card/x' branch";
const CI_GREEN = '[{"name":"back","bucket":"pass"}]';
const CI_RED = '[{"name":"back","bucket":"fail"}]';

/** Wire the runner: one canned reply per phase, chosen by the script's content. */
function wire(over: { push?: string; merge?: string; ci?: string; ciHead?: string; comments?: string; review?: string } = {}) {
  const push = over.push ?? `pushed\n__VIBEHUB_DELIVER__ pr ${PR}`;
  const ciHead = over.ciHead ?? HEAD_SHA;
  const merge = over.merge ?? "Merged\n__VIBEHUB_DELIVER__ merged\n";
  runScript.mockImplementation(async (script: string) => {
    if (script.includes("/comments' --paginate")) return { stdout: over.comments ?? `__VIBEHUB_DELIVER__ prcomments ${HEAD_SHA} `, stderr: "" };
    if (script.includes("/reviews' --input")) return { stdout: over.review ?? "__VIBEHUB_DELIVER__ review ok", stderr: "" };
    if (script.includes("gh pr merge")) return { stdout: merge, stderr: "" };
    if (script.includes("gh pr checks")) return { stdout: `${over.ci ?? CI_GREEN}\n__VIBEHUB_CI__ done ${ciHead}\n`, stderr: "" };
    if (script.includes("git push ")) return { stdout: push, stderr: "" };
    return { stdout: "", stderr: "" };
  });
}

function wireMergeOnly(head: string, over: { ci?: string; merge?: string; resolve?: string } = {}) {
  runScript.mockImplementation(async (script: string) => {
    if (script.includes("gh pr merge")) return { stdout: over.merge ?? "Merged\n__VIBEHUB_DELIVER__ merged\n", stderr: "" };
    if (script.includes("gh pr checks")) return { stdout: `${over.ci ?? '[{"name":"back","bucket":"pass"}]'}\n__VIBEHUB_CI__ done\n`, stderr: "" };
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

describe("buildPushAndPrScript", () => {
  it("carries the token over stdin, NEVER in a docker exec argv line", async () => {
    const { deliver } = await load();
    const s = deliver.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/fix-1", "dev");
    const dockerLine = s.split("\n").find((l) => l.startsWith("docker exec")) ?? "";
    expect(dockerLine).toContain("docker exec -i");
    expect(dockerLine).not.toContain(TOKEN);
    // the token only ever appears in an `export` (a bash builtin — no argv), inside the heredoc body
    const tokenLines = s.split("\n").filter((l) => l.includes(TOKEN));
    expect(tokenLines.length).toBe(1);
    expect(tokenLines[0]).toContain("export GH_TOKEN=");
    // and the CARD's token file is not touched: rewriting it here raced the card's own author
    // switch and could leave the next author's commits pushing with this delivery's token
    expect(s).not.toContain("/root/.vibehub/gh/");
    // git push is force-with-lease (and if-includes: another card may have pushed onto it), and the PR targets the given branch
    expect(s).toContain("git push --force-with-lease --force-if-includes origin 'card/fix-1'");
    // never --fill: its body is the list of commits, the undocumented PR the team rule forbids
    expect(s).not.toContain("--fill");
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
    const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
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
    const lines = deliver.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/fix-1", "dev").split("\n");
    const guard = lines.findIndex((l) => l.includes("git ls-remote --exit-code origin 'refs/heads/card/fix-1'"));
    const push = lines.findIndex((l) => l.includes("git push --force-with-lease --force-if-includes origin 'card/fix-1'"));
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(push);
    expect(lines[guard]).toContain("git update-ref -d 'refs/remotes/origin/card/fix-1'");
  });
});

describe("buildPushAndPrScript de um card de análise (push na branch da PR)", () => {
  it("empurra o HEAD da branch local para a branch da PR, sem force: commit alheio na PR nunca é sobrescrito", async () => {
    const { deliver } = await load();
    const s = deliver.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "feat-7", "main", { comments: [] }, { pushHeadOnto: true });
    expect(s).toContain("git push origin 'HEAD:refs/heads/feat-7'");
    expect(s).not.toContain("--force-with-lease");
    // the PR is found by the PR's branch, the remote one
    expect(s).toContain("gh pr list --head 'feat-7' --base 'main'");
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
    const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (m: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`;
    const pushLine = (opts: { pushHeadOnto?: boolean }) =>
      deliver.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "card/x", "main", { comments: [] }, opts)
        .split("\n").find((l) => l.startsWith("if ! git push"))!.replace(/echo "[^"]*error push"/, "echo refused");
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
    const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
    const commit = (m: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`;
    sh(root, "git init -q --bare remote.git && git clone -q remote.git repo 2>/dev/null");
    const repo = join(root, "repo");
    sh(repo, `${commit("base")} && git push -q origin HEAD:main && git checkout -q -b feat-7 origin/main && ${commit("pr")} && git push -q origin feat-7`);
    sh(repo, `git checkout -q -b card/a origin/feat-7 && ${commit("fix")}`);
    // the PR was merged meanwhile and GitHub deleted its branch
    sh(root, "git --git-dir=remote.git update-ref -d refs/heads/feat-7");
    const body = deliver.buildPushAndPrScript("vibehub-runner", TOKEN, "/work/scratch/x", "feat-7", "main", { comments: [] }, { pushHeadOnto: true })
      .split("\n");
    const steps = body.filter((l) => l.includes("ls-remote") || l.startsWith("if ! git push")).join("\n");
    expect(sh(repo, `${steps}\necho continued`)).toContain("__VIBEHUB_DELIVER__ error push");
    expect(sh(root, "git --git-dir=remote.git rev-parse --verify -q refs/heads/feat-7 || echo gone").trim()).toBe("gone");
  });
});

describe("buildMergeScript", () => {
  it("merges with a merge commit, never a squash, token over stdin", async () => {
    const { deliver } = await load();
    const s = deliver.buildMergeScript("vibehub-runner", TOKEN, PR, HEAD_SHA);
    expect(s).toContain(`gh pr merge '${PR}' --merge --match-head-commit '${HEAD_SHA}'`);
    expect(s).not.toContain("--squash");
    const dockerLine = s.split("\n").find((l) => l.startsWith("docker exec")) ?? "";
    expect(dockerLine).not.toContain(TOKEN);
  });

  it("always pinned: a merge without the full sha the gate passed on is refused before any shell", async () => {
    const { deliver } = await load();
    const build = (sha: string) => deliver.buildMergeScript("vibehub-runner", TOKEN, PR, sha);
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
      const lines = deliver.buildMergeScript("vibehub-runner", TOKEN, PR, pin).split("\n");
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


describe("parseCiChecks", () => {
  it("reads the verdict of the PR's checks", async () => {
    const { deliver } = await load();
    const p = deliver.parseCiChecks;
    expect(p('[{"name":"back","bucket":"pass"},{"name":"lint","bucket":"skipping"}]\n__VIBEHUB_CI__ done')).toMatchObject({ verdict: "pass" });
    expect(p('[{"name":"back","bucket":"pass"},{"name":"front","bucket":"fail"}]')).toEqual({ verdict: "fail", output: "CI do PR vermelho: front" });
    expect(p('[{"name":"e2e","bucket":"cancel"}]').verdict).toBe("fail");
    // with the job's link, the red takes whoever reads it straight to the log that failed
    expect(p('[{"name":"back","bucket":"fail","link":"https://github.com/o/r/actions/runs/1/job/2"},{"name":"front","bucket":"pass"}]'))
      .toEqual({ verdict: "fail", output: "CI do PR vermelho: back\n  back: https://github.com/o/r/actions/runs/1/job/2" });
    expect(p('[{"name":"front","bucket":"pending"}]')).toEqual({ verdict: "pending", output: "CI do PR ainda rodando: front" });
  });
  it("only gh's own 'no checks reported' (or an empty list) is 'none' — the PR has no CI", async () => {
    const { deliver } = await load();
    expect(deliver.parseCiChecks("no checks reported on the 'x' branch\n__VIBEHUB_CI__ done").verdict).toBe("none");
    expect(deliver.parseCiChecks("[]\n__VIBEHUB_CI__ done").verdict).toBe("none");
  });
  it("an answer that is not the checks (GitHub down, rate limit, bad token, script died) is 'error', with what gh said", async () => {
    const { deliver } = await load();
    const p = deliver.parseCiChecks;
    const bad = p("HTTP 502: Bad Gateway (https://api.github.com/graphql)\n__VIBEHUB_CI__ done");
    expect(bad.verdict).toBe("error");
    expect(bad.output).toContain("HTTP 502: Bad Gateway");
    expect(p("API rate limit exceeded for user\n__VIBEHUB_CI__ done")).toMatchObject({ verdict: "error" });
    expect(p("HTTP 401: Bad credentials (https://api.github.com/graphql)\n__VIBEHUB_CI__ done").verdict).toBe("error");
    expect(p("HTTP 502 [oops\n__VIBEHUB_CI__ done").verdict).toBe("error");
    expect(p('{"message":"x"}\n__VIBEHUB_CI__ done').verdict).toBe("error");
    // the worktree was gone, or the script died before printing anything at all
    expect(p("__VIBEHUB_CI__ error\n").verdict).toBe("error");
    expect(p("").verdict).toBe("error");
    // a token in what gh printed never rides back out in the answer
    expect(p(`fatal: ${TOKEN} rejected\n__VIBEHUB_CI__ done`).output).not.toContain(TOKEN);
  });
  it("caso real: o motivo que o GitHub anotou no job que falhou (o job que a cobrança do Actions não deixou começar) sai no vermelho, debaixo do link do job", async () => {
    const { deliver } = await load();
    const link = "https://github.com/o/r/actions/runs/1/job/141906782905";
    const billing = "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
    const stdout = [
      `[{"name":"Detectar alteração de código","bucket":"fail","link":"${link}"},{"name":"front","bucket":"skipping"}]`,
      `__VIBEHUB_CI__ annotation 141906782905 ${billing}`,
      `__VIBEHUB_CI__ done ${HEAD_SHA}`,
    ].join("\n");
    expect(deliver.parseCiChecks(stdout)).toEqual({
      verdict: "fail",
      output: `CI do PR vermelho: Detectar alteração de código\n  Detectar alteração de código: ${link}\n    ${billing}`,
    });
  });
  it.each([
    ["stale", "__VIBEHUB_CI__ stale"],
    ["done de outro commit", `__VIBEHUB_CI__ done ${"e".repeat(40)}`],
  ])("anotação que imita o marcador %s não muda o veredito nem o commit do CI", async (_marker, message) => {
    const { deliver } = await load();
    const stdout = [
      '[{"name":"back","bucket":"pass"},{"name":"t","bucket":"fail","link":"https://github.com/o/r/actions/runs/1/job/2"}]',
      `__VIBEHUB_CI__ annotation 2 ${message}`,
      `__VIBEHUB_CI__ done ${HEAD_SHA}`,
    ].join("\n");
    expect(deliver.parseCiChecks(stdout)).toMatchObject({ verdict: "fail", output: expect.stringContaining(`    ${message}`) });
    expect(deliver.parseCiChecks(stdout.replace('"bucket":"fail"', '"bucket":"pass"')).headSha).toBe(HEAD_SHA);
  });
  it("o motivo longo do GitHub sai pelo começo, numa linha só", async () => {
    const { deliver } = await load();
    const reason = `The job was not started because ${"x".repeat(5000)}`;
    const stdout = `[{"name":"t","bucket":"fail","link":"https://github.com/o/r/actions/runs/1/job/2"}]\n__VIBEHUB_CI__ annotation 2 ${reason}\n`;
    const reasonLine = deliver.parseCiChecks(stdout).output.split("\n")[2] ?? "";
    expect(reasonLine.startsWith("    The job was not started because")).toBe(true);
    expect(reasonLine.length).toBeLessThan(1000);
  });
  it("cada motivo do GitHub sai debaixo do job dele, nunca do outro job vermelho", async () => {
    const { deliver } = await load();
    const backLink = "https://github.com/o/r/actions/runs/1/job/2";
    const frontLink = "https://github.com/o/r/actions/runs/1/job/12";
    const stdout = [
      `[{"name":"back","bucket":"fail","link":"${backLink}"},{"name":"front","bucket":"cancel","link":"${frontLink}"}]`,
      "__VIBEHUB_CI__ annotation 12 The operation was canceled.",
      `__VIBEHUB_CI__ done ${HEAD_SHA}`,
    ].join("\n");
    expect(deliver.parseCiChecks(stdout).output)
      .toBe(`CI do PR vermelho: back, front\n  back: ${backLink}\n  front: ${frontLink}\n    The operation was canceled.`);
  });
  it("names the commit the checks were read on", async () => {
    const { deliver } = await load();
    expect(deliver.parseCiChecks(`[{"name":"b","bucket":"pass"}]\n__VIBEHUB_CI__ done ${HEAD_SHA}\n`).headSha).toBe(HEAD_SHA);
    expect(deliver.parseCiChecks('[{"name":"b","bucket":"pass"}]\n__VIBEHUB_CI__ done \n').headSha).toBeUndefined();
  });
  it("a PR that never moved to the pushed commit is NOT read as green", async () => {
    const { deliver } = await load();
    expect(deliver.parseCiChecks("__VIBEHUB_CI__ stale\n")).toMatchObject({ verdict: "pending" });
  });
});

describe("buildCiChecksScript", () => {
  it("polls with the card's token over stdin, bounded, and waits for checks to appear only when the repo has workflows", async () => {
    const { deliver } = await load();
    const s = deliver.buildCiChecksScript("vibehub-runner", TOKEN, PR, { pushedFrom: "/work/scratch/x" });
    const dockerLine = s.split("\n").find((l) => l.startsWith("docker exec")) ?? "";
    expect(dockerLine).not.toContain(TOKEN);
    expect(s).toContain(`gh pr checks '${PR}' --json name,bucket,link`);
    expect(s).toContain(`-lt ${Math.ceil(deliver.CI_WAIT_SECONDS / deliver.CI_POLL_SECONDS)} ] || break`);
    expect(s).toContain(`[ "$WF" = 1 ] && [ "$i" -lt ${Math.ceil(deliver.CI_APPEAR_SECONDS / deliver.CI_POLL_SECONDS)} ] || break`);
    expect(s).toContain(deliver.PR_WORKFLOWS_DETECT);
    const baseReadAt = s.indexOf(`BASE=$(gh pr view '${PR}' --json baseRefName`);
    expect(baseReadAt).toBeGreaterThan(-1);
    expect(baseReadAt).toBeLessThan(s.indexOf(deliver.PR_WORKFLOWS_DETECT));
    // the commit whose checks were read comes back: the merge is pinned to it
    expect(s).toContain('echo "__VIBEHUB_CI__ done $HEAD"');
    // the checks are read only once the PR points at the pushed commit
    expect(s.indexOf(`gh pr view '${PR}' --json headRefOid`)).toBeGreaterThan(-1);
    expect(s.indexOf(`gh pr view '${PR}' --json headRefOid`)).toBeLessThan(s.indexOf("gh pr checks"));
  });

  async function runChecksBodyWithFakeGh(checks: string, annotations: string) {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-ci-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "gh"), [
      "#!/bin/bash",
      'echo "gh $*" >> "$ROOT/log"',
      'case "$1 $2" in',
      `  "pr view") case "$*" in *headRefOid*) echo "$FAKE_HEAD" ;; *) echo main ;; esac ;;`,
      `  "pr checks") [ "$#" -gt 5 ] || { printf '%s\\n' "$FAKE_CHECKS"; exit 0; }`,
      `    printf '%s\\n' "$FAKE_CHECKS" | jq -r "\${7}" ;;`,
      `  "api repos/o/r/check-runs/2/annotations") printf '%s\\n' "$FAKE_ANNOTATIONS" | jq -r "\${4}" ;;`,
      "  *) exit 1 ;;",
      "esac",
    ].join("\n"), { mode: 0o755 });
    await writeFile(join(root, "bin", "git"), "#!/bin/bash\n[ \"$1\" = rev-parse ] && echo \"$FAKE_HEAD\"; exit 0\n", { mode: 0o755 });
    const script = deliver.buildCiChecksScript("vibehub-runner", TOKEN, PR, { pushedFrom: root }, { waitForChecks: false });
    const env = { PATH: `${join(root, "bin")}:${await pathWithFakeDocker()}`, ROOT: root, FAKE_HEAD: HEAD_SHA, FAKE_CHECKS: checks, FAKE_ANNOTATIONS: annotations };
    const stdout = execFileSync("bash", ["-c", script], { env, encoding: "utf8" });
    const ghCalls = await readFile(join(root, "log"), "utf8");
    return { ghCalls, parsed: deliver.parseCiChecks(stdout) };
  }

  it("executado de verdade: só os 3 primeiros motivos de cada job vermelho entram no aviso", async () => {
    const failures = [1, 2, 3, 4].map((index) => ({ annotation_level: "failure", message: `falha ${index}` }));
    const { parsed } = await runChecksBodyWithFakeGh(
      '[{"name":"back","bucket":"fail","link":"https://github.com/o/r/actions/runs/1/job/2"}]',
      JSON.stringify(failures),
    );
    expect(parsed.output).toContain("falha 3");
    expect(parsed.output).not.toContain("falha 4");
  });

  it("executado de verdade: job que o GitHub não iniciou por cobrança sai com o motivo, não só com o nome do job", async () => {
    const link = "https://github.com/o/r/actions/runs/1/job/2";
    const { parsed } = await runChecksBodyWithFakeGh(
      `[{"name":"detect","bucket":"fail","link":"${link}"},{"name":"back","bucket":"skipping","link":"https://github.com/o/r/actions/runs/1/job/3"}]`,
      '[{"annotation_level":"warning","message":"Node 16 is deprecated"},{"annotation_level":"failure","message":"The job was not started because recent account payments have failed.\\nsecond line"}]',
    );
    expect(parsed).toEqual({
      verdict: "fail",
      output: `CI do PR vermelho: detect\n  detect: ${link}\n    The job was not started because recent account payments have failed.`,
    });
  });

  it("executado de verdade: CI verde não pede anotação nenhuma ao GitHub", async () => {
    const { ghCalls, parsed } = await runChecksBodyWithFakeGh('[{"name":"back","bucket":"pass","link":"https://github.com/o/r/actions/runs/1/job/2"}]', "[]");
    expect(parsed.verdict).toBe("pass");
    expect(ghCalls).not.toContain("annotations");
  });
});

describe("PR_WORKFLOWS_DETECT: só espera CI aparecer quando algum workflow roda em PR ou push", () => {
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const sh = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });
  const commitCommand = (message: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${message}`;
  const commitWorkflows = async (repo: string, files: Record<string, string>) => {
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    for (const [name, body] of Object.entries(files)) await writeFile(join(repo, ".github/workflows", name), body);
    sh(repo, `git add -A && ${commitCommand("wf")}`);
  };

  const detect = async (
    headFiles: Record<string, string>, baseFilesAfterBranching: Record<string, string> = {}, base = "main",
  ): Promise<string> => {
    const { deliver } = await load();
    const root = await mkdtemp(join(tmpdir(), "vibehub-wf-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    sh(root, "git init -q --bare remote.git && git clone -q remote.git card 2>/dev/null");
    const card = join(root, "card");
    sh(card, `${commitCommand("base")} && git push -q origin HEAD:refs/heads/main`);
    sh(card, "git checkout -q -b card/x");
    await commitWorkflows(card, headFiles);
    sh(root, "git clone -q -b main remote.git other 2>/dev/null");
    await commitWorkflows(join(root, "other"), baseFilesAfterBranching);
    sh(join(root, "other"), "git push -q origin main");
    return sh(card, `BASE=${base}\n${deliver.PR_WORKFLOWS_DETECT}\necho "$WF"`).trim();
  };

  it("caso real: o CI que chegou na base depois de a branch do PR nascer conta, porque o GitHub roda o workflow do merge com a base", async () => {
    expect(await detect({}, { "ci.yml": "name: CI\non:\n  pull_request:\n    branches: [main]\n" })).toBe("1");
  });

  it("base que não dá para ler (fetch falhou): não descarta o CI e espera ele aparecer", async () => {
    expect(await detect({}, {}, "base-que-nao-existe")).toBe("1");
  });

  it("caso real (tech.multi #215): workflow só de agenda não faz o merge esperar 2 min por check que nunca vem", async () => {
    expect(await detect({ "external-port-check.yml": "name: x\non:\n  schedule:\n    - cron: \"17 * * * *\"\n  workflow_dispatch:\n" })).toBe("0");
  });

  it.each([
    "on: push\n",
    "on: [push, pull_request]\n",
    "\"on\":\n  pull_request:\n    branches: [main]\n",
    "on:\n  - pull_request_target\n",
    "on:\n  workflow_dispatch:\n  push:\n    branches: [main]\n",
  ])("a forma de disparar em PR/push conta, em .yaml: %j", async (body) => {
    expect(await detect({ "ci.yaml": body })).toBe("1");
  });

  it.each([
    ["sem pasta de workflows", {}],
    ["só com agenda e dispatch manual", { "a.yml": "on:\n  workflow_dispatch:\n", "b.yaml": "on: schedule\n" }],
  ])("%s, nem no PR nem na base: não espera", async (_case, files: Record<string, string>) => {
    expect(await detect(files, files)).toBe("0");
  });
});

describe("deliver uses the PR's CI as the gate when there is one", () => {
  it("green CI merges WITHOUT running the suite again in the runner", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"},{"name":"front","bucket":"pass"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
  });

  it("the merge is pinned to the commit whose CI passed: a push after the gate is not merged unchecked", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: true });
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--merge --match-head-commit '${HEAD_SHA}'`);
  });

  it("the PR conflicts with its base at the merge: conflict, naming the base, nothing merged", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"}]', merge: "__VIBEHUB_DELIVER__ error conflict\n" });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "conflict", prUrl: PR });
    expect(out.output).toBe("o PR tem conflito com main: o merge commit não sai limpo até a branch do card receber main");
    expect((await registry.getCard(card.id))?.prs?.[0]?.mergedAt).toBeUndefined();
  });

  it("the PR moved between the gate and the merge: head_moved, naming both commits, nothing merged", async () => {
    const { deliver, registry, card } = await makeCard();
    const moved = "e".repeat(40);
    wire({ ci: '[{"name":"back","bucket":"pass"}]', merge: `__VIBEHUB_DELIVER__ error head_moved ${moved}\n` });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "head_moved", prUrl: PR });
    expect(out.output).toBe(`o PR está em ${moved.slice(0, 7)}, o gate passou em ${HEAD_SHA.slice(0, 7)}`);
    expect((await registry.getCard(card.id))?.prs?.[0]?.mergedAt).toBeUndefined();
  });

  it("red CI stops the merge and names the failing check", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"},{"name":"front","bucket":"fail"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate", output: "CI do PR vermelho: front" });
    expect(mergeRan()).toBe(false);
  });

  it("CI still running past the wait is red — never merged on a guess", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"front","bucket":"pending"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(out.output).toContain("ainda rodando");
    expect(mergeRan()).toBe(false);
  });

  it("ordem de merge com o CI ainda rodando volta enfileirada, presa ao commit lido, sem merge", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"},{"name":"front","bucket":"pending"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, queueWhileCiRuns: true });
    expect(out).toMatchObject({ merged: false, reason: "merge_queued", queuedSha: HEAD_SHA, prUrl: PR });
    expect(mergeRan()).toBe(false);
  });

  it("enfileirar não lê o CI em laço de espera: checks rodando encerram a leitura na hora", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"front","bucket":"pending"}]' });
    await deliver.deliver(card.id, { branch: "main", authorized: true, queueWhileCiRuns: true });
    expect(scripts().find((s) => s.includes("gh pr checks"))).toContain(`*'"bucket":"pending"'*) break ;;`);
  });

  it("enfileirar não passa por cima do card bloqueado: o PR abre e nada fica na fila", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { locked: true });
    wire({ ci: '[{"name":"front","bucket":"pending"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, queueWhileCiRuns: true });
    expect(out).toMatchObject({ merged: false, reason: "locked" });
  });

  it("CI vermelho com a fila pedida continua vermelho", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: CI_RED });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, queueWhileCiRuns: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
  });

  it("a PR stuck on an older commit is red — its checks are not this push's", async () => {
    const { deliver, card } = await makeCard();
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("git push --force-with-lease")) return { stdout: `__VIBEHUB_DELIVER__ pr ${PR}`, stderr: "" };
      if (script.includes("gh pr checks")) return { stdout: "__VIBEHUB_CI__ stale\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("an error reading the CI is red — never merged unread", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: "HTTP 502: Bad Gateway" });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(out.output).toContain("HTTP 502: Bad Gateway");
    expect(mergeRan()).toBe(false);
  });

  it("the merge is pinned to the commit the CI was read on", async () => {
    const { deliver, card } = await makeCard();
    const tested = "c".repeat(40);
    wire({ ciHead: tested });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: true });
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--match-head-commit '${tested}'`);
  });

  it("a green CI that could not say which commit it passed on never merges (nothing to pin it to)", async () => {
    const { deliver, card } = await makeCard();
    wire({ ciHead: "" });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate", prUrl: PR });
    expect(mergeRan()).toBe(false);
  });

});

describe("merge exige o CI do PR", () => {
  it("PR sem CI: o PR fica aberto e o merge é recusado com no_ci, sem rodar teste nenhum no runner", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: NO_CHECKS });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "no_ci", prUrl: PR });
    expect(out.output).toContain("GitHub Actions");
    expect(mergeRan()).toBe(false);
  });

  it("gate do merge no commit, PR sem CI: vermelho marcado como sem CI, sem rodar teste no runner", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: NO_CHECKS });
    expect(await deliver.gateAtCommit(card.id, PR, HEAD_SHA)).toMatchObject({ passed: false, noCi: true });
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
    wire({ ci: CI_RED });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true });
    expect(out).toMatchObject({ merged: false, reason: "gate", prUrl: PR });
    expect(out.output).toContain("CI do PR vermelho: back");
    expect(mergeRan()).toBe(false);
  });

  it("prepares the PR but does NOT merge when unauthorized (gate green)", async () => {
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

  it("a LOCKED card still runs the gate — the PR arrives already measured", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { locked: true });
    wire({ ci: CI_RED });
    const out = await deliver.deliver(card.id, { authorized: true });
    // A red gate is the more useful answer than "locked": it says what to FIX.
    expect(out).toMatchObject({ merged: false, reason: "gate", locked: true });
    expect(out.output).toContain("CI do PR vermelho: back");
    expect(mergeRan()).toBe(false);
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

  it("defaults the target to the project's base branch", async () => {
    const { deliver, registry, project, card } = await makeCard();
    await registry.updateProject(project.id, { baseBranch: "main" });
    wire();
    const out = await deliver.deliver(card.id, { authorized: true });
    expect(out.branch).toBe("main");
    expect(scripts().some((s) => s.includes("--base 'main'"))).toBe(true);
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
    wire({ push: pushOut(7), ci: CI_RED });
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

    wire({ push: pushOut(7), ci: CI_RED });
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

  it("mergeOnly num projeto sem repositório GitHub recusa com o motivo, sem rodar script", async () => {
    const { deliver, card } = await makeCard();
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "pr_failed", output: "o projeto do card não tem repositório GitHub" });
    expect(runScript).not.toHaveBeenCalled();
  });

  it("mergeOnly não dá push e recusa head_moved", async () => {
    const { deliver, card } = await makeCard("acme/repo");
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

  it("mergeOnly com o head igual ao revisado: CI lido contra o sha revisado e merge preso a ele", async () => {
    const { deliver, registry, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED.toUpperCase());
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR, branch: "dev" });
    expect(scripts().some((s) => s.includes("git push"))).toBe(false);
    // the CI waits for the PR to point at the REVIEWED sha (not at the HEAD of the author's worktree)
    const ci = scripts().find((s) => s.includes("gh pr checks"))!;
    expect(ci).toContain(`HEAD='${REVIEWED}'`);
    expect(ci).not.toContain("git rev-parse HEAD");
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

  it("mergeOnly com o gate já verde no sha revisado (gatePassed): mergeia sem esperar CI nem rodar a suíte", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED, { ci: '[{"name":"back","bucket":"fail"}]' });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED, gatePassed: true });
    expect(out).toMatchObject({ merged: true, reason: "merged" });
    expect(scripts().some((s) => s.includes("gh pr checks"))).toBe(false);
    // the merge stays pinned to the commit on which the gate passed
    expect(scripts().find((s) => s.includes("gh pr merge"))).toContain(`--match-head-commit '${REVIEWED}'`);
  });

  it("gatePassed fora do só-merge não pula o gate (só vale preso ao commit revisado)", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"fail"}]' });
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, gatePassed: true });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly: o merge grava mergedAt no PR do card (o PR #7 gravado pela entrega); head movido não grava", async () => {
    const { deliver, registry, card } = await makeCard("acme/repo");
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
    const { deliver, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED, { merge: `__VIBEHUB_DELIVER__ error head_moved ${MOVED}\n` });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "head_moved", prUrl: PR });
    expect(out.output).toBe(`o PR está em ${MOVED.slice(0, 7)}, a revisão aprovou ${REVIEWED.slice(0, 7)}`);
  });

  it("mergeOnly sem CI: o merge do commit revisado é recusado com no_ci", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED, { ci: NO_CHECKS });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "no_ci" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly: gate vermelho continua barrando", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED, { ci: '[{"name":"back","bucket":"fail"}]' });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "gate" });
    expect(mergeRan()).toBe(false);
  });

  it("mergeOnly sem PR aberto para a base para em pr_failed, sem merge", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    wireMergeOnly(REVIEWED, { resolve: "__VIBEHUB_DELIVER__ error nopr\n" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "pr_failed" });
    expect(runScript).toHaveBeenCalledOnce();
  });

  it("card locked mergeia pelo botão do responsável quando a base é a do card", async () => {
    const { deliver, registry, card } = await makeCard("acme/repo");
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    // a locked card's merge belongs to whoever reviews: the owner's button is that way out
    expect(out).toMatchObject({ merged: true, reason: "merged", branch: "dev", locked: true });
    expect(mergeRan()).toBe(true);
  });

  it("card locked: PR de outra base que não a do card continua locked, sem script nenhum", async () => {
    const { deliver, registry, card } = await makeCard("acme/repo");
    await registry.updateCard(card.id, { base: "dev", locked: true });
    wireMergeOnly(REVIEWED);
    const out = await deliver.deliver(card.id, { branch: "prod", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED });
    expect(out).toMatchObject({ merged: false, reason: "locked", locked: true, branch: "dev" });
    expect(runScript).not.toHaveBeenCalled();
  });

  it("connectionId: o só-merge sai com o token dessa conexão, não com o do ator do card", async () => {
    const { deliver, registry, card } = await makeCard("acme/repo");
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
    const { deliver, card } = await makeCard("acme/repo");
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

  it("branch que uma pessoa nomeou (não é a card/<slug> do vibehub, ex.: dev) nunca é apagada", async () => {
    const { deliver, registry, card } = await makeCard();
    await registry.updateCard(card.id, { branch: "dev" });
    wireDelete("__VIBEHUB_DELIVER__ branch deleted");
    const out = await deliver.deliver(card.id, { branch: "prod", authorized: true });
    expect(out).toMatchObject({ merged: true, headBranch: "kept", cardBranch: "dev" });
    expect(deleteScript()).toBeUndefined();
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

describe("buildDeleteBranchScript / parseDeleteBranch", () => {
  it("guarda a branch padrão e a que ainda tem PR aberto; apaga pela API com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildDeleteBranchScript("vibehub-runner", TOKEN, PR, "card/the-fix-ab12");
    expect(script).toContain("defaultBranchRef");
    // unable to read the default branch, it deletes nothing (the guard must not fail open)
    expect(script).toContain('if [ -z "$DEF" ]; then');
    expect(script).toContain("gh pr list --repo 'acme/repo' --head 'card/the-fix-ab12' --state open");
    expect(script).toContain("gh api -X DELETE 'repos/acme/repo/git/refs/heads/card/the-fix-ab12'");
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    expect(() => deliver.buildDeleteBranchScript("vibehub-runner", TOKEN, "https://example.com/x", "b")).toThrow(/PR/);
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

  it("lê as reviews com o commit de cada uma, com o token do stdin", async () => {
    const { deliver } = await load();
    const script = deliver.buildPrReviewsScript("vibehub-runner", TOKEN, PR);
    expect(script).toContain(`gh pr view '${PR}' --json reviews`);
    for (const line of script.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    expect(deliver.parsePrReviews(`__VIBEHUB_DELIVER__ prreviews ${enc([{ a: "albert", s: "APPROVED", c: SHA.toUpperCase() }])}`))
      .toEqual({ ok: true, reviews: [{ author: "albert", state: "APPROVED", commit: SHA }] });
    expect(deliver.parsePrReviews("denied\n__VIBEHUB_DELIVER__ error view")).toEqual({ ok: false, stage: "view" });
    expect(deliver.parsePrReviews(`__VIBEHUB_DELIVER__ prreviews ${Buffer.from("not json").toString("base64")}`)).toEqual({ ok: false, stage: "parse" });
    expect(deliver.parsePrReviews("")).toEqual({ ok: false, stage: "unknown" });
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

describe("gateAtCommit (o gate do merge da revisão, no commit aprovado)", () => {
  const SHA = "a".repeat(40);

  it("com CI: lê o CI do sha revisado, não a worktree", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"pass"}]' });
    expect(await deliver.gateAtCommit(card.id, PR, SHA)).toMatchObject({ passed: true });
    expect(scripts().find((s) => s.includes("gh pr checks"))).toContain(`HEAD='${SHA}'`);
  });

  it("caso real (PR #672): o GitHub recusa a leitura por limite de consultas — vermelho marcado como CI não lido, com o que o gh disse", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: "GraphQL: API rate limit exceeded for user ID 1234." });
    expect(await deliver.gateAtCommit(card.id, PR, SHA)).toMatchObject({
      passed: false, unread: true, output: expect.stringContaining("API rate limit exceeded"),
    });
  });

  it("checks vermelhos de verdade não são marcados como CI não lido", async () => {
    const { deliver, card } = await makeCard();
    wire({ ci: '[{"name":"back","bucket":"fail"}]' });
    const gate = await deliver.gateAtCommit(card.id, PR, SHA);
    expect(gate).toMatchObject({ passed: false });
    expect(gate.unread).toBeUndefined();
  });

  it("sha que não é completo é recusado antes de qualquer script", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await expect(deliver.gateAtCommit(card.id, PR, "abc1234")).rejects.toThrow(/sha/);
    expect(runScript).not.toHaveBeenCalled();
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
    const made = await makeCard("acme/repo");
    const root = await mkdtemp(join(tmpdir(), "vibehub-pr-by-url-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "gh"), [
      "#!/bin/bash",
      'case "$*" in',
      `  "pr view ${PR} --json state,headRefOid,mergeable"*) echo "OPEN ${HEAD} MERGEABLE" ;;`,
      `  "pr view ${PR} --json reviews"*) echo "[]" ;;`,
      `  "pr edit ${PR} --add-assignee"*) ;;`,
      `  "repo view acme/repo"*) echo main ;;`,
      `  "pr list --repo acme/repo --head "*" --base main "*"--json url,headRefOid"*) echo "${PR} ${REVIEWED}" ;;`,
      `  "pr list --repo acme/repo"*) echo 0 ;;`,
      `  "api -X DELETE repos/acme/repo/git/refs/heads/"*) ;;`,
      `  "api repos/acme/repo/compare/main...${REVIEWED} "*) echo '${side([PR_COMMIT], ["src/auth.ts"])}' ;;`,
      `  "api repos/acme/repo/compare/main...${HEAD} "*) echo '${side([PR_COMMIT, BASE_MERGE], ["src/auth.ts"])}' ;;`,
      `  "api repos/acme/repo/compare/${REVIEWED}...${HEAD} "*) echo '${side([BASE_MERGE], ["src/billing.ts"])}' ;;`,
      `  "pr view ${PR} --json baseRefName"*) echo main ;;`,
      `  "pr view ${PR} --json headRefOid --jq"*) echo ${REVIEWED} ;;`,
      `  "pr checks ${PR} --json name,bucket,link") echo '[{"name":"back","bucket":"pass","link":""}]' ;;`,
      `  "pr view ${PR} --json headRefOid,number,mergeable,title"*) printf '%s\\n' ${REVIEWED} 7 MERGEABLE "fix: x" ;;`,
      `  "pr merge ${PR} --merge"*) echo Merged ;;`,
      "  *) echo \"gh falso não conhece: $*\"; exit 1 ;;",
      "esac",
    ].join("\n"), { mode: 0o755 });
    const PATH = `${join(root, "bin")}:${await pathWithFakeDocker()}`;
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
    ["apaga a branch do PR mergeado", (deliver: Deliver, cardId: string) => deliver.deleteMergedBranch(cardId, PR, "card/the-fix-ab12"), "deleted"],
  ])("%s mesmo sem a worktree do card", async (_what, run, expected) => {
    const { deliver, card } = await cardWithoutWorktreeAndFakeGh();
    expect(await run(deliver, card.id)).toEqual(expected);
  });

  it("revisão aprovada sem repasse ao autor: o gate do merge lê o CI do commit aprovado sem a worktree do card de correção", async () => {
    const { deliver, card } = await cardWithoutWorktreeAndFakeGh();
    expect(await deliver.gateAtCommit(card.id, PR, REVIEWED)).toMatchObject({ passed: true, headSha: REVIEWED });
  });

  it("gate no commit que a análise acabou de empurrar: espera os checks aparecerem, sem worktree, em vez de dizer que o PR não tem CI", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    const root = await mkdtemp(join(tmpdir(), "vibehub-checks-late-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "gh"), [
      "#!/bin/bash",
      'case "$*" in',
      `  "pr view ${PR} --json headRefOid --jq"*) echo ${REVIEWED} ;;`,
      `  "pr checks ${PR} --json name,bucket,link")`,
      '    if [ -e "$ROOT/checks-read" ]; then echo \'[{"name":"back","bucket":"pass","link":""}]\'',
      `    else touch "$ROOT/checks-read"; echo "${NO_CHECKS}"; fi ;;`,
      "  *) echo \"gh falso não conhece: $*\"; exit 1 ;;",
      "esac",
    ].join("\n"), { mode: 0o755 });
    await writeFile(join(root, "bin", "sleep"), "#!/bin/bash\n", { mode: 0o755 });
    const PATH = `${join(root, "bin")}:${await pathWithFakeDocker()}`;
    runScript.mockImplementation(async (script: string) => ({
      stdout: execFileSync("bash", ["-c", script], { env: { PATH, ROOT: root }, encoding: "utf8" }),
      stderr: "",
    }));
    expect(await deliver.gateAtCommit(card.id, PR, REVIEWED)).toMatchObject({ passed: true, headSha: REVIEWED });
  });

  it("revisão aprovada sem repasse ao autor: o botão de merge mergeia o PR sem a worktree do card de correção", async () => {
    const { deliver, card } = await cardWithoutWorktreeAndFakeGh();
    const out = await deliver.deliver(card.id, { branch: "main", authorized: true, mergeOnly: true, expectedHeadSha: REVIEWED, gatePassed: true });
    expect(out).toMatchObject({ merged: true, reason: "merged", prUrl: PR });
  });
});

describe("deliver com revisão de PR ativa no card", () => {
  async function withActiveReview(phase: "reviewing" | "fixing" | "ready" | "merged" | "cancelled" = "reviewing") {
    const made = await makeCard("acme/repo");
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
    const { deliver, registry, project } = await makeCard("acme/repo");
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
    const { deliver, registry, project, card } = await makeCard("acme/repo");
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
    expect(scripts().some((s) => s.includes("gh pr checks"))).toBe(false);
    expect(mergeRan()).toBe(false);
    // the PR is recorded on the card, as in every delivery
    expect((await registry.getCard(card.id))?.prs?.[0]).toMatchObject({ number: 7, base: "dev" });
  });

  it("revisão iniciada durante a espera do CI barra o merge autorizado", async () => {
    const { deliver, project, card } = await makeCard();
    const store = await import("../review/store.js");
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("gh pr merge")) return { stdout: "__VIBEHUB_DELIVER__ merged\n", stderr: "" };
      if (script.includes("gh pr checks")) {
        // someone requests a review while the deliver waits for the CI
        const now = Date.now();
        await store.insertReview({
          id: "rev-late", cardId: card.id, projectId: project.id, prNumber: 7, prUrl: PR, prBranch: "card/x", base: "dev",
          reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
          round: 1, phase: "reviewing", findings: [], log: [], nudges: 0, createdAt: now, updatedAt: now,
        });
        return { stdout: '[{"name":"back","bucket":"pass"}]\n__VIBEHUB_CI__ done\n', stderr: "" };
      }
      if (script.includes("git push --force-with-lease")) return { stdout: `__VIBEHUB_DELIVER__ pr ${PR}`, stderr: "" };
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
/** A comment that explains its block (above prDocs.MIN_COMMENT_CHARS). */
const EXPLAINED =
  "Este bloco passa a validar a documentação antes do push: um corpo sem as seções obrigatórias volta para a IA " +
  "com a lista do que falta, e nenhum script roda no runner.";
const DOCS = { title: "feat: PR documentado", body: DOC_BODY, comments: [{ path: "back/src/a.ts", line: 3, body: EXPLAINED }] };

describe("buildPushAndPrScript executado de verdade (gh e git falsos): PR novo só abre documentado", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /** Runs the script's runner-side body (what `docker exec … bash -s` receives) with fake gh/git on PATH. */
  type FakeGhAnswers = { existing?: string; editResult?: string; listFailure?: string; listWarning?: string };

  async function run(docs: Parameters<typeof import("./deliver.js").buildPushAndPrScript>[6], fakeGh: FakeGhAnswers = {}) {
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
    const script = deliver.buildPushAndPrScript("vibehub-runner", TOKEN, root, "card/x", "dev", docs);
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

  const clean = (d: typeof DOCS) => ({ ...d, comments: d.comments.map((c) => ({ ...c, side: "RIGHT" as const })) });

  it("sem documentação e sem PR aberto: empurra, mas NÃO abre o PR (undocumented)", async () => {
    const r = await run({ comments: [] });
    expect(r.log).toContain("git push");
    expect(r.log).not.toContain("gh pr create");
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ error undocumented");
  });

  it("título e corpo chegam ao gh exatamente como a IA escreveu — aspas, $(…), crases e a linha do heredoc não escapam", async () => {
    const body = `${DOC_BODY}\nVIBEHUB_DELIVER\nit's \`rm -rf /\` and $(echo pwned) "quoted" ação`;
    const title = `fix: it's "$(echo pwned)" \`x\``;
    const r = await run(clean({ ...DOCS, title, body }));
    expect(r.log).toContain("gh pr create");
    expect(r.title).toBe(title);
    expect(r.body).toBe(body);
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ pr https://github.com/acme/repo/pull/9");
    // the text travels base64-encoded: none of it is in the script as shell source
    expect(r.script).not.toContain("echo pwned");
  });

  it("PR já aberto: reaproveita; com título/corpo novos ele é reescrito (gh pr edit)", async () => {
    const r = await run(clean(DOCS), { existing: PR });
    expect(r.log).not.toContain("gh pr create");
    expect(r.log).toContain("gh pr edit");
    expect(r.body).toBe(DOC_BODY);
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}`);
  });

  it("gh pr edit falhou: o marcador do erro leva a URL do PR que está aberto", async () => {
    const r = await run(clean(DOCS), { existing: PR, editResult: "exit 1" });
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ error edit ${PR}`);
    expect(r.stdout).toContain("no permission");
  });

  it("a busca do PR aberto falhou no GitHub: a entrega para com o erro da busca, sem tentar criar outro PR", async () => {
    const r = await run(clean(DOCS), {
      existing: PR, listFailure: "GraphQL: Something went wrong while executing your query",
    });
    expect(r.log).not.toMatch(/gh pr (create|edit)/);
    expect(r.stdout).toContain("__VIBEHUB_DELIVER__ error list");
    expect(r.stdout).toContain("GraphQL: Something went wrong while executing your query");
  });

  it("PR já aberto e nada de texto novo: reaproveitado sem tocar (a revisão empurra correção assim)", async () => {
    const r = await run({ comments: [] }, { existing: PR });
    expect(r.log).not.toMatch(/gh pr (create|edit)/);
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}`);
  });

  it("aviso do gh numa busca que deu certo não entra na URL do PR", async () => {
    const { deliver } = await load();
    const r = await run({ comments: [] }, { existing: PR, listWarning: "warning: a new release of gh is available" });
    expect(r.stdout).toContain(`__VIBEHUB_DELIVER__ pr ${PR}\n`);
    expect(deliver.parsePushAndPr(r.stdout)).toEqual({ ok: true, prUrl: PR });
  });
});

describe("deliver abre PR documentado (diretriz de PR de todo repositório)", () => {
  const reviewPosted = () => scripts().find((s) => s.includes("/reviews' --input"));
  /** The JSON the review script carries (base64 in the script). */
  const payloadOf = (script: string) => JSON.parse(Buffer.from(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > "\$F"/.exec(script)![1]!, "base64").toString("utf8"));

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
    expect(out.output).toContain("falta title, body, comments");
    expect(runScript).toHaveBeenCalledOnce();
    expect((await registry.getCard(card.id))?.prs).toBeUndefined();
  });

  it("documentado: publica os comentários como UMA revisão COMMENT presa ao commit empurrado, e segue para o gate", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(out).toMatchObject({ merged: true, reason: "merged", comments: { posted: 1, skipped: 0 } });
    const push = scripts().find((s) => s.includes("git push --force-with-lease"))!;
    expect(push).toContain("--body-file");
    const review = reviewPosted()!;
    expect(review).toContain("gh api --method POST 'repos/acme/repo/pulls/7/reviews' --input");
    expect(payloadOf(review)).toMatchObject({
      commit_id: HEAD_SHA, event: "COMMENT",
      comments: [{ path: "back/src/a.ts", line: 3, side: "RIGHT", body: EXPLAINED }],
    });
    // the comments go up before the gate: a PR that will be merged already carries them
    const order = scripts().map((s) => (s.includes("/reviews' --input") ? "review" : s.includes("gh pr merge") ? "merge" : "")).filter(Boolean);
    expect(order).toEqual(["review", "merge"]);
    for (const s of scripts()) for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
  });

  it("entregar de novo não duplica: o que já está no PR (mesmo arquivo e texto) é pulado", async () => {
    const { deliver, card } = await makeCard();
    const already = Buffer.from(JSON.stringify({ path: "back/src/a.ts", body: EXPLAINED })).toString("base64");
    wire({ comments: `__VIBEHUB_DELIVER__ prcomments ${HEAD_SHA} ${already}` });
    const second = { path: "back/src/b.ts", line: 8, body: EXPLAINED };
    const out = await deliver.deliver(card.id, { branch: "dev", docs: { comments: [DOCS.comments[0]!, second] } });
    expect(out).toMatchObject({ reason: "unauthorized", comments: { posted: 1, skipped: 1 } });
    expect(payloadOf(reviewPosted()!).comments).toEqual([{ path: "back/src/b.ts", line: 8, side: "RIGHT", body: EXPLAINED }]);
  });

  it("comentário repetido na MESMA chamada é contado na resposta (repeated), não some calado", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", docs: { comments: [DOCS.comments[0]!, DOCS.comments[0]!] } });
    expect(out).toMatchObject({ reason: "unauthorized", comments: { posted: 1, skipped: 0, repeated: 1 } });
  });

  it("tudo já publicado: nenhuma revisão nova", async () => {
    const { deliver, card } = await makeCard();
    const already = Buffer.from(JSON.stringify({ path: "back/src/a.ts", body: EXPLAINED })).toString("base64");
    wire({ comments: `__VIBEHUB_DELIVER__ prcomments ${HEAD_SHA} ${already}` });
    const out = await deliver.deliver(card.id, { branch: "dev", docs: { comments: DOCS.comments } });
    expect(out).toMatchObject({ reason: "unauthorized", comments: { posted: 0, skipped: 1 } });
    expect(reviewPosted()).toBeUndefined();
  });

  it("GitHub recusa a posição de um comentário: comments_failed com o erro, PR aberto e gravado, sem gate e sem merge", async () => {
    const { deliver, registry, card } = await makeCard();
    wire({ review: 'gh: Line could not be resolved (HTTP 422)\n__VIBEHUB_DELIVER__ error review' });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(out).toMatchObject({ merged: false, reason: "comments_failed", prUrl: PR });
    expect(out.output).toContain("Line could not be resolved");
    expect(out.output).toContain("tem que estar no diff");
    expect(mergeRan()).toBe(false);
    expect((await registry.getCard(card.id))?.prs?.[0]?.number).toBe(7);
  });

  it("recusa por permissão (403) não manda mexer em linha: só o erro do GitHub", async () => {
    const { deliver, card } = await makeCard();
    wire({ review: "gh: Resource not accessible by personal access token (HTTP 403)\n__VIBEHUB_DELIVER__ error review" });
    const out = await deliver.deliver(card.id, { branch: "dev", docs: DOCS });
    expect(out).toMatchObject({ reason: "comments_failed" });
    expect(out.output).toContain("HTTP 403");
    expect(out.output).not.toContain("tem que estar no diff");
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

  it("a dica de linha só sai com palavra inteira: 'different', 'deadline' e 'pipeline' não a disparam", async () => {
    const { deliver, card } = await makeCard();
    for (const [answer, hint] of [
      ["gh: token from a different account, deadline passed in pipeline (HTTP 403)", false],
      ["gh: pull_request_review_thread.line must be part of the diff (HTTP 422)", true],
      ["Unprocessable Entity (HTTP 422)", true],
    ] as const) {
      runScript.mockClear();
      wire({ review: `${answer}\n__VIBEHUB_DELIVER__ error review` });
      const out = await deliver.deliver(card.id, { branch: "dev", docs: DOCS });
      expect(out.output, answer).toContain(answer);
      expect(String(out.output).includes("tem que estar no diff"), answer).toBe(hint);
    }
  });

  it("o PR não chegou ao commit empurrado: comments_failed (as linhas seriam de outro diff)", async () => {
    const { deliver, card } = await makeCard();
    wire({ comments: "__VIBEHUB_DELIVER__ error stale" });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(out).toMatchObject({ merged: false, reason: "comments_failed" });
    expect(out.output).toContain("commit enviado");
    expect(reviewPosted()).toBeUndefined();
  });

  it("a espera compara o PR com a branch do card que foi empurrada", async () => {
    const { deliver, card } = await makeCard();
    wire();
    await deliver.deliver(card.id, { branch: "dev", docs: DOCS });
    const read = scripts().find((s) => s.includes("/comments' --paginate"))!;
    expect(read).toContain(`git rev-parse 'refs/heads/${card.branch ?? `card/${card.worktreeSlug}`}'`);
  });

  it("push-only (correção de PR em revisão) também publica os comentários que vierem", async () => {
    const { deliver, card } = await makeCard();
    wire();
    const out = await deliver.deliver(card.id, { branch: "dev", pushOnly: true, docs: { comments: DOCS.comments } });
    expect(out).toMatchObject({ reason: "pushed", comments: { posted: 1, skipped: 0 } });
  });

  it("só-merge ignora documentação: não empurra, não escreve no PR", async () => {
    const { deliver, card } = await makeCard("acme/repo");
    const sha = "a".repeat(40);
    runScript.mockImplementation(async (script: string) => {
      if (script.includes("gh pr merge")) return { stdout: "__VIBEHUB_DELIVER__ merged\n", stderr: "" };
      if (script.includes("gh pr checks")) return { stdout: '[{"name":"b","bucket":"pass"}]\n__VIBEHUB_CI__ done\n', stderr: "" };
      if (script.includes("gh pr list")) return { stdout: `__VIBEHUB_DELIVER__ head ${PR} ${sha}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const out = await deliver.deliver(card.id, { branch: "dev", authorized: true, mergeOnly: true, expectedHeadSha: sha, docs: { body: "x" } });
    expect(out).toMatchObject({ merged: true });
    expect(scripts().some((s) => s.includes("/comments' --paginate") || s.includes("--body-file"))).toBe(false);
  });
});

describe("buildPrCommentsReadScript / parsePrComments", () => {
  it("espera o PR apontar para o HEAD empurrado (limitado) e lê os comentários em base64", async () => {
    const { deliver } = await load();
    const s = deliver.buildPrCommentsReadScript("vibehub-runner", TOKEN, "/work/x", PR, "card/fix-1");
    // the commit the push SENT (the card branch), not whatever the worktree has checked out
    expect(s).toContain("HEAD=$(git rev-parse 'refs/heads/card/fix-1')");
    expect(s).not.toContain("git rev-parse HEAD");
    expect(s).toContain(`gh pr view '${PR}' --json headRefOid`);
    expect(s).toContain("gh api 'repos/acme/repo/pulls/7/comments' --paginate --jq '.[] | {path, body} | tojson'");
    expect(s).toContain("base64 -w0");
    for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
  });

  it("lê head e comentários; vazio é lista vazia; erro vem com o estágio", async () => {
    const { deliver } = await load();
    const lines = [{ path: "a", body: "x\ny" }, { path: "b", body: "z" }].map((o) => JSON.stringify(o)).join("\n");
    const b64 = Buffer.from(lines).toString("base64");
    expect(deliver.parsePrComments(`__VIBEHUB_DELIVER__ prcomments ${HEAD_SHA} ${b64}`)).toEqual({
      ok: true, head: HEAD_SHA, posted: [{ path: "a", body: "x\ny" }, { path: "b", body: "z" }],
    });
    expect(deliver.parsePrComments(`__VIBEHUB_DELIVER__ prcomments ${HEAD_SHA} `)).toEqual({ ok: true, head: HEAD_SHA, posted: [] });
    expect(deliver.parsePrComments("boom\n__VIBEHUB_DELIVER__ error comments")).toMatchObject({ ok: false, stage: "comments", output: "boom" });
  });
});

describe("buildPrReviewScript", () => {
  it("publica UMA revisão pela API com o payload em base64, token só pelo stdin", async () => {
    const { deliver } = await load();
    const payload = { commit_id: HEAD_SHA, event: "COMMENT", body: "b", comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "it's $(x)" }] };
    const s = deliver.buildPrReviewScript("vibehub-runner", TOKEN, "/work/x", PR, payload);
    expect(s).toContain("gh api --method POST 'repos/acme/repo/pulls/7/reviews' --input \"$F\"");
    expect(s).toContain(`trap 'rm -f "$F"' EXIT`);
    const b64 = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > "\$F"/.exec(s)![1]!;
    expect(JSON.parse(Buffer.from(b64, "base64").toString("utf8"))).toEqual(payload);
    // the comment text is never shell source
    expect(s).not.toContain("$(x)");
    for (const line of s.split("\n").filter((l) => l.startsWith("docker exec"))) expect(line).not.toContain(TOKEN);
    expect(() => deliver.buildPrReviewScript("vibehub-runner", TOKEN, "/work/x", "https://example.com/x", payload)).toThrow(/PR/);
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
    ["merge que o GitHub recusou", { merge: "GraphQL: Base branch was modified\n__VIBEHUB_DELIVER__ error merge\n" }, "merge_failed", "Base branch was modified"],
    ["comentários que o token não pode publicar", { review: "gh: Resource not accessible by personal access token (HTTP 403)\n__VIBEHUB_DELIVER__ error review" }, "comments_failed", "HTTP 403"],
    ["PR que não chegou ao commit dos comentários", { comments: "__VIBEHUB_DELIVER__ error stale" }, "comments_failed", "commit enviado"],
  ])("%s vira falha capturada, com o motivo e a saída", async (_case, over, reason, outputExcerpt) => {
    const { result, capturedFailures } = await deliverAndReadCapturedFailures(over, true);
    expect(result.reason).toBe(reason);
    expect(capturedFailures).toEqual([expect.objectContaining({
      message: "deliver failed", fields: expect.objectContaining({ reason, detail: expect.stringContaining(outputExcerpt) }),
    })]);
  });

  it.each([
    ["sem autorização", {}, false, "unauthorized"],
    ["gate vermelho pelo teste do próprio card", { ci: CI_RED }, true, "gate"],
    ["merge feito", {}, true, "merged"],
    ["comentário numa linha fora do diff, que o GitHub recusa", { review: "gh: Line could not be resolved (HTTP 422)\n__VIBEHUB_DELIVER__ error review" }, true, "comments_failed"],
    [
      "PR que o GitHub não criou por erro interno do GraphQL",
      { push: "Everything up-to-date\npull request create failed: GraphQL: Something went wrong while executing your query on 2026-11-25T15:47:26Z. Please include `D168:3898C2:1DEDA56:2C96A11:6B0703F1` when reporting this issue.\n__VIBEHUB_DELIVER__ error create" },
      true, "pr_failed",
    ],
    ["PR que o gh pr create não criou por HTTP 502", { push: "Everything up-to-date\nHTTP 502 (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error create" }, true, "pr_failed"],
    ["merge que o gh pr merge não fez por HTTP 502", { merge: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error merge\n" }, true, "merge_failed"],
    ["comentários que o gh api não publicou por HTTP 502", { review: "gh: Bad Gateway (HTTP 502)\n__VIBEHUB_DELIVER__ error review" }, true, "comments_failed"],
  ])("%s não é falha da plataforma", async (_case, over, authorized, reason) => {
    const { result, capturedFailures } = await deliverAndReadCapturedFailures(over, authorized);
    expect(result.reason).toBe(reason);
    expect(capturedFailures).toEqual([]);
  });

  it("erro interno do GitHub fica no log de info com a saída, para diagnóstico", async () => {
    const { deliver, card } = await makeCard();
    const { onLogLine } = await import("../../utils/logger.js");
    const loggedLines: import("../../utils/logger.js").LogLine[] = [];
    onTestFinished(onLogLine("info", (line) => loggedLines.push(line)));
    wire({ merge: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n__VIBEHUB_DELIVER__ error merge\n" });
    await deliver.deliver(card.id, { branch: "dev", authorized: true, docs: DOCS });
    expect(loggedLines).toContainEqual(expect.objectContaining({
      message: "deliver failed on a GitHub internal error",
      fields: expect.objectContaining({ reason: "merge_failed", detail: expect.stringContaining("HTTP 502: Bad Gateway") }),
    }));
  });
});
