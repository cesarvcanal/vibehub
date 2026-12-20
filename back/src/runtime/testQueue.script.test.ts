import { describe, it, expect, onTestFinished, vi } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  NODE_WRAPPER_PATH, REAL_NODE_PATH, TEST_QUEUE_DIR, TEST_QUEUE_MAX_WAIT_S, TEST_QUEUE_SLOTS, TEST_RUN_CPUS,
  installNodeWrapperLines, nodeWrapperSource,
} from "./testQueue.script.js";

const run = promisify(execFile);
const hasCommand = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
const VITEST = "/work/app/node_modules/.bin/vitest";
const JEST = "/work/app/node_modules/.bin/jest";
const WAITING = "esperando vaga";

function createRunner({ maxWaitSeconds = TEST_QUEUE_MAX_WAIT_S, realNode, queueDir }: {
  maxWaitSeconds?: number; realNode?: string; queueDir?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "vibehub-node-wrapper-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const real = realNode ?? join(root, "real-node");
  const wrapper = join(root, "sbin", "node");
  const queue = queueDir ?? join(root, "queue");
  mkdirSync(join(root, "sbin"));
  if (!realNode) {
    writeFileSync(real, '#!/bin/sh\nfor a in "$@"; do echo "arg=$a"; done\nexit 7\n');
    chmodSync(real, 0o755);
  }
  const relocate = (text: string) => text
    .split(NODE_WRAPPER_PATH).join(wrapper)
    .split(REAL_NODE_PATH).join(real)
    .split(TEST_QUEUE_DIR).join(queue)
    .split(`-lt ${TEST_QUEUE_MAX_WAIT_S}`).join(`-lt ${maxWaitSeconds}`);
  const install = () => run("bash", ["-c", ["set -e", ...installNodeWrapperLines().map(relocate)].join("\n")]);
  return { root, real, wrapper, queue, relocate, install };
}

function callNode(command: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
    const child = spawn(command, args, { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => resolve({ out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), code }));
  });
}

function writeScript(root: string, name: string, body: string): string {
  const script = join(root, name);
  writeFileSync(script, body);
  return script;
}

async function occupySlots(wrapper: string, root: string) {
  const script = writeScript(root, "vitest", 'require("fs").writeFileSync(process.argv[3], "x"); setInterval(() => {}, 1000);');
  const holders = Array.from({ length: TEST_QUEUE_SLOTS }, (_, index) => {
    const started = join(root, `started-${index}`);
    const child = spawn(wrapper, [script, "run", started], { env: { PATH: process.env.PATH }, stdio: "ignore" });
    onTestFinished(() => { child.kill("SIGKILL"); });
    return { child, started };
  });
  await vi.waitFor(() => expect(holders.every(({ started }) => existsSync(started))).toBe(true), { timeout: 10_000 });
  return holders;
}

async function createBusyRunner() {
  const busy = createRunner({ realNode: process.execPath });
  await busy.install();
  await occupySlots(busy.wrapper, busy.root);
  const runner = createRunner({ maxWaitSeconds: 1, queueDir: busy.queue });
  await runner.install();
  return runner;
}

describe("node do runner: instalação", () => {
  it("argumentos passam intactos e o código de saída é o do node de verdade", async () => {
    const { wrapper, install } = createRunner();
    await install();
    const { out, code } = await callNode(wrapper, ["script.js", "frase com espaço e 'aspas'"]);
    expect(out).toBe("arg=script.js\narg=frase com espaço e 'aspas'\n");
    expect(code).toBe(7);
  });

  it("atualiza a própria versão anterior, mas nunca escreve por cima do binário de outra pessoa", async () => {
    const { wrapper, install, relocate } = createRunner();
    writeFileSync(wrapper, "#!/bin/sh\n# VIBEHUB_NODE_WRAPPER\nexit 1\n");
    await install();
    expect(readFileSync(wrapper, "utf8")).toBe(relocate(nodeWrapperSource()));
    writeFileSync(wrapper, "#!/bin/sh\n# outro node\n");
    await install();
    expect(readFileSync(wrapper, "utf8")).toBe("#!/bin/sh\n# outro node\n");
  });

  it("sem o node de verdade no lugar esperado, não instala nada", async () => {
    const { wrapper, real, install } = createRunner();
    rmSync(real);
    await install();
    expect(existsSync(wrapper)).toBe(false);
  });

  it.each([
    { name: "programa comum", file: "worker.js" },
    { name: "rodada de teste", file: "vitest" },
  ])("$name recebe as variáveis de ambiente como foram passadas", async ({ file }) => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath });
    await install();
    const env = { arg: "a", runner: "r", slot: "s", waited: "w", total: "t", first: "f", offset: "o", "X-Y": "1" };
    const script = writeScript(root, file, "console.log(JSON.stringify(process.env))");
    const received = JSON.parse((await callNode(wrapper, [script], env)).out) as Record<string, string>;
    expect(received).toMatchObject(env);
  });
});

describe.skipIf(!hasCommand("flock"))("node do runner: fila de rodadas de teste", () => {
  it("com todas as vagas ocupadas a rodada seguinte espera, e entra quando uma é morta", async () => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath });
    await install();
    const holders = await occupySlots(wrapper, root);
    const finished = join(root, "finished");
    const script = writeScript(root, "jest", `require("fs").writeFileSync(${JSON.stringify(finished)}, "x")`);
    const waiting = callNode(wrapper, [script]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(finished)).toBe(false);
    holders[0]!.child.kill("SIGKILL");
    expect((await waiting).err).toContain(WAITING);
    expect(existsSync(finished)).toBe(true);
  }, 20_000);

  it("processo que a rodada deixou para trás não segura a vaga", async () => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath });
    await install();
    const pidFile = join(root, "pids");
    const script = writeScript(root, "vitest", `
      const child = require("child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      require("fs").appendFileSync(${JSON.stringify(pidFile)}, child.pid + "\\n");
      child.unref();`);
    onTestFinished(() => readFileSync(pidFile, "utf8").trim().split("\n").forEach((pid) => process.kill(Number(pid))));
    await Promise.all(Array.from({ length: TEST_QUEUE_SLOTS }, () => callNode(wrapper, [script, "run"])));
    expect((await callNode(wrapper, [script, "run"])).err).toBe("");
  }, 20_000);

  it("depois da espera máxima a rodada segue sem vaga, e a que ela abre não espera de novo", async () => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath, maxWaitSeconds: 1 });
    await install();
    await occupySlots(wrapper, root);
    const inner = writeScript(root, "jest.js", 'console.log("interna")');
    const outer = writeScript(root, "jest", `
      require("child_process").spawnSync(${JSON.stringify(wrapper)}, [${JSON.stringify(inner)}], { stdio: "inherit" });`);
    const { out, err } = await callNode(wrapper, [outer]);
    expect(out).toBe("interna\n");
    expect(err.split(WAITING)).toHaveLength(2);
  }, 20_000);

  it("sem o flock no servidor a rodada segue na hora", async () => {
    const { root, wrapper, queue, install } = createRunner();
    await install();
    mkdirSync(queue);
    const { err, code } = await callNode(wrapper, [VITEST, "run"], { PATH: join(root, "sbin") });
    expect(err).not.toContain(WAITING);
    expect(code).toBe(7);
  });

  it("fila que não abre não impede a rodada", async () => {
    const { wrapper, queue, install } = createRunner();
    await install();
    writeFileSync(queue, "");
    expect((await callNode(wrapper, [VITEST, "run"])).code).toBe(7);
  });

  it.each([
    { name: "script comum", args: ["server.js"], env: {}, queued: false },
    { name: "script com argumento vitest", args: ["server.js", "vitest"], env: {}, queued: false },
    { name: "npm", args: ["/usr/local/bin/npm", "run", "test"], env: {}, queued: false },
    { name: "código avulso", args: ["-e", "vitest"], env: {}, queued: false },
    { name: "vitest run", args: [VITEST, "run", "a.test.ts"], env: {}, queued: true },
    { name: "vitest sem terminal", args: [VITEST], env: {}, queued: true },
    { name: "vitest run com filtro chamado list", args: [VITEST, "run", "list"], env: {}, queued: true },
    { name: "vitest com --env-file separado", args: ["--env-file", ".env", VITEST, "run"], env: {}, queued: true },
    { name: "vitest com opção antes do run", args: [VITEST, "--config", "x.ts", "run"], env: {}, queued: true },
    { name: "vitest com opção antes do dev", args: [VITEST, "--config", "x.ts", "dev"], env: {}, queued: false },
    { name: "vitest com opção colada por = antes do dev", args: [VITEST, "--config=x.ts", "dev"], env: {}, queued: false },
    { name: "vitest com opção sem valor antes do watch", args: [VITEST, "--globals", "watch"], env: {}, queued: false },
    { name: "vitest com --bail separado antes do dev", args: [VITEST, "--bail", "1", "dev"], env: {}, queued: false },
    { name: "vitest filtrando o nome watch", args: [VITEST, "-t", "watch"], env: {}, queued: true },
    { name: "vitest em watch", args: [VITEST, "--watch"], env: {}, queued: false },
    { name: "vitest watch", args: [VITEST, "watch"], env: {}, queued: false },
    { name: "vitest --version", args: [VITEST, "--version"], env: {}, queued: false },
    { name: "jest", args: ["--experimental-vm-modules", JEST], env: {}, queued: true },
    { name: "jest com -r separado", args: ["-r", "./setup.js", JEST], env: {}, queued: true },
    { name: "jest em watch", args: [JEST, "--watchAll"], env: {}, queued: false },
    { name: "jest --listTests", args: [JEST, "--listTests"], env: {}, queued: false },
    { name: "node --test", args: ["--test", "a.test.js"], env: {}, queued: true },
    { name: "node --test com --import separado", args: ["--import", "tsx", "--test"], env: {}, queued: true },
    { name: "node --test com prazo separado", args: ["--test-timeout", "5000", "--test"], env: {}, queued: true },
    { name: "node --test em ordem aleatória", args: ["--test-randomize", "--test"], env: {}, queued: true },
    { name: "node --test só dos marcados", args: ["--test-only", "--test"], env: {}, queued: true },
    { name: "jest com aviso do node desligado", args: ["--disable-warning", "ExperimentalWarning", JEST], env: {}, queued: true },
    { name: "node --test em watch", args: ["--watch", "--test"], env: {}, queued: false },
    { name: "rodada aberta por outra rodada", args: [VITEST, "run"], env: { VIBEHUB_TEST_SLOT: "1" }, queued: false },
    { name: "verificação do merge", args: [VITEST, "run"], env: { VIBEHUB_TEST_SLOT: "merge" }, queued: false },
  ])("$name: entra na fila = $queued", async ({ args, env, queued }) => {
    const { wrapper } = await createBusyRunner();
    const { out, err, code } = await callNode(wrapper, args, env);
    expect(err.includes(WAITING)).toBe(queued);
    expect(out).toBe(args.map((arg) => `arg=${arg}\n`).join(""));
    expect(code).toBe(7);
  }, 20_000);

  it.skipIf(process.platform !== "linux").each([
    { name: "vitest com opção antes do run entra na fila num terminal", command: `${VITEST} --config x.ts run`, queued: true },
    { name: "vitest com opção colada por = antes do run entra na fila num terminal", command: `${VITEST} --config=x.ts run`, queued: true },
    { name: "vitest aberto num terminal fica em watch, sem vaga", command: VITEST, queued: false },
    { name: "vitest run num terminal entra na fila", command: `${VITEST} run`, queued: true },
  ])("$name", async ({ command, queued }) => {
    const { wrapper } = await createBusyRunner();
    const { out } = await callNode("script", ["-qec", `${wrapper} ${command}`, "/dev/null"]);
    expect(out.includes(WAITING)).toBe(queued);
  }, 20_000);
});

describe.skipIf(!hasCommand("taskset"))("node do runner: núcleos por rodada", () => {
  it.each([
    { name: "rodada de teste enxerga só a parte dela", file: "jest", env: {}, expected: Math.min(TEST_RUN_CPUS, availableParallelism()) },
    { name: "verificação do merge também", file: "jest", env: { VIBEHUB_TEST_SLOT: "merge" }, expected: Math.min(TEST_RUN_CPUS, availableParallelism()) },
    { name: "programa comum enxerga todos", file: "server.js", env: {}, expected: availableParallelism() },
  ])("$name", async ({ file, env, expected }) => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath });
    await install();
    const script = writeScript(root, file, 'console.log(require("os").availableParallelism())');
    expect((await callNode(wrapper, [script], env)).out).toBe(`${expected}\n`);
  });
});
