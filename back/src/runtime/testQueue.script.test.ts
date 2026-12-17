import { describe, it, expect, onTestFinished, vi } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  NODE_WRAPPER_PATH, REAL_NODE_PATH, TEST_QUEUE_DIR, TEST_QUEUE_MAX_WAIT_S, TEST_QUEUE_SLOTS,
  installNodeWrapperLines, nodeWrapperSource,
} from "./testQueue.script.js";

const run = promisify(execFile);
const hasFlock = spawnSync("sh", ["-c", "command -v flock"]).status === 0;
const VITEST = "/work/app/node_modules/.bin/vitest";
const JEST = "/work/app/node_modules/.bin/jest";
const WAITING = "esperando vaga";

function createRunner({ maxWaitSeconds = TEST_QUEUE_MAX_WAIT_S, realNode, queueDir }: {
  maxWaitSeconds?: number; realNode?: string; queueDir?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "vibehub-test-queue-"));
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
    .split(`MAX_WAIT=${TEST_QUEUE_MAX_WAIT_S}`).join(`MAX_WAIT=${maxWaitSeconds}`);
  const install = () => run("bash", ["-c", ["set -e", ...installNodeWrapperLines().map(relocate)].join("\n")]);
  return { root, real, wrapper, queue, relocate, install };
}

function callNode(wrapper: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
    const child = spawn(wrapper, args, { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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
});

describe("node do runner: teto de processos por rodada", () => {
  it.each([
    { name: "jest sem teto ganha 2", args: [JEST, "src/a.test.js"], expected: [JEST, "src/a.test.js", "--maxWorkers=2"] },
    { name: "jest com teto próprio fica como está", args: [JEST, "--maxWorkers=1"], expected: [JEST, "--maxWorkers=1"] },
    { name: "jest em série fica como está", args: [JEST, "-i"], expected: [JEST, "-i"] },
    { name: "node --test sem teto ganha 2", args: ["--test", "a.test.js"], expected: ["--test-concurrency=2", "--test", "a.test.js"] },
    { name: "node --test com teto próprio fica como está", args: ["--test", "--test-concurrency=1"], expected: ["--test", "--test-concurrency=1"] },
    { name: "vitest recebe o teto pelo ambiente", args: [VITEST, "run"], expected: [VITEST, "run"] },
  ])("$name", async ({ args, expected }) => {
    const { wrapper, install } = createRunner();
    await install();
    expect((await callNode(wrapper, args)).out).toBe(expected.map((arg) => `arg=${arg}\n`).join(""));
  });
});

describe.skipIf(!hasFlock)("node do runner: fila de rodadas de teste", () => {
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

  it("depois da espera máxima a rodada segue mesmo sem vaga", async () => {
    const { root, wrapper, install } = createRunner({ realNode: process.execPath, maxWaitSeconds: 1 });
    await install();
    await occupySlots(wrapper, root);
    const { out, err } = await callNode(wrapper, [writeScript(root, "jest", 'console.log("rodou")')]);
    expect(out).toBe("rodou\n");
    expect(err).toContain(WAITING);
  }, 20_000);

  it.each([
    { name: "script comum", args: ["server.js"], env: {}, queued: false },
    { name: "npm", args: ["/usr/local/bin/npm", "run", "test"], env: {}, queued: false },
    { name: "vitest run", args: [VITEST, "run", "a.test.ts"], env: {}, queued: true },
    { name: "vitest sem terminal", args: [VITEST], env: {}, queued: true },
    { name: "vitest em watch", args: [VITEST, "--watch"], env: {}, queued: false },
    { name: "vitest --version", args: [VITEST, "--version"], env: {}, queued: false },
    { name: "jest", args: ["--experimental-vm-modules", JEST], env: {}, queued: true },
    { name: "jest em watch", args: [JEST, "--watchAll"], env: {}, queued: false },
    { name: "node --test", args: ["--test", "a.test.js"], env: {}, queued: true },
    { name: "node --test em watch", args: ["--watch", "--test"], env: {}, queued: false },
    { name: "rodada aberta por outra rodada", args: [VITEST, "run"], env: { VIBEHUB_TEST_SLOT: "1" }, queued: false },
  ])("$name: entra na fila = $queued", async ({ args, env, queued }) => {
    const busy = createRunner({ realNode: process.execPath });
    await busy.install();
    await occupySlots(busy.wrapper, busy.root);
    const { wrapper, install } = createRunner({ maxWaitSeconds: 1, queueDir: busy.queue });
    await install();
    const { err, code } = await callNode(wrapper, args, env);
    expect(err.includes(WAITING)).toBe(queued);
    expect(code).toBe(7);
  }, 20_000);
});
