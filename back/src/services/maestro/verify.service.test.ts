import { describe, it, expect, beforeEach, onTestFinished, vi } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONTAINER_DEADLINE_MARGIN_MS } from "../../runtime/host.js";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";
import { ISOLATED_GIT_CONFIG } from "../../testkit/isolatedGit.js";
import { parseProcessList } from "../reaper/reaper.js";

const runScript = vi.fn<(script: string, opts?: { timeoutMs?: number }) => Promise<{ stdout: string; stderr: string }>>();

const TOKEN = "ghp_" + "A".repeat(36);
const PR = "https://github.com/acme/repo/pull/7";
const CARD_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_CARD_ID = "66666666-7777-4888-8999-000000000000";

async function loadVerify() {
  vi.resetModules();
  vi.doMock("../../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../../runtime/host.js")>("../../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ kind: "local", label: "test", runScript, ptyCommand: vi.fn() }) };
  });
  return await import("./verify.service.js");
}

beforeEach(() => {
  runScript.mockReset();
  runScript.mockResolvedValue({ stdout: "", stderr: "" });
});

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && key !== "GH_TOKEN")),
  ...ISOLATED_GIT_CONFIG,
};

const execFileAsync = promisify(execFile);

const shellIn = (cwd: string, script: string) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: gitEnv });

const COMMIT = "git -c user.name=t -c user.email=t@t commit -q -m";

async function createWorktree(scripts: Record<string, string> | null): Promise<{ root: string; repo: string; sha: string }> {
  const root = await mkdtemp(join(tmpdir(), "vibehub-verify-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "card");
  await mkdir(repo);
  shellIn(repo, "git init -q");
  await writeFile(join(repo, "package.json"), JSON.stringify(scripts ? { name: "x", scripts } : { name: "x" }));
  await writeFile(join(repo, "a.txt"), "a\n");
  shellIn(repo, `git add -A && ${COMMIT} base`);
  return { root, repo, sha: shellIn(repo, "git rev-parse HEAD").trim() };
}

async function installFakeGh(root: string): Promise<string> {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), [
    "#!/bin/bash",
    'echo "gh $*" >> "$GH_LOG"',
    'case "$1 $2" in',
    '  "pr comment") cat >> "$GH_LOG" ;;',
    '  "pr checks") [ -n "$FAKE_CHECKS" ] || { echo "no checks reported on the \'x\' branch"; exit 1; }; echo "$FAKE_CHECKS" ;;',
    "esac",
  ].join("\n"), { mode: 0o755 });
  return `${bin}:${await pathWithFakeDocker()}`;
}

async function startForReal(
  verify: Awaited<ReturnType<typeof loadVerify>>,
  worktree: { root: string; repo: string; sha: string },
  opts: { timeoutMs?: number; checks?: string; base?: string } = {},
) {
  const target = { cardId: CARD_ID, cwd: worktree.repo, token: TOKEN, prUrl: PR, sha: worktree.sha, base: opts.base ?? "dev" };
  const logPath = verify.verifyLogPath(CARD_ID, worktree.sha, target.base);
  onTestFinished(() => Promise.all([logPath, `${logPath}.lock`, `${logPath}.result`].map((path) => rm(path, { force: true }))));
  const path = await installFakeGh(worktree.root);
  const ghLog = join(worktree.root, "gh.log");
  await writeFile(ghLog, "");
  const execution = execFileAsync("bash", ["-c", verify.verifyService.buildVerifyScript("vibehub-runner", target, opts.timeoutMs)], {
    encoding: "utf8", env: { ...gitEnv, PATH: path, GH_LOG: ghLog, FAKE_CHECKS: opts.checks ?? "" },
  });
  const finished = execution.then(async ({ stdout }) => (
    { result: verify.parseVerifyRun(stdout, target), ghCalls: await readFile(ghLog, "utf8"), stdout }
  ));
  return { finished, scriptPid: execution.child.pid };
}

async function runForReal(...args: Parameters<typeof startForReal>) {
  return await (await startForReal(...args)).finished;
}

async function holdVerifyLock(logPath: string): Promise<{ release: () => Promise<void> }> {
  await mkdir(dirname(logPath), { recursive: true });
  const holder = spawn("flock", ["-o", `${logPath}.lock`, "sleep", "60"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
  onTestFinished(() => { holder.kill("SIGKILL"); });
  await vi.waitFor(() => expect(() => execFileSync("flock", ["-n", `${logPath}.lock`, "true"])).toThrow(), { timeout: 5_000 });
  return { release: async () => { holder.kill("SIGKILL"); await exited; } };
}

function listDescendantArgs(rootPid: number): string[] {
  const rows = parseProcessList(execFileSync("ps", ["-eo", "pid=,ppid=,etimes=,args="], { encoding: "utf8" }));
  const collectDescendants = (pids: Set<number>): Set<number> => {
    const grown = new Set([...pids, ...rows.filter((row) => pids.has(row.ppid)).map((row) => row.pid)]);
    return grown.size === pids.size ? grown : collectDescendants(grown);
  };
  const descendants = collectDescendants(new Set([rootPid]));
  return rows.filter((row) => descendants.has(row.pid)).map((row) => row.args);
}

async function waitUntilScriptWaitsForLock(scriptPid: number | undefined): Promise<void> {
  if (scriptPid === undefined) throw new Error("the verification script did not start");
  await vi.waitFor(() => expect(listDescendantArgs(scriptPid)).toContain("flock 9"), { timeout: 10_000, interval: 250 });
}

describe("buildVerifyScript executado de verdade (git e npm de verdade, gh falso)", () => {
  it("verde: roda o verify:changed do repo com a branch base e comenta no PR o comando, o tempo e o resultado", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('base=' + process.argv[1])\"" });
    const { result, ghCalls } = await runForReal(verify, worktree, { base: "dev" });
    expect(result).toMatchObject({ passed: true });
    expect(result.output).toContain("npm run verify:changed -- origin/dev");
    expect(ghCalls).toContain(`gh pr comment ${PR} --body-file -`);
    expect(ghCalls).toContain(worktree.sha.slice(0, 7));
    expect(ghCalls).toContain("`npm run verify:changed -- origin/dev`");
    expect(ghCalls).toMatch(/Tempo: \d+ min \d+ s/);
    expect(ghCalls).toContain("verde");
  });

  it("o script do repo recebe a branch base como argumento", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('base=' + process.argv[1]); process.exit(1)\"" });
    const { result } = await runForReal(verify, worktree, { base: "prod" });
    expect(result.output).toContain("base=origin/prod");
  });

  it("os testes da verificação não disputam vaga com os dos cards", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('vaga=' + process.env.VIBEHUB_TEST_SLOT); process.exit(1)\"" });
    const { result } = await runForReal(verify, worktree);
    expect(result.output).toContain("vaga=merge");
  });

  it("vermelho: devolve o fim da saída com o código de saída e não comenta no PR", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('FAIL src/x.test.ts'); process.exit(3)\"" });
    const { result, ghCalls } = await runForReal(verify, worktree);
    expect(result).toMatchObject({ passed: false });
    expect(result.notRun).toBeUndefined();
    expect(result.output).toContain("FAIL src/x.test.ts");
    expect(result.output).toContain("código 3");
    expect(ghCalls).not.toContain("pr comment");
  });

  it("saída grande: só o trecho final volta, com o erro do fim", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({
      "verify:changed": "node -e \"for (let i = 0; i < 5000; i++) console.log('linha verde ' + i); console.log('ERRO NO FIM'); process.exit(1)\"",
    });
    const { result } = await runForReal(verify, worktree);
    expect(result.output).toContain("ERRO NO FIM");
    expect(result.output).not.toContain("linha verde 0\n");
    expect(Buffer.byteLength(result.output)).toBeLessThan(5_000);
  });

  it("vermelho com o erro no começo de uma saída grande: a saída inteira fica num arquivo do card, citado no resultado", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({
      "verify:changed": "node -e \"console.log('FAIL front/x.test.ts'); for (let i = 0; i < 5000; i++) console.log('back verde ' + i); process.exit(1)\"",
    });
    const logPath = verify.verifyLogPath(CARD_ID, worktree.sha, "dev");
    const { result } = await runForReal(verify, worktree);
    expect(result.output).not.toContain("FAIL front/x.test.ts");
    expect(result.output).toContain(logPath);
    expect(await readFile(logPath, "utf8")).toContain("FAIL front/x.test.ts");
  });

  it("passou do prazo: a saída inteira fica num arquivo do card, citado no resultado", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('preso aqui'); setTimeout(() => {}, 30000)\"" });
    const logPath = verify.verifyLogPath(CARD_ID, worktree.sha, "dev");
    const timeoutMs = CONTAINER_DEADLINE_MARGIN_MS + (verify.VERIFY_WRAP_UP_SECONDS + 2) * 1000;
    const { result } = await runForReal(verify, worktree, { timeoutMs });
    expect(result.output).toContain(logPath);
    expect(await readFile(logPath, "utf8")).toContain("preso aqui");
  }, 30_000);

  it("o mesmo commit verificado contra outra base não apaga a saída que o aviso da primeira cita", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({
      "verify:changed": "node -e \"console.log('base ' + process.argv[1]); process.exit(process.argv[1] === 'origin/main' ? 1 : 0)\"",
    });
    const mainLogPath = verify.verifyLogPath(CARD_ID, worktree.sha, "main");
    expect((await runForReal(verify, worktree, { base: "main" })).result.output).toContain(mainLogPath);
    expect((await runForReal(verify, worktree, { base: "dev" })).result).toMatchObject({ passed: true });
    expect(await readFile(mainLogPath, "utf8")).toContain("base origin/main");
  });

  it.each([
    ["verde", "exit 0"],
    ["worktree mudada no meio", "echo mexido > a.txt; exit 1"],
  ])("%s: nenhum arquivo de saída fica para trás no card", async (_case, verifyScript) => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": verifyScript });
    const logPath = verify.verifyLogPath(CARD_ID, worktree.sha, "dev");
    const { result } = await runForReal(verify, worktree);
    expect(result.output).not.toContain(logPath);
    expect(existsSync(logPath)).toBe(false);
  });

  it("repo sem o script verify:changed: recusa marcada, com a mensagem que manda adicionar o script, sem rodar nada", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ test: "exit 0" });
    const { result, ghCalls } = await runForReal(verify, worktree);
    expect(result).toMatchObject({ passed: false, noVerifyScript: true });
    expect(result.output).toContain("adicione o script verify:changed ao package.json");
    expect(ghCalls).toBe("");
  });

  it("package.json que não dá para ler não vira 'falta o script': o resultado diz que o arquivo está quebrado, com o erro", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "exit 0" });
    await writeFile(join(worktree.repo, "package.json"), "{ \"scripts\": ");
    shellIn(worktree.repo, `git add -A && ${COMMIT} quebrado`);
    const { result } = await runForReal(verify, { ...worktree, sha: shellIn(worktree.repo, "git rev-parse HEAD").trim() });
    expect(result).toMatchObject({ passed: false });
    expect(result.noVerifyScript).toBeUndefined();
    expect(result.output).toContain("package.json");
    expect(result.output).toMatch(/JSON/);
  });

  it("package.json sem scripts nenhum também é repo sem verify:changed", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree(null);
    expect((await runForReal(verify, worktree)).result).toMatchObject({ passed: false, noVerifyScript: true });
  });

  it("worktree em outro commit: não roda e marca que a verificação não rodou, sem virar vermelho de código", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"require('fs').writeFileSync('ran', '1')\"" });
    shellIn(worktree.repo, `echo b > b.txt && git add b.txt && ${COMMIT} other`);
    const { result } = await runForReal(verify, worktree);
    expect(result).toMatchObject({ passed: false, notRun: true });
    expect(result.output).toContain(worktree.sha.slice(0, 7));
    expect(shellIn(worktree.repo, "ls")).not.toContain("ran");
  });

  it("arquivo rastreado com mudança não commitada: não roda, porque o verde não seria do commit", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "exit 0" });
    await writeFile(join(worktree.repo, "a.txt"), "mudado\n");
    const { result } = await runForReal(verify, worktree);
    expect(result).toMatchObject({ passed: false, notRun: true });
    expect(result.output).toContain("a.txt");
  });

  it("arquivo fora do git na worktree não impede a verificação", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "exit 0" });
    await writeFile(join(worktree.repo, "solto.txt"), "x\n");
    expect((await runForReal(verify, worktree)).result).toMatchObject({ passed: true });
  });

  it("script que commita ou muda arquivo rastreado no meio: o resultado não vale para o commit pedido", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "echo mexido > a.txt" });
    expect((await runForReal(verify, worktree)).result).toMatchObject({ passed: false, notRun: true });
  });

  it("o script do repo não enxerga o token do GitHub de quem deu a ordem", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"console.log('token=' + (process.env.GH_TOKEN || 'nenhum')); process.exit(1)\"" });
    const { result, stdout } = await runForReal(verify, worktree);
    expect(result.output).toContain("token=nenhum");
    expect(stdout).not.toContain(TOKEN);
  });

  it("roda na mesma prioridade de CPU de quem a abre, sem nice", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "nice; exit 1" });
    const callerNiceness = execFileSync("nice", { encoding: "utf8" }).trim();
    const script = verify.verifyService.buildVerifyScript("vibehub-runner", { cardId: CARD_ID, cwd: "/work/x", token: TOKEN, prUrl: PR, sha: "a".repeat(40), base: "dev" });
    expect(script).not.toMatch(/\bnice\b/);
    expect((await runForReal(verify, worktree)).result.output).toMatch(new RegExp(`^${callerNiceness}$`, "m"));
  });

  it("passou do prazo: o processo é morto no runner e o resultado diz isso", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "node -e \"setTimeout(() => {}, 30000)\"" });
    const timeoutMs = CONTAINER_DEADLINE_MARGIN_MS + (verify.VERIFY_WRAP_UP_SECONDS + 2) * 1000;
    const startedAt = Date.now();
    const { result } = await runForReal(verify, worktree, { timeoutMs });
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expect(result).toMatchObject({ passed: false });
    expect(result.output).toContain("passou do prazo");
  }, 30_000);

  it("com CI do GitHub no PR, o comentário traz o estado dele só como informação", async () => {
    const verify = await loadVerify();
    const worktree = await createWorktree({ "verify:changed": "exit 0" });
    const { ghCalls } = await runForReal(verify, worktree, { checks: "back: fail" });
    expect(ghCalls).toContain("CI do GitHub (só informação, não barra o merge): back: fail");
  });

  it("o token vai pelo stdin do script, nunca na linha do docker exec", async () => {
    const verify = await loadVerify();
    const script = verify.verifyService.buildVerifyScript("vibehub-runner", { cardId: CARD_ID, cwd: "/work/x", token: TOKEN, prUrl: PR, sha: "a".repeat(40), base: "dev" });
    const dockerLine = script.split("\n").find((line) => line.includes("docker exec")) ?? "";
    expect(dockerLine).toContain("timeout -s KILL");
    expect(dockerLine).not.toContain(TOKEN);
  });

  it.each([
    ["sha curto", { sha: "abc1234" }],
    ["base com aspas", { base: "dev'; rm -rf /" }],
    ["caminho relativo", { cwd: "work/x" }],
  ])("entrada inválida (%s) é recusada antes de montar o script", async (_case, over) => {
    const verify = await loadVerify();
    const target = { cardId: CARD_ID, cwd: "/work/x", token: TOKEN, prUrl: PR, sha: "a".repeat(40), base: "dev", ...over };
    expect(() => verify.verifyService.buildVerifyScript("vibehub-runner", target)).toThrow();
  });

  describe("servidor reiniciado no meio de uma verificação do mesmo commit", () => {
    const countingVerify = "node -e \"require('fs').appendFileSync('../runs', 'run\\n'); process.exit(1)\"";
    const PASSED_RESULT = "__VIBEHUB_VERIFY__ pass 7\n";

    async function startWhileOrphanRuns(opts: { staleResult?: true; timeoutMs?: (verify: Awaited<ReturnType<typeof loadVerify>>) => number } = {}) {
      const verify = await loadVerify();
      const worktree = await createWorktree({ "verify:changed": countingVerify });
      const resultPath = `${verify.verifyLogPath(CARD_ID, worktree.sha, "dev")}.result`;
      const orphan = await holdVerifyLock(verify.verifyLogPath(CARD_ID, worktree.sha, "dev"));
      if (opts.staleResult) {
        await writeFile(resultPath, PASSED_RESULT);
        const longAgo = new Date(Date.now() - 60_000);
        await utimes(resultPath, longAgo, longAgo);
      }
      const afterRestart = await startForReal(verify, worktree, { timeoutMs: opts.timeoutMs?.(verify) });
      await waitUntilScriptWaitsForLock(afterRestart.scriptPid);
      return { verify, worktree, orphan, afterRestart, resultPath, runsFile: join(worktree.root, "runs") };
    }

    it("o pedido novo espera a verificação que já roda e devolve o resultado dela, sem rodar outra", async () => {
      const { orphan, afterRestart, resultPath, runsFile } = await startWhileOrphanRuns();
      await writeFile(resultPath, PASSED_RESULT);
      await orphan.release();
      expect((await afterRestart.finished).result).toMatchObject({ passed: true });
      expect(existsSync(runsFile)).toBe(false);
    }, 30_000);

    it("resultado deixado antes da espera não vale: com a anterior morta sem resultado novo, roda de novo", async () => {
      const { orphan, afterRestart, runsFile } = await startWhileOrphanRuns({ staleResult: true });
      await orphan.release();
      expect((await afterRestart.finished).result).toMatchObject({ passed: false });
      expect(await readFile(runsFile, "utf8")).toBe("run\n");
    }, 30_000);

    it("a espera gasta o prazo: sem tempo para rodar depois dela, não roda e marca que não rodou", async () => {
      const { orphan, afterRestart, runsFile } = await startWhileOrphanRuns({
        timeoutMs: (verify) => CONTAINER_DEADLINE_MARGIN_MS + (verify.VERIFY_WRAP_UP_SECONDS + 1) * 1000,
      });
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      await orphan.release();
      expect((await afterRestart.finished).result).toMatchObject({ passed: false, notRun: true });
      expect(existsSync(runsFile)).toBe(false);
    }, 30_000);

    it("dois pedidos esperando a mesma verificação: os dois devolvem o resultado dela, sem rodar outra", async () => {
      const { verify, worktree, orphan, afterRestart, resultPath, runsFile } = await startWhileOrphanRuns();
      const secondWaiter = await startForReal(verify, worktree);
      await waitUntilScriptWaitsForLock(secondWaiter.scriptPid);
      await writeFile(resultPath, PASSED_RESULT);
      await orphan.release();
      expect((await afterRestart.finished).result).toMatchObject({ passed: true });
      expect((await secondWaiter.finished).result).toMatchObject({ passed: true });
      expect(existsSync(runsFile)).toBe(false);
    }, 30_000);
  });

  it("script que morreu antes do fim (sem marcador): a verificação não rodou, não é vermelho de código", async () => {
    const verify = await loadVerify();
    const target = { cardId: CARD_ID, cwd: "/work/x", token: TOKEN, prUrl: PR, sha: "a".repeat(40), base: "dev" };
    expect(verify.parseVerifyRun("Error: No such container: vibehub-runner\n", target)).toMatchObject({ passed: false, notRun: true });
  });
});

describe("verifyCommit: uma verificação por vez no runner, presa ao commit", () => {
  const target = (sha: string, cardId = CARD_ID) => ({ cardId, cwd: "/work/x", token: TOKEN, prUrl: PR, sha, base: "dev" });
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);
  const passOutput = (seconds = 3) => `ok\n__VIBEHUB_VERIFY__ pass ${seconds}\n`;
  const failOutput = "FAIL x\n__VIBEHUB_VERIFY__ fail 1 2\n";

  function holdRunnerUntilReleased() {
    const pending: Array<(stdout: string) => void> = [];
    runScript.mockImplementation(() => new Promise((resolve) => pending.push((stdout) => resolve({ stdout, stderr: "" }))));
    return {
      started: () => pending.length,
      release: (index: number, stdout: string) => pending[index]?.(stdout),
    };
  }

  it("dois commits pedidos juntos: o segundo só começa quando o primeiro termina", async () => {
    const verify = await loadVerify();
    const runner = holdRunnerUntilReleased();
    const first = verify.verifyCommit(target(SHA_A), { rerunFailed: true });
    const second = verify.verifyCommit(target(SHA_B, OTHER_CARD_ID), { rerunFailed: true });
    await vi.waitFor(() => expect(runner.started()).toBe(1));
    runner.release(0, passOutput());
    await first.done;
    await vi.waitFor(() => expect(runner.started()).toBe(2));
    runner.release(1, failOutput);
    expect(await second.done).toMatchObject({ passed: false });
  });

  it("o mesmo commit pedido duas vezes enquanto roda: entra na mesma verificação, sem rodar de novo", async () => {
    const verify = await loadVerify();
    const runner = holdRunnerUntilReleased();
    const first = verify.verifyCommit(target(SHA_A), { rerunFailed: true });
    const again = verify.verifyCommit(target(SHA_A), { rerunFailed: true });
    await vi.waitFor(() => expect(runner.started()).toBe(1));
    runner.release(0, passOutput());
    expect(await again.done).toEqual(await first.done);
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("verde de um commit vale para o próximo pedido do mesmo commit: não roda de novo", async () => {
    const verify = await loadVerify();
    runScript.mockResolvedValue({ stdout: passOutput(), stderr: "" });
    await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done;
    const again = verify.verifyCommit(target(SHA_A), { rerunFailed: true });
    expect(again.settled).toMatchObject({ passed: true });
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("vermelho: quem acompanha a ordem guardada lê o vermelho; um pedido novo roda de novo", async () => {
    const verify = await loadVerify();
    runScript.mockResolvedValue({ stdout: failOutput, stderr: "" });
    await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done;
    expect(verify.verifyCommit(target(SHA_A), { rerunFailed: false }).settled).toMatchObject({ passed: false });
    expect(runScript).toHaveBeenCalledTimes(1);
    runScript.mockResolvedValue({ stdout: passOutput(), stderr: "" });
    expect(await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done).toMatchObject({ passed: true });
    expect(runScript).toHaveBeenCalledTimes(2);
  });

  it("o mesmo commit com outra base é outra verificação", async () => {
    const verify = await loadVerify();
    runScript.mockResolvedValue({ stdout: passOutput(), stderr: "" });
    await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done;
    await verify.verifyCommit({ ...target(SHA_A), base: "prod" }, { rerunFailed: true }).done;
    expect(runScript).toHaveBeenCalledTimes(2);
  });

  it("runner fora do ar: a verificação não rodou, e a fila segue para o próximo", async () => {
    const verify = await loadVerify();
    runScript.mockRejectedValueOnce(new Error("docker exec failed: container not running"));
    runScript.mockResolvedValueOnce({ stdout: passOutput(), stderr: "" });
    const broken = await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done;
    expect(broken).toMatchObject({ passed: false, notRun: true, output: expect.stringContaining("container not running") });
    expect(await verify.verifyCommit(target(SHA_B), { rerunFailed: true }).done).toMatchObject({ passed: true });
  });

  it("o prazo do runScript cobre o prazo da verificação dentro do container", async () => {
    const verify = await loadVerify();
    runScript.mockResolvedValue({ stdout: passOutput(), stderr: "" });
    await verify.verifyCommit(target(SHA_A), { rerunFailed: true }).done;
    expect(runScript.mock.calls[0]?.[1]).toEqual({ timeoutMs: verify.VERIFY_TIMEOUT_MS });
  });
});
