import { describe, it, expect, onTestFinished } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTAINER_DEADLINE_MARGIN_MS } from "../../runtime/host.js";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";
import { createGitSandbox } from "../../testkit/isolatedGit.js";
import { PROJECT_BRAIN_FILE, brainService } from "../brain/brain.js";
import { cardTmpDir } from "./cardTmp.js";
import { IDLE_CLEANUP_TIMEOUT_MS, buildIdleCleanupScript, parseIdleCleanup } from "./idleCleanup.script.js";

async function createIdleCard(): Promise<{ cardId: string; cwd: string; tmpDir: string; sh: (script: string) => string }> {
  const { root, sh, commit } = await createGitSandbox("vh-idle-cleanup-");
  const cardId = randomUUID();
  const tmpDir = cardTmpDir(cardId);
  onTestFinished(() => rm(tmpDir, { recursive: true, force: true }));
  sh(`git init -q . && printf 'node_modules\\n' > .gitignore && git add .gitignore && ${commit("base")}`);
  sh(`printf '%s\\n' '${PROJECT_BRAIN_FILE}' >> .git/info/exclude`);
  return { cardId, cwd: root, tmpDir, sh };
}

async function writeFileIn(directory: string, name: string, content: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), content);
  return join(directory, name);
}

async function runCleanup(targets: Array<{ cardId: string; cwd: string }>, maxCleanedCards = 10) {
  const stdout = execFileSync("bash", ["-c", buildIdleCleanupScript("vibehub-runner", targets, maxCleanedCards)], {
    env: { ...process.env, PATH: await pathWithFakeDocker() },
    encoding: "utf8",
  });
  return parseIdleCleanup(stdout);
}

async function startCardProcess(cardId: string): Promise<void> {
  const child = spawn(process.execPath, ["-e", 'console.log("up"); setInterval(() => {}, 1000)'], {
    env: { ...process.env, VIBEHUB_CARD_ID: cardId },
    stdio: ["ignore", "pipe", "ignore"],
  });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await new Promise((done) => child.stdout.once("data", done));
}

describe.runIf(process.platform === "linux")("limpeza do card parado, executada de verdade", { timeout: 30_000 }, () => {
  it("apaga as dependências que o git ignora, na raiz e nos pacotes, e diz quanto liberou", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x".repeat(8192));
    await writeFileIn(join(card.cwd, "back", "node_modules", "zod"), "index.js", "y".repeat(8192));

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules"))).toBe(false);
    expect(existsSync(join(card.cwd, "back", "node_modules"))).toBe(false);
    expect(result).toMatchObject({ cardId: card.cardId, outcome: "cleaned", dependenciesRemoved: true });
    expect(result!.freedBytes).toBeGreaterThanOrEqual(16384);
  });

  it("não toca no código: arquivo commitado, mudança não commitada e arquivo novo fora do git ficam", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "src"), "committed.ts", "export const committed = 1;\n");
    card.sh("git add src && git -c user.name=t -c user.email=t@t commit -q -m code");
    await writeFileIn(join(card.cwd, "src"), "committed.ts", "export const committed = 2;\n");
    await writeFileIn(join(card.cwd, "src"), "untracked.ts", "export const untracked = 1;\n");
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    const statusBefore = card.sh("git status --porcelain");

    await runCleanup([card]);

    expect(card.sh("git status --porcelain")).toBe(statusBefore);
    expect(card.sh("cat src/committed.ts")).toBe("export const committed = 2;\n");
    expect(existsSync(join(card.cwd, "src", "untracked.ts"))).toBe(true);
    expect(existsSync(join(card.cwd, PROJECT_BRAIN_FILE))).toBe(true);
  });

  it("node_modules que o repositório versiona fica: só sai o que o git ignora", async () => {
    const card = await createIdleCard();
    card.sh("printf '' > .gitignore");
    await writeFileIn(join(card.cwd, "node_modules", "vendored"), "index.js", "x");
    card.sh("git add -A && git -c user.name=t -c user.email=t@t commit -q -m vendored");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "vendored", "index.js"))).toBe(true);
    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
  });

  it("node_modules que o git não ignora e ninguém commitou ainda fica: é trabalho não enviado", async () => {
    const card = await createIdleCard();
    card.sh("printf '' > .gitignore");
    await writeFileIn(join(card.cwd, "node_modules", "handwritten"), "index.js", "x");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "handwritten", "index.js"))).toBe(true);
    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
  });

  it("repositório clonado dentro da worktree decide pelo próprio .gitignore: o node_modules que ele não ignora fica", async () => {
    const card = await createIdleCard();
    await mkdir(join(card.cwd, "nested"), { recursive: true });
    card.sh("git -C nested init -q .");
    await writeFileIn(join(card.cwd, "nested", "node_modules", "handwritten"), "index.js", "x");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "nested", "node_modules", "handwritten", "index.js"))).toBe(true);
    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
  });

  it("ao apagar dependências, deixa o aviso no topo das instruções do card, antes de qualquer sessão nascer", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    await writeFileIn(join(card.cwd, "back", "node_modules", "zod"), "index.js", "y");
    const brainFile = await writeFileIn(card.cwd, PROJECT_BRAIN_FILE, "regras do projeto\n");

    await runCleanup([card]);

    expect(readFileSync(brainFile, "utf8")).toBe(`${brainService.dependenciesRemovedNotice()}\n\nregras do projeto\n`);
  });

  it("card sem instruções gravadas ganha o arquivo só com o aviso", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");

    await runCleanup([card]);

    expect(readFileSync(join(card.cwd, PROJECT_BRAIN_FILE), "utf8")).toBe(`${brainService.dependenciesRemovedNotice()}\n\n`);
  });

  it("limpeza que só apagou temporários não mexe nas instruções do card", async () => {
    const card = await createIdleCard();
    await writeFileIn(card.tmpDir, "jest.log", "log");

    await runCleanup([card]);

    expect(existsSync(join(card.cwd, PROJECT_BRAIN_FILE))).toBe(false);
  });

  it.each([
    { label: "o rascunho do aviso não pôde ser criado", blockedName: `${PROJECT_BRAIN_FILE}.idle-cleanup` },
    { label: "as instruções atuais não puderam ser lidas", blockedName: PROJECT_BRAIN_FILE },
  ])("quando $label, as dependências ficam, nada sobra na worktree e o card volta como aviso não gravado", async ({ blockedName }) => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    await writeFileIn(card.tmpDir, "jest.log", "z".repeat(8192));
    await mkdir(join(card.cwd, blockedName));
    const filesBefore = card.sh("ls -A");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "left-pad", "index.js"))).toBe(true);
    expect(card.sh("ls -A")).toBe(filesBefore);
    expect(existsSync(join(card.tmpDir, "jest.log"))).toBe(false);
    expect(result).toMatchObject({ outcome: "notice_failed", dependenciesRemoved: false });
    expect(result!.freedBytes).toBeGreaterThanOrEqual(8192);
  });

  it("card com o aviso não gravado não gasta vaga do teto: o vizinho é limpo na mesma passada", async () => {
    const blockedCard = await createIdleCard();
    const idleCard = await createIdleCard();
    await writeFileIn(join(blockedCard.cwd, "node_modules", "a"), "index.js", "x");
    await writeFileIn(join(idleCard.cwd, "node_modules", "a"), "index.js", "x");
    await mkdir(join(blockedCard.cwd, `${PROJECT_BRAIN_FILE}.idle-cleanup`));

    const results = await runCleanup([blockedCard, idleCard], 1);

    expect(results.map((result) => result.outcome)).toEqual(["notice_failed", "cleaned"]);
    expect(existsSync(join(idleCard.cwd, "node_modules"))).toBe(false);
  });

  it("instruções que já trazem o aviso não ganham um segundo", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    const alreadyWarned = `${brainService.dependenciesRemovedNotice()}\n\nregras do projeto\n`;
    const brainFile = await writeFileIn(card.cwd, PROJECT_BRAIN_FILE, alreadyWarned);

    await runCleanup([card]);

    expect(readFileSync(brainFile, "utf8")).toBe(alreadyWarned);
  });

  it("node_modules ignorado com arquivo versionado à força dentro fica inteiro", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "patched"), "index.js", "x");
    card.sh("git add -f node_modules/patched/index.js && git -c user.name=t -c user.email=t@t commit -q -m patched");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "patched", "index.js"))).toBe(true);
    expect(result).toMatchObject({ dependenciesRemoved: false });
  });

  it("pasta sem git (card sem repositório) guarda o node_modules: sem git não há como saber se é dele", async () => {
    const card = await createIdleCard();
    card.sh("rm -rf .git");
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "left-pad", "index.js"))).toBe(true);
    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
  });

  it("esvazia a pasta temporária do card e a mantém no lugar para a próxima sessão", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.tmpDir, "mongo-mem-abc"), "data.wt", "z".repeat(8192));
    await writeFileIn(card.tmpDir, ".hidden.log", "log");

    const [result] = await runCleanup([card]);

    expect(existsSync(card.tmpDir)).toBe(true);
    expect(existsSync(join(card.tmpDir, "mongo-mem-abc"))).toBe(false);
    expect(existsSync(join(card.tmpDir, ".hidden.log"))).toBe(false);
    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
    expect(result!.freedBytes).toBeGreaterThanOrEqual(8192);
  });

  it("card com processo vivo não perde nada e volta marcado como em uso", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    await writeFileIn(card.tmpDir, "server.sock.log", "log");
    await startCardProcess(card.cardId);

    const [result] = await runCleanup([card]);

    expect(existsSync(join(card.cwd, "node_modules", "left-pad", "index.js"))).toBe(true);
    expect(existsSync(join(card.tmpDir, "server.sock.log"))).toBe(true);
    expect(result).toEqual({ cardId: card.cardId, outcome: "in_use", dependenciesRemoved: false, freedBytes: 0 });
  });

  it("vários cards numa passada só: o em uso não impede a limpeza do vizinho", async () => {
    const busyCard = await createIdleCard();
    const idleCard = await createIdleCard();
    await writeFileIn(join(busyCard.cwd, "node_modules", "a"), "index.js", "x");
    await writeFileIn(join(idleCard.cwd, "node_modules", "a"), "index.js", "x");
    await startCardProcess(busyCard.cardId);

    const results = await runCleanup([busyCard, idleCard]);

    expect(results.map((result) => result.outcome)).toEqual(["in_use", "cleaned"]);
    expect(existsSync(join(idleCard.cwd, "node_modules"))).toBe(false);
  });

  it("o teto conta só card limpo: o em uso não gasta vaga e o que passou do teto fica intocado", async () => {
    const busyCard = await createIdleCard();
    const firstIdleCard = await createIdleCard();
    const secondIdleCard = await createIdleCard();
    await writeFileIn(join(firstIdleCard.cwd, "node_modules", "a"), "index.js", "x");
    await writeFileIn(join(secondIdleCard.cwd, "node_modules", "a"), "index.js", "x");
    await startCardProcess(busyCard.cardId);

    const results = await runCleanup([busyCard, firstIdleCard, secondIdleCard], 1);

    expect(results.map((result) => [result.cardId, result.outcome])).toEqual([
      [busyCard.cardId, "in_use"],
      [firstIdleCard.cardId, "cleaned"],
    ]);
    expect(existsSync(join(secondIdleCard.cwd, "node_modules", "a", "index.js"))).toBe(true);
  });

  it("rodar de novo no card já limpo não apaga nem acusa dependência removida", async () => {
    const card = await createIdleCard();
    await writeFileIn(join(card.cwd, "node_modules", "left-pad"), "index.js", "x");
    await runCleanup([card]);

    const [result] = await runCleanup([card]);

    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false });
  });

  it("worktree que não existe mais não derruba a passada", async () => {
    const card = await createIdleCard();

    const [result] = await runCleanup([{ cardId: card.cardId, cwd: join(card.cwd, "gone") }]);

    expect(result).toMatchObject({ outcome: "cleaned", dependenciesRemoved: false, freedBytes: 0 });
  });
});

describe("buildIdleCleanupScript", () => {
  it("o prazo vale dentro do container: o runner mata a limpeza antes de o Node desistir dela", () => {
    const script = buildIdleCleanupScript("vibehub-runner", [], 10);
    const seconds = (IDLE_CLEANUP_TIMEOUT_MS - CONTAINER_DEADLINE_MARGIN_MS) / 1000;
    expect(script).toContain(`docker exec -i 'vibehub-runner' timeout -s KILL ${seconds} bash -s`);
  });

  it("a passada inteira é uma execução só no runner, qualquer que seja o número de cards", () => {
    const targets = Array.from({ length: 5 }, (unused, index) => ({ cardId: `card-000${index}-aaaa`, cwd: `/work/repo-worktrees/card-${index}` }));
    const script = buildIdleCleanupScript("vibehub-runner", targets, 10);
    expect(script.match(/docker exec/g)).toHaveLength(1);
    expect(script.match(/ clean_idle_card '/g)).toHaveLength(5);
  });

  it("roda com a prioridade mínima de CPU e de disco, para não disputar com os cards", () => {
    const script = buildIdleCleanupScript("vibehub-runner", [], 10);
    expect(script).toContain("renice -n 19 -p $$");
    expect(script).toContain("ionice -c 2 -n 7 -p $$");
  });

  it.each([
    { label: "id de card com aspas", target: { cardId: "card'; rm -rf /; '", cwd: "/work/repo-worktrees/a" } },
    { label: "caminho relativo", target: { cardId: "card-0001-aaaa", cwd: "work/../etc" } },
  ])("recusa $label em vez de montar a linha", ({ target }) => {
    expect(() => buildIdleCleanupScript("vibehub-runner", [target], 10)).toThrow();
  });
});

describe("parseIdleCleanup", () => {
  it("lê uma linha por card e ignora o resto da saída", () => {
    const stdout = [
      "ruído do shell",
      "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0001-aaaa\tcleaned\t1\t2048",
      "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0002-bbbb\tin_use\t0\t0",
      "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0003-cccc\tnotice_failed\t0\t16",
    ].join("\n");
    expect(parseIdleCleanup(stdout)).toEqual([
      { cardId: "card-0001-aaaa", outcome: "cleaned", dependenciesRemoved: true, freedBytes: 2048 * 1024 },
      { cardId: "card-0002-bbbb", outcome: "in_use", dependenciesRemoved: false, freedBytes: 0 },
      { cardId: "card-0003-cccc", outcome: "notice_failed", dependenciesRemoved: false, freedBytes: 16 * 1024 },
    ]);
  });

  it.each([
    { label: "resultado desconhecido", line: "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0001-aaaa\tdeleted\t1\t10" },
    { label: "marca de dependências que não é 0 nem 1", line: "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0001-aaaa\tcleaned\tsim\t10" },
    { label: "tamanho que não é número", line: "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0001-aaaa\tcleaned\t1\tmuito" },
    { label: "linha cortada", line: "VIBEHUB_IDLE_CLEANUP_RESULT\tcard-0001-aaaa" },
  ])("$label falha à vista em vez de virar card limpo", ({ line }) => {
    expect(() => parseIdleCleanup(line)).toThrow(/idle cleanup reported/);
  });
});
