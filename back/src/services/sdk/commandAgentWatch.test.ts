import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_AGENT_POLL_MS, COMMAND_AGENT_PROBE_FAILURES_MAX, startCommandAgentWatch, type CommandAgentProgress } from "./commandAgentWatch.js";
import type { AgentProgress } from "./detail.js";

const reading = { found: true, toolCount: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } } as const;
const diffing = { found: true, toolCount: 2, currentTool: { name: "Bash", input: { command: "git diff" } } } as const;

function watchHarness(readProgress: (agentId: string) => Promise<AgentProgress>, watchers = 1) {
  const published: CommandAgentProgress[] = [];
  const watch = startCommandAgentWatch("a1", { label: "card", readProgress, watchers: () => watchers, publish: (progress) => published.push(progress) });
  return { published, watch };
}

describe("vigia do ajudante de um comando de barra", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("manda às abas a ação atual e o número de ações, só quando mudam", async () => {
    vi.useFakeTimers();
    const reads: AgentProgress[] = [reading, reading, diffing];
    const { published, watch } = watchHarness(async () => reads.shift() ?? diffing);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    watch.stop();
    expect(published).toEqual([
      { toolCount: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } },
      { toolCount: 2, currentTool: { name: "Bash", input: { command: "git diff" } } },
    ]);
  });

  it("sem ninguém com o chat aberto, não lê o runner", async () => {
    vi.useFakeTimers();
    const readProgress = vi.fn(async () => reading);
    const { watch } = watchHarness(readProgress, 0);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    watch.stop();
    expect(readProgress).not.toHaveBeenCalled();
  });

  it("parado, não lê mais", async () => {
    vi.useFakeTimers();
    const readProgress = vi.fn(async () => reading);
    const { watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS);
    watch.stop();
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    expect(readProgress).toHaveBeenCalledTimes(1);
  });

  it("leituras seguidas que falham param o acompanhamento e avisam as abas que a ação mostrada parou de atualizar; uma que volta zera a contagem", async () => {
    vi.useFakeTimers();
    const outcomes = ["fail", "ok", ...Array<string>(COMMAND_AGENT_PROBE_FAILURES_MAX).fill("fail"), "ok"];
    const readProgress = vi.fn(async () => {
      if (outcomes.shift() === "fail") throw new Error("runner lento");
      return reading;
    });
    const { published, watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * (COMMAND_AGENT_PROBE_FAILURES_MAX + 5));
    watch.stop();
    expect(readProgress).toHaveBeenCalledTimes(COMMAND_AGENT_PROBE_FAILURES_MAX + 2);
    expect(published).toEqual([
      { toolCount: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } },
      { toolCount: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } }, updatesStopped: true },
    ]);
  });
});
