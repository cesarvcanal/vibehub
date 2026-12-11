import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_PROGRESS_PROBE_JS,
  AGENT_TIMELINE_PROBE_JS,
  DETAIL_TEXT_MAX,
  InvalidDetailIdError,
  TOOL_DETAIL_PROBE_JS,
  buildAgentProgressProbeScript,
  buildDetailProbeScript,
  parseAgentProgress,
  parseAgentTimeline,
  parseToolDetail,
} from "./detail.js";
import { parseDetailFrame } from "./protocol.js";
import { createDetailResponder } from "./manager.js";
import { assertWorktreeRelativePath, buildFileDiffScript } from "../maestro/changes.js";

/** A transcript as Claude Code writes it: the main conversation and a background subagent. */
const SESSION = "11111111-2222-3333-4444-555555555555";
const line = (o: object): string => JSON.stringify(o);
let dir = "";
const BG_DIR = (): string => join(dir, "bg", SESSION, "tasks");

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vh-detail-"));
  const main = [
    line({ type: "user", timestamp: "2026-10-19T20:41:00.000Z", message: { role: "user", content: "revisa as PRs" } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:41:05.000Z", message: { content: [{ type: "thinking", thinking: "Primeiro a lista das PRs." }] } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:41:06.000Z", message: { content: [{ type: "tool_use", id: "toolu_bash1", name: "Bash", input: { command: "gh pr list", description: "Lista as PRs" } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:41:07.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash1", content: "#510 a\n#511 b\n" }] }, toolUseResult: { stdout: "#510 a\n#511 b\n", stderr: "", interrupted: false } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:47:50.000Z", message: { content: [{ type: "tool_use", id: "toolu_agent1", name: "Agent", input: { description: "Review PR 510", prompt: "Revise a #510", run_in_background: true } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:47:51.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent1", content: "Async agent launched successfully.\nagentId: a0abc123 (internal ID)" }] }, toolUseResult: { status: "async_launched", agentId: "a0abc123" } }),
    // What Claude Code also writes and is NOT the conversation: copies of the request with no timestamp
    // and no `toolUseResult`. They must not take the place of the real call/result.
    line({ type: "api-request-blob", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bash1", name: "Bash", input: { command: "gh pr list" } }] } }),
    line({ type: "api-request-blob", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bash1", content: "#510 a\n#511 b\n" }] } }),
    // Background commands: the result only says where the output goes; the real output is in the file.
    line({ type: "assistant", timestamp: "2026-10-19T20:50:00.000Z", message: { content: [{ type: "tool_use", id: "toolu_bg1", name: "Bash", input: { command: "npm run dev", run_in_background: true } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:50:01.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg1", content: `Command running in background with ID: bgtask01. Output is being written to: ${BG_DIR()}/bgtask01.output. You will be notified when it completes.` }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bgtask01" } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:51:00.000Z", message: { content: [{ type: "tool_use", id: "toolu_bg2", name: "Bash", input: { command: "npm test", run_in_background: true } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:51:01.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg2", content: `Command running in background with ID: bgtask02. Output is being written to: ${BG_DIR()}/bgtask02.output. You will be notified when it completes.` }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bgtask02" } }),
    line({ type: "queue-operation", operation: "enqueue", timestamp: "2026-10-19T20:53:00.000Z", content: "<task-notification>\n<task-id>bgtask02</task-id>\n<tool-use-id>toolu_bg2</tool-use-id>\n<status>completed</status>\n</task-notification>" }),
    line({ type: "assistant", timestamp: "2026-10-19T20:52:00.000Z", message: { content: [{ type: "tool_use", id: "toolu_bg3", name: "Bash", input: { command: "sleep 999", run_in_background: true } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:52:01.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg3", content: `Command running in background with ID: bgtask03. Output is being written to: ${BG_DIR()}/bgtask03.output.` }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bgtask03" } }),
  ].join("\n");
  await mkdir(BG_DIR(), { recursive: true });
  await writeFile(join(BG_DIR(), "bgtask01.output"), "subindo\npronto na 5173\n");
  await writeFile(join(BG_DIR(), "bgtask02.output"), "x".repeat(DETAIL_TEXT_MAX + 10) + "FIM\n");
  await writeFile(join(dir, `${SESSION}.jsonl`), main + "\n");
  const sub = join(dir, SESSION, "subagents");
  await mkdir(sub, { recursive: true });
  const agent = [
    line({ type: "user", isSidechain: true, timestamp: "2026-10-19T20:47:53.000Z", message: { role: "user", content: "Revise a #510" } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:47:55.000Z", message: { content: [{ type: "thinking", thinking: "Leio o diff." }, { type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: "/w/a.js" } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:47:56.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_read1", content: "1\tconst a = 1;" }] }, toolUseResult: { type: "text", file: { filePath: "/w/a.js", content: "const a = 1;", numLines: 1, startLine: 1, totalLines: 40 } } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:48:10.000Z", message: { content: [{ type: "tool_use", id: "toolu_test1", name: "Bash", input: { command: "npx jest" } }] } }),
    line({ type: "user", timestamp: "2026-10-19T20:48:14.000Z", message: { content: [{ type: "tool_result", tool_use_id: "toolu_test1", is_error: true, content: "Cannot find module 'x'\nstack" }] } }),
    line({ type: "assistant", timestamp: "2026-10-19T20:54:31.000Z", message: { content: [{ type: "text", text: "Aprovar com ajustes." }] } }),
  ].join("\n");
  // Background subagent: the meta says which call spawned it.
  await writeFile(join(sub, "agent-a0abc123.jsonl"), agent + "\n");
  await writeFile(join(sub, "agent-a0abc123.meta.json"), JSON.stringify({ agentType: "general-purpose", description: "Review PR 510", toolUseId: "toolu_agent1" }));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const probe = (js: string, id: string): string => execFileSync("node", ["-e", js, dir, id]).toString();

describe("detalhe de uma ação, lido do transcript", () => {
  it("do principal: input, saída, raciocínio de antes e quando aconteceu", () => {
    const d = parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bash1"));
    expect(d).toMatchObject({
      found: true, by: "main", name: "Bash", input: { command: "gh pr list" }, isError: false,
      text: "#510 a\n#511 b\n", thinking: "Primeiro a lista das PRs.", result: { lines: 2 },
      startedAt: Date.parse("2026-10-19T20:41:06.000Z"), endedAt: Date.parse("2026-10-19T20:41:07.000Z"),
    });
  });

  it("de um subagente: diz de quem é", () => {
    const d = parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_test1"));
    expect(d).toMatchObject({ found: true, by: "subagent", agentId: "a0abc123", agentDescription: "Review PR 510", isError: true, result: { isError: true, error: "Cannot find module 'x'" } });
  });

  it("id que não existe: não achou", () => {
    expect(parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_nope99"))).toEqual({ found: false });
  });

  it("id torto nunca vira comando", () => {
    expect(() => buildDetailProbeScript("c", dir, "../../etc", "tool")).toThrow(InvalidDetailIdError);
    expect(() => buildDetailProbeScript("c", dir, "a'; rm -rf /", "agent")).toThrow(InvalidDetailIdError);
    expect(buildDetailProbeScript("runner", "/root/x", "toolu_ok123", "tool")).toMatch(/^docker exec 'runner' node -e /);
  });

  it("cópia da requisição no transcript não apaga o horário nem a saída estruturada", () => {
    const d = parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bash1"));
    expect(d.structured).toMatchObject({ stdout: "#510 a\n#511 b\n" });
    expect(d.startedAt).toBe(Date.parse("2026-10-19T20:41:06.000Z"));
    expect(d.endedAt).toBe(Date.parse("2026-10-19T20:41:07.000Z"));
  });

  it("comando em segundo plano: a saída real vem do arquivo e acompanha enquanto roda", async () => {
    const d = parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bg1"));
    expect(d.background).toEqual({ taskId: "bgtask01", status: "running", output: "subindo\npronto na 5173\n", outputLength: 23 });
    await appendFile(join(BG_DIR(), "bgtask01.output"), "GET / 200\n");
    expect(parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bg1")).background?.output).toBe("subindo\npronto na 5173\nGET / 200\n");
  });

  it("comando em segundo plano já terminado: status da notificação e o FIM da saída quando é grande", () => {
    const bg = parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bg2")).background;
    expect(bg?.status).toBe("completed");
    expect(bg?.outputLength).toBe(DETAIL_TEXT_MAX + 14);
    expect(bg?.output?.length).toBe(DETAIL_TEXT_MAX);
    expect(bg?.output?.endsWith("FIM\n")).toBe(true);
  });

  it("comando em segundo plano sem o arquivo de saída: diz que sumiu, não inventa vazio", () => {
    expect(parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bg3")).background).toEqual({ taskId: "bgtask03", status: "running", missing: true });
  });

  it("comando comum não tem segundo plano", () => {
    expect(parseToolDetail(probe(TOOL_DETAIL_PROBE_JS, "toolu_bash1")).background).toBeUndefined();
  });

  it("saída torta vira não achou", () => {
    expect(parseToolDetail("lixo")).toEqual({ found: false });
    expect(parseAgentTimeline("")).toEqual({ found: false, items: [] });
  });
});

describe("linha do tempo de um subagente", () => {
  it("achado pelo meta: tarefa, raciocínio, ações com resultado resumido, texto final", () => {
    const tl = parseAgentTimeline(probe(AGENT_TIMELINE_PROBE_JS, "toolu_agent1"));
    expect(tl).toMatchObject({ found: true, agentId: "a0abc123", description: "Review PR 510", agentType: "general-purpose", prompt: "Revise a #510", toolCount: 2 });
    expect(tl.items.map((i) => i.kind)).toEqual(["thinking", "tool", "tool", "text"]);
    expect(tl.items[1]).toMatchObject({ kind: "tool", id: "toolu_read1", name: "Read", result: { lines: 1, startLine: 1, totalLines: 40 } });
    expect(tl.items[2]).toMatchObject({ kind: "tool", result: { isError: true, error: "Cannot find module 'x'" } });
  });

  it("sem meta com o id: achado pelo agentId que o resultado da chamada traz", async () => {
    await writeFile(join(dir, SESSION, "subagents", "agent-a0abc123.meta.json"), JSON.stringify({ agentType: "general-purpose" }));
    const tl = parseAgentTimeline(probe(AGENT_TIMELINE_PROBE_JS, "toolu_agent1"));
    expect(tl.found).toBe(true);
    expect(tl.agentId).toBe("a0abc123");
  });

  it("ajudante de um comando de barra (sem chamada e sem toolUseId no meta): achado pelo próprio agentId", async () => {
    const sub = join(dir, SESSION, "subagents");
    await writeFile(join(sub, "agent-a884f7406c90b251c.jsonl"), [
      line({ type: "user", isSidechain: true, agentId: "a884f7406c90b251c", timestamp: "2026-12-11T13:24:10.152Z", message: { role: "user", content: "Review target: `30`" } }),
      line({ type: "assistant", isSidechain: true, timestamp: "2026-12-11T13:24:12.000Z", message: { content: [{ type: "tool_use", id: "toolu_cmd_diff", name: "Bash", input: { command: "git diff" } }] } }),
    ].join("\n") + "\n");
    await writeFile(join(sub, "agent-a884f7406c90b251c.meta.json"), JSON.stringify({ agentType: "general-purpose", requestShape: "foreground", requestNonInteractive: true }));
    const tl = parseAgentTimeline(probe(AGENT_TIMELINE_PROBE_JS, "a884f7406c90b251c"));
    expect(tl).toMatchObject({ found: true, agentId: "a884f7406c90b251c", agentType: "general-purpose", prompt: "Review target: `30`", toolCount: 1 });
  });

  const progressProbe = (agentId: string, offset: number): string =>
    execFileSync("node", ["-e", AGENT_PROGRESS_PROBE_JS, dir, SESSION, agentId, String(offset)]).toString();

  it("progresso do ajudante de um comando: lê só os bytes novos desde a última leitura, e a linha ainda pela metade fica para a próxima", async () => {
    const file = join(dir, SESSION, "subagents", "agent-acmdprogress01.jsonl");
    const firstLines = [
      line({ type: "user", isSidechain: true, message: { role: "user", content: "Review target: `30`" } }),
      line({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "toolu_p1", name: "Bash", input: { command: "git diff" } }] } }),
      line({ type: "user", isSidechain: true, message: { content: [{ type: "tool_result", tool_use_id: "toolu_p1", content: "x".repeat(5_000) }] } }),
    ].join("\n") + "\n";
    const writeLine = line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "lendo" }, { type: "tool_use", id: "toolu_p2", name: "Write", input: { file_path: "/w/b.ts", content: "y".repeat(50_000), replace: true } }] } });
    await writeFile(file, firstLines + writeLine.slice(0, 40));

    const first = parseAgentProgress(progressProbe("acmdprogress01", 0));
    expect(first).toEqual({ found: true, offset: Buffer.byteLength(firstLines), toolCount: 1, currentTool: { name: "Bash", input: { command: "git diff" } } });

    await appendFile(file, writeLine.slice(40) + "\n");
    const stdout = progressProbe("acmdprogress01", first.offset!);
    expect(stdout.length).toBeLessThan(1_000);
    expect(parseAgentProgress(stdout)).toEqual({
      found: true, offset: Buffer.byteLength(firstLines + writeLine + "\n"), toolCount: 1,
      currentTool: { name: "Write", input: { file_path: "/w/b.ts", content: "y".repeat(300) } },
    });
  });

  it("progresso sem nada novo: nenhuma ação nova e o mesmo ponto de leitura", async () => {
    const file = join(dir, SESSION, "subagents", "agent-acmdprogress02.jsonl");
    await writeFile(file, line({ type: "user", isSidechain: true, message: { role: "user", content: "x" } }) + "\n");
    const size = Buffer.byteLength(line({ type: "user", isSidechain: true, message: { role: "user", content: "x" } }) + "\n");
    expect(parseAgentProgress(progressProbe("acmdprogress02", size))).toEqual({ found: true, offset: size, toolCount: 0 });
  });

  it("progresso de um ajudante cujo transcript ainda não existe: não achou", () => {
    expect(parseAgentProgress(progressProbe("anaoexiste000", 0))).toEqual({ found: false });
  });

  it.each([
    ["lixo", "lixo"],
    ["achou sem o ponto de leitura", JSON.stringify({ found: true, toolCount: 1 })],
    ["id recusado pela sonda", JSON.stringify({ error: "invalid-id" })],
  ])("saída da sonda de progresso fora do contrato é erro, não \"não achou\": %s", (_case, stdout) => {
    expect(() => parseAgentProgress(stdout)).toThrow();
  });

  it("transcript do ajudante que não dá para ler é erro, não \"não achou\"", async () => {
    await mkdir(join(dir, SESSION, "subagents", "agent-acmdunreadable.jsonl"), { recursive: true });
    expect(() => progressProbe("acmdunreadable", 0)).toThrow();
  });

  it("transcript do ajudante que encolheu desde a última leitura é erro", async () => {
    await writeFile(join(dir, SESSION, "subagents", "agent-acmdshrunk01.jsonl"), "{}\n");
    expect(() => progressProbe("acmdshrunk01", 1_000)).toThrow();
  });

  it("linha maior que o bloco lido (um resultado enorme) é pulada, e as ações depois dela contam", async () => {
    const file = join(dir, SESSION, "subagents", "agent-acmdhugeline1.jsonl");
    const hugeResult = line({ type: "user", isSidechain: true, message: { content: [{ type: "tool_result", tool_use_id: "toolu_h1", content: "z".repeat(5 * 1024 * 1024) }] } });
    const afterIt = line({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "toolu_h2", name: "Grep", input: { pattern: "tool_use" } }] } });
    await writeFile(file, `${hugeResult}\n${afterIt}\n`);
    const first = parseAgentProgress(progressProbe("acmdhugeline1", 0));
    expect(first).toMatchObject({ found: true, toolCount: 0 });
    const second = parseAgentProgress(progressProbe("acmdhugeline1", first.found ? first.offset : 0));
    expect(second).toEqual({ found: true, offset: Buffer.byteLength(`${hugeResult}\n${afterIt}\n`), toolCount: 1, currentTool: { name: "Grep", input: { pattern: "tool_use" } } });
  });

  it.each([
    ["sessão com barra", "../outra", "acmdprogress01", 0],
    ["ajudante com espaço", SESSION, "a b c d e f", 0],
    ["ponto de leitura negativo", SESSION, "acmdprogress01", -1],
    ["ponto de leitura fracionário", SESSION, "acmdprogress01", 1.5],
  ])("comando da sonda de progresso recusa %s antes de existir", (_case, sessionId, agentId, offset) => {
    expect(() => buildAgentProgressProbeScript("runner", "/t", sessionId, agentId, offset)).toThrow();
  });

  it("chamada sem subagente: não achou", () => {
    expect(parseAgentTimeline(probe(AGENT_TIMELINE_PROBE_JS, "toolu_bash1")).found).toBe(false);
  });

  it("subagente de slash command, sem chamada nem toolUseId no meta: achado pelo id dele", async () => {
    const sub = join(dir, SESSION, "subagents");
    await writeFile(join(sub, "agent-a884f7406c90b251c.jsonl"), [
      line({ type: "user", isSidechain: true, timestamp: "2026-12-11T13:04:56.000Z", message: { role: "user", content: "Review target: `30`" } }),
      line({ type: "assistant", isSidechain: true, timestamp: "2026-12-11T13:05:01.000Z", message: { content: [{ type: "tool_use", id: "toolu_diff1", name: "Bash", input: { command: "git diff main...HEAD" } }] } }),
    ].join("\n") + "\n");
    await writeFile(join(sub, "agent-a884f7406c90b251c.meta.json"), JSON.stringify({ agentType: "general-purpose", requestShape: "foreground", requestNonInteractive: true }));
    const tl = parseAgentTimeline(probe(AGENT_TIMELINE_PROBE_JS, "a884f7406c90b251c"));
    expect(tl).toMatchObject({ found: true, agentId: "a884f7406c90b251c", agentType: "general-purpose", prompt: "Review target: `30`", toolCount: 1 });
  });
});

describe("andamento de um subagente, lido do transcript dele", () => {
  const subagentsDir = (): string => join(dir, SESSION, "subagents");
  const readProgress = (agentId: string, readFrom: number) =>
    parseAgentProgress(execFileSync("node", ["-e", AGENT_PROGRESS_PROBE_JS, subagentsDir(), agentId, String(readFrom)]).toString());
  const toolCallLine = (name: string): string =>
    line({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: `toolu_${name}`, name, input: {} }] } });

  it("do começo: conta as ações, diz a última ferramenta e até onde leu", async () => {
    const transcript = `${toolCallLine("Read")}\n${toolCallLine("Bash")}\n`;
    await writeFile(join(subagentsDir(), "agent-a0c0de01.jsonl"), transcript);
    expect(readProgress("a0c0de01", 0)).toEqual({ found: true, readUpTo: Buffer.byteLength(transcript), toolUses: 2, lastTool: "Bash" });
  });

  it("de onde parou: só o que o arquivo cresceu depois da última leitura", async () => {
    const before = `${toolCallLine("Read")}\n`;
    await writeFile(join(subagentsDir(), "agent-a0c0de02.jsonl"), before);
    const first = readProgress("a0c0de02", 0);
    await appendFile(join(subagentsDir(), "agent-a0c0de02.jsonl"), `${toolCallLine("Grep")}\n`);
    expect(first).toMatchObject({ toolUses: 1, lastTool: "Read" });
    expect(readProgress("a0c0de02", Buffer.byteLength(before))).toMatchObject({ toolUses: 1, lastTool: "Grep" });
  });

  it("linha ainda sendo escrita fica para a próxima leitura", async () => {
    const complete = `${toolCallLine("Read")}\n`;
    await writeFile(join(subagentsDir(), "agent-a0c0de03.jsonl"), complete + toolCallLine("Bash").slice(0, 40));
    expect(readProgress("a0c0de03", 0)).toEqual({ found: true, readUpTo: Buffer.byteLength(complete), toolUses: 1, lastTool: "Read" });
  });

  it("subagente sem transcript ainda: não achou", () => {
    expect(readProgress("a0ffff00", 0)).toEqual({ found: false });
  });

  it("saída torta é erro, não 'não achou'", () => {
    expect(() => parseAgentProgress("Error: docker exec falhou")).toThrow();
  });

  it("id ou ponto de leitura tortos nunca viram comando", () => {
    expect(() => buildAgentProgressProbeScript("vibehub-runner", subagentsDir(), "a0abc; rm -rf /", 0)).toThrow(InvalidDetailIdError);
    expect(() => buildAgentProgressProbeScript("vibehub-runner", subagentsDir(), "a0c0de01", -1)).toThrow(InvalidDetailIdError);
  });
});

describe("pedido de detalhe pelo socket", () => {
  it("só `type: detail` com um pedido conhecido", () => {
    expect(parseDetailFrame(JSON.stringify({ type: "detail", req: "tool", id: "toolu_1", nonce: "n1" }))).toEqual({ req: "tool", id: "toolu_1", path: "", nonce: "n1" });
    expect(parseDetailFrame(JSON.stringify({ type: "detail", req: "rm" }))).toBeNull();
    expect(parseDetailFrame(JSON.stringify({ type: "user", text: "oi" }))).toBeNull();
    expect(parseDetailFrame("oi")).toBeNull();
  });

  it("um por vez por aba; da fila fica só o mais recente de cada pedido", async () => {
    const sent: string[] = [];
    const socket = { readyState: 1, send: (s: string) => { sent.push(s); } } as never;
    const answered: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const respond = createDetailResponder({ cardId: "c", label: "c" }, socket, async (req) => {
      answered.push(`${req.req}:${req.id}:${req.nonce}`);
      if (answered.length === 1) await gate;
      return { type: "detail", req: req.req, id: req.id, nonce: req.nonce };
    });
    respond({ req: "agent", id: "a1", path: "", nonce: "1" });
    respond({ req: "agent", id: "a1", path: "", nonce: "2" });
    respond({ req: "agent", id: "a1", path: "", nonce: "3" });
    respond({ req: "tool", id: "t1", path: "", nonce: "4" });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toEqual(["agent:a1:1", "agent:a1:3", "tool:t1:4"]);
    expect(sent).toHaveLength(3);
  });
});

describe("diff de um arquivo do card", () => {
  it("caminho relativo e limpo, ou nada", () => {
    expect(assertWorktreeRelativePath("front/src/a b.tsx")).toBe("front/src/a b.tsx");
    for (const bad of ["/etc/passwd", "../x", "a/../../b", "-rf", "a;b", "", "a`b`"]) {
      expect(() => assertWorktreeRelativePath(bad)).toThrow();
    }
  });

  it("o script compara o worktree com o merge-base, e arquivo novo contra o vazio", () => {
    const script = buildFileDiffScript("runner", "/work/r-worktrees/x", "dev", "src/a.ts");
    expect(script).toContain('git merge-base HEAD "$B"');
    expect(script).toContain("git diff --no-color --no-ext-diff \"$MB\" -- 'src/a.ts'");
    expect(script).toContain("--no-index -- /dev/null 'src/a.ts'");
  });
});
