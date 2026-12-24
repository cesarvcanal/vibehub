import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { onTestFinished } from "vitest";
import { pathWithFakeDocker } from "../../testkit/fakeDocker.js";
import { chatHistoryService } from "./chatHistory.service.js";

const SESSION = "0b1c2d3e-0000-4000-8000-000000000001";
const NEWER_SESSION = "0b1c2d3e-0000-4000-8000-000000000000";

function transcriptLine(lineNumber: number): string {
  const speaker = lineNumber % 2 === 1 ? "user" : "assistant";
  return JSON.stringify({
    type: speaker, uuid: `line-${lineNumber}`, timestamp: new Date(1_700_000_000_000 + lineNumber * 1000).toISOString(),
    message: { content: [{ type: "text", text: `message ${lineNumber}` }] },
  });
}

async function transcriptDirWith(lineCount: number): Promise<string> {
  const transcriptDir = await mkdtemp(join(tmpdir(), "vibehub-chat-history-"));
  onTestFinished(() => rm(transcriptDir, { recursive: true, force: true }));
  const lines = Array.from({ length: lineCount }, (_unused, position) => transcriptLine(position + 1));
  await writeFile(join(transcriptDir, `${SESSION}.jsonl`), lineCount > 0 ? `${lines.join("\n")}\n` : "");
  return transcriptDir;
}

async function readWindowInShell(transcriptDir: string, cursor?: string) {
  const script = chatHistoryService.buildReadWindowScript("runner", transcriptDir, cursor ? chatHistoryService.parseCursor(cursor) : undefined);
  const { stdout } = await promisify(execFile)("bash", ["-c", script], { env: { ...process.env, PATH: await pathWithFakeDocker() } });
  return chatHistoryService.parseWindow(stdout);
}

async function readPageInShell(transcriptDir: string, limit: number, cursor?: string) {
  const window = await readWindowInShell(transcriptDir, cursor);
  const page = chatHistoryService.pickNewestEvents(window!, limit);
  return { texts: page.events.map((event) => event.text), nextCursor: page.oldestLine > 1 ? `${window!.session}:${page.oldestLine}` : null };
}

describe("histórico da conversa do card, lido em páginas do arquivo de transcrição", () => {
  it("sem cursor a página é o fim da conversa, do mais antigo ao mais novo", async () => {
    const transcriptDir = await transcriptDirWith(10);

    const newestPage = await readPageInShell(transcriptDir, 3);

    expect(newestPage).toEqual({ texts: ["message 8", "message 9", "message 10"], nextCursor: `${SESSION}:8` });
  });

  it("seguindo o cursor até o começo, cada mensagem aparece uma vez só e o último cursor é null", async () => {
    const transcriptDir = await transcriptDirWith(10);

    const newestPage = await readPageInShell(transcriptDir, 4);
    const middlePage = await readPageInShell(transcriptDir, 4, newestPage.nextCursor!);
    const oldestPage = await readPageInShell(transcriptDir, 4, middlePage.nextCursor!);

    expect([...oldestPage.texts, ...middlePage.texts, ...newestPage.texts]).toEqual(
      Array.from({ length: 10 }, (_unused, position) => `message ${position + 1}`),
    );
    expect(oldestPage.nextCursor).toBeNull();
  });

  it("uma página nunca lê mais do que a janela de linhas, por maior que seja a conversa", async () => {
    const transcriptDir = await transcriptDirWith(1000);

    const window = await readWindowInShell(transcriptDir);

    expect(window).toMatchObject({ session: SESSION, firstLine: 601 });
    expect(window!.lines).toHaveLength(400);
  });

  it("linha que não é conversa (resultado de ferramenta) não conta no limite e não se perde na paginação", async () => {
    const transcriptDir = await transcriptDirWith(0);
    const toolResult = JSON.stringify({ type: "user", uuid: "tool-result", toolUseResult: { stdout: "x" }, message: { content: [] } });
    await writeFile(join(transcriptDir, `${SESSION}.jsonl`), `${[transcriptLine(1), toolResult, toolResult, transcriptLine(4)].join("\n")}\n`);

    const newestPage = await readPageInShell(transcriptDir, 1);
    const olderPage = await readPageInShell(transcriptDir, 1, newestPage.nextCursor!);

    expect(newestPage.texts).toEqual(["message 4"]);
    expect(olderPage).toEqual({ texts: ["message 1"], nextCursor: null });
  });

  it("uma mensagem com mais eventos do que o limite sai cortada no limite, e a paginação segue adiante", async () => {
    const transcriptDir = await transcriptDirWith(0);
    const manyToolCalls = JSON.stringify({
      type: "assistant", uuid: "many", timestamp: new Date(1_700_000_005_000).toISOString(),
      message: { content: Array.from({ length: 5 }, (_unused, position) => ({ type: "tool_use", id: `call-${position}`, name: "Read", input: { file_path: `/work/file-${position}.ts` } })) },
    });
    await writeFile(join(transcriptDir, `${SESSION}.jsonl`), `${[transcriptLine(1), manyToolCalls, transcriptLine(3)].join("\n")}\n`);

    const newestPage = await readPageInShell(transcriptDir, 2);
    const middlePage = await readPageInShell(transcriptDir, 2, newestPage.nextCursor!);
    const oldestPage = await readPageInShell(transcriptDir, 2, middlePage.nextCursor!);

    expect(newestPage).toEqual({ texts: ["message 3"], nextCursor: `${SESSION}:3` });
    expect(middlePage).toEqual({ texts: ["file-3.ts", "file-4.ts"], nextCursor: `${SESSION}:2` });
    expect(oldestPage).toEqual({ texts: ["message 1"], nextCursor: null });
  });

  it("a página lê a conversa atual do card, e o cursor continua na mesma conversa quando nasce outra", async () => {
    const transcriptDir = await transcriptDirWith(6);
    const newestPage = await readPageInShell(transcriptDir, 2);
    const newerSessionFile = join(transcriptDir, `${NEWER_SESSION}.jsonl`);
    await writeFile(newerSessionFile, `${transcriptLine(99)}\n`);
    const inAMinute = new Date(Date.now() + 60_000);
    await utimes(newerSessionFile, inAMinute, inAMinute);

    const pageOfNewConversation = await readPageInShell(transcriptDir, 2);
    const olderPageOfFirstConversation = await readPageInShell(transcriptDir, 2, newestPage.nextCursor!);

    expect(pageOfNewConversation.texts).toEqual(["message 99"]);
    expect(olderPageOfFirstConversation.texts).toEqual(["message 3", "message 4"]);
  });

  it("cursor de uma conversa que não existe mais é recusado dizendo o que fazer", async () => {
    const transcriptDir = await transcriptDirWith(3);

    await expect(readWindowInShell(transcriptDir, "0b1c2d3e-ffff-4000-8000-000000000009:2")).rejects.toThrow(/no longer exists — read again without `before`/);
  });

  it("card sem conversa ainda devolve nada para ler", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "vibehub-chat-history-empty-"));
    onTestFinished(() => rm(emptyDir, { recursive: true, force: true }));

    expect(await readWindowInShell(emptyDir)).toBeUndefined();
  });

  it.each([["../../etc/passwd:3"], ["session:0"], ["session"], ["a b:2"], ["$(id):2"], [":5"], ["session:-1"]])(
    "cursor fora do formato (%s) é recusado antes de chegar ao runner",
    (cursor) => {
      expect(() => chatHistoryService.parseCursor(cursor)).toThrow(/invalid cursor/);
    },
  );
});
