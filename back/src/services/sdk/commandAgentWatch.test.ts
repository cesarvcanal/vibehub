import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_AGENT_POLL_MS, COMMAND_AGENT_PROBE_FAILURES_MAX, startCommandAgentWatch, type CommandAgentProgress } from "./commandAgentWatch.js";
import type { AgentTimeline } from "./detail.js";

const readTool = { kind: "tool", at: 1, id: "c1", name: "Read", input: { file_path: "/w/a.ts" } } as const;
const bashTool = { kind: "tool", at: 2, id: "c2", name: "Bash", input: { command: "git diff", description: "Lendo o diff", timeout: 30_000 } } as const;
const timelineWith = (...items: AgentTimeline["items"]): AgentTimeline => ({ found: true, agentId: "a1", toolCount: items.length, items });

function watchHarness(readTimeline: (agentId: string) => Promise<AgentTimeline>, watchers = 1) {
  const published: CommandAgentProgress[] = [];
  const watch = startCommandAgentWatch("a1", { label: "card", readTimeline, watchers: () => watchers, publish: (progress) => published.push(progress) });
  return { published, watch };
}

describe("vigia do ajudante de um comando de barra", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("manda às abas a ação atual e o número de ações, só quando mudam", async () => {
    vi.useFakeTimers();
    const reads = [timelineWith(readTool), timelineWith(readTool), timelineWith(readTool, bashTool)];
    const { published, watch } = watchHarness(async () => reads.shift() ?? timelineWith(readTool, bashTool));
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    watch.stop();
    expect(published).toEqual([
      { toolCount: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } },
      { toolCount: 2, currentTool: { name: "Bash", input: { command: "git diff", description: "Lendo o diff" } } },
    ]);
  });

  it("texto longo da ação atual vai cortado: a aba só desenha uma linha", async () => {
    vi.useFakeTimers();
    const writeTool = { kind: "tool", at: 1, id: "c3", name: "Write", input: { file_path: "/w/b.ts", content: "x".repeat(50_000) } } as const;
    const { published, watch } = watchHarness(async () => timelineWith(writeTool));
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS);
    watch.stop();
    expect(published[0]?.currentTool?.input.content).toHaveLength(300);
  });

  it("sem ninguém com o chat aberto, não lê o runner", async () => {
    vi.useFakeTimers();
    const readTimeline = vi.fn(async () => timelineWith(readTool));
    const { watch } = watchHarness(readTimeline, 0);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    watch.stop();
    expect(readTimeline).not.toHaveBeenCalled();
  });

  it("parado, não lê mais", async () => {
    vi.useFakeTimers();
    const readTimeline = vi.fn(async () => timelineWith(readTool));
    const { watch } = watchHarness(readTimeline);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS);
    watch.stop();
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    expect(readTimeline).toHaveBeenCalledTimes(1);
  });

  it("leituras seguidas que falham param o acompanhamento; uma que volta zera a contagem", async () => {
    vi.useFakeTimers();
    const outcomes = ["fail", "ok", ...Array<string>(COMMAND_AGENT_PROBE_FAILURES_MAX).fill("fail"), "ok"];
    const readTimeline = vi.fn(async () => {
      if (outcomes.shift() === "fail") throw new Error("runner lento");
      return timelineWith(readTool);
    });
    const { published, watch } = watchHarness(readTimeline);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * (COMMAND_AGENT_PROBE_FAILURES_MAX + 5));
    watch.stop();
    expect(readTimeline).toHaveBeenCalledTimes(COMMAND_AGENT_PROBE_FAILURES_MAX + 2);
    expect(published).toHaveLength(1);
  });
});
