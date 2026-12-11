import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeDriverChild, type FakeDriverChild } from "../../testkit/fakeDriverChild.js";
import { FakeSocket } from "../../testkit/fakeSocket.js";

const { runScript } = vi.hoisted(() => ({
  runScript: vi.fn<(script: string, opts?: unknown) => Promise<{ stdout: string; stderr: string }>>(),
}));
vi.mock("../../runtime/host.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/host.js")>();
  return { ...actual, hostExecutor: () => ({ kind: "local", label: "test", runScript, ptyCommand: vi.fn() }) };
});
vi.mock("../board/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../board/registry.js")>();
  return { ...actual, updateCard: () => Promise.resolve(undefined), markCardHumanActive: () => Promise.resolve(undefined) };
});
vi.mock("../events/cardEvents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../events/cardEvents.js")>();
  return { ...actual, observeDriverEvent: () => Promise.resolve() };
});

const { attachSocket, ensureDriverSession, resetSdkSessionsForTesting, setDriverSpawnerForTesting, COMMAND_AGENT_PROGRESS_MS } = await import("./manager.js");
const { readHistory, rewindHistory } = await import("./history.js");
const { config } = await import("../../config/env.js");

const CARD = "c0a1b2c3-98dd-44b6-97ee-c06a181c3769";
const AGENT_ID = "a884f7406c90b251c";
const TRANSCRIPT_DIR = "/root/.claude/projects/p";

const line = (event: object) => Buffer.from(JSON.stringify(event) + "\n");
const progressStdout = (toolUses: number, lastTool: string) => ({ stdout: `${JSON.stringify({ found: true, toolUses, lastTool })}\n`, stderr: "" });
type Frame = { type: string; toolUseId?: string; status?: string; toolUses?: number; lastTool?: string };
const agentTasks = (socket: FakeSocket): Frame[] =>
  socket.sent.map((sent) => JSON.parse(sent) as Frame).filter((frame) => frame.type === "agent_task");

async function startCard(): Promise<{ driver: FakeDriverChild; openChat: () => FakeSocket }> {
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-command-agent-"));
  const savedDataDir = config.dataDir;
  config.dataDir = dataDir;
  runScript.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const drivers: FakeDriverChild[] = [];
  setDriverSpawnerForTesting(() => {
    const child = fakeDriverChild();
    drivers.push(child);
    return child as never;
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    resetSdkSessionsForTesting();
    setDriverSpawnerForTesting(null);
    await rewindHistory(CARD, "");
    config.dataDir = savedDataDir;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const session = ensureDriverSession({ cardId: CARD, label: "t", command: { file: "docker", args: ["exec"] }, transcriptDir: TRANSCRIPT_DIR });
  const driver = drivers[0]!;
  driver.stdout.emit("data", line({ type: "session", sessionId: "s1" }));
  const openChat = () => {
    const socket = new FakeSocket();
    attachSocket(session, socket as never);
    return socket;
  };
  return { driver, openChat };
}

const startSlashCommandAgent = (driver: FakeDriverChild) => {
  driver.stdout.emit("data", line({ type: "command_agent", id: AGENT_ID, description: "/code-review", subagentType: "general-purpose" }));
  driver.stdout.emit("data", line({ type: "task_started", taskId: AGENT_ID, toolUseId: AGENT_ID, description: "/code-review", subagentType: "general-purpose", taskType: "local_agent" }));
};

describe("subagente de um slash command — o chat acompanha o que ele faz", () => {
  it("a aba recebe o subagente e, a cada leitura do transcript dele, o número de ações e a última ferramenta", async () => {
    const { driver, openChat } = await startCard();
    const chat = openChat();
    runScript.mockResolvedValue(progressStdout(3, "Read"));

    startSlashCommandAgent(driver);
    expect(chat.sent.map((sent) => JSON.parse(sent) as Frame).some((frame) => frame.type === "command_agent")).toBe(true);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS);

    expect(runScript).toHaveBeenCalledTimes(1);
    expect(String(runScript.mock.calls[0]![0])).toContain(`'${TRANSCRIPT_DIR}' '${AGENT_ID}'`);
    expect(agentTasks(chat).at(-1)).toMatchObject({ toolUseId: AGENT_ID, status: "running", toolUses: 3, lastTool: "Read" });
    await vi.waitFor(async () => expect((await readHistory(CARD)).some((event) => event.type === "command_agent")).toBe(true));
  });

  it("quando o subagente termina, o acompanhamento para", async () => {
    const { driver, openChat } = await startCard();
    const chat = openChat();
    runScript.mockResolvedValue(progressStdout(1, "Bash"));
    startSlashCommandAgent(driver);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS);

    driver.stdout.emit("data", line({ type: "task_notification", taskId: AGENT_ID, toolUseId: AGENT_ID, status: "completed", summary: "/code-review" }));
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS * 3);

    expect(runScript).toHaveBeenCalledTimes(1);
    expect(agentTasks(chat).at(-1)).toMatchObject({ toolUseId: AGENT_ID, status: "completed" });
  });

  it("sem ninguém com o chat aberto, nada é lido no runner", async () => {
    const { driver } = await startCard();
    startSlashCommandAgent(driver);

    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS * 3);

    expect(runScript).not.toHaveBeenCalled();
  });

  it("três leituras seguidas que falham param o acompanhamento", async () => {
    const { driver, openChat } = await startCard();
    openChat();
    runScript.mockRejectedValue(new Error("docker exec falhou"));
    startSlashCommandAgent(driver);

    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS * 6);

    expect(runScript).toHaveBeenCalledTimes(3);
  });

  it("o subagente da ferramenta Agent segue só com o que o CLI manda, sem leitura do transcript", async () => {
    const { driver, openChat } = await startCard();
    const chat = openChat();
    driver.stdout.emit("data", line({ type: "task_started", taskId: "a1", toolUseId: "toolu_agent1", description: "explora", taskType: "local_agent" }));

    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_PROGRESS_MS * 3);

    expect(runScript).not.toHaveBeenCalled();
    expect(agentTasks(chat).at(-1)).toMatchObject({ toolUseId: "toolu_agent1", status: "running" });
  });
});
