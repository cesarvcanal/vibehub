import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_AGENT_POLL_MS, COMMAND_AGENT_PROBE_FAILURES_MAX, startCommandAgentWatch, type CommandAgentProgress } from "./commandAgentWatch.js";
import type { AgentProgress } from "./detail.js";

const readTool = { name: "Read", input: { file_path: "/w/a.ts" } };
const bashTool = { name: "Bash", input: { command: "git diff" } };

function watchHarness(readProgress: (offset: number) => Promise<AgentProgress>, watchers = 1) {
  const published: CommandAgentProgress[] = [];
  const watch = startCommandAgentWatch({ label: "card", agentId: "a1", readProgress, watchers: () => watchers, publish: (progress) => published.push(progress) });
  return { published, watch };
}

describe("vigia do ajudante de um comando de barra", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("cada leitura começa onde a anterior parou; soma as ações novas e manda às abas só quando o andamento muda", async () => {
    vi.useFakeTimers();
    const reads: AgentProgress[] = [
      { found: true, offset: 100, toolCount: 1, currentTool: readTool },
      { found: true, offset: 100, toolCount: 0 },
      { found: true, offset: 250, toolCount: 2, currentTool: bashTool },
    ];
    const readProgress = vi.fn<(offset: number) => Promise<AgentProgress>>(async () => reads.shift() ?? { found: true, offset: 250, toolCount: 0 });
    const { published, watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 4);
    watch.stop();
    expect(readProgress.mock.calls.map(([offset]) => offset)).toEqual([0, 100, 100, 250]);
    expect(published).toEqual([{ toolCount: 1, currentTool: readTool }, { toolCount: 3, currentTool: bashTool }]);
  });

  it("transcript que ainda não existe: tenta de novo do começo", async () => {
    vi.useFakeTimers();
    const reads: AgentProgress[] = [{ found: false }, { found: true, offset: 100, toolCount: 1, currentTool: readTool }];
    const readProgress = vi.fn<(offset: number) => Promise<AgentProgress>>(async () => reads.shift() ?? { found: true, offset: 100, toolCount: 0 });
    const { published, watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 2);
    watch.stop();
    expect(readProgress.mock.calls.map(([offset]) => offset)).toEqual([0, 0]);
    expect(published).toEqual([{ toolCount: 1, currentTool: readTool }]);
  });

  it("sem ninguém com o chat aberto, não lê o runner", async () => {
    vi.useFakeTimers();
    const readProgress = vi.fn(async () => ({ found: false as const }));
    const { watch } = watchHarness(readProgress, 0);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    watch.stop();
    expect(readProgress).not.toHaveBeenCalled();
  });

  it("parado, não lê mais", async () => {
    vi.useFakeTimers();
    const readProgress = vi.fn(async () => ({ found: false as const }));
    const { watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS);
    watch.stop();
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * 3);
    expect(readProgress).toHaveBeenCalledTimes(1);
  });

  it("leituras seguidas que falham param o acompanhamento e avisam as abas que a ação mostrada parou de atualizar; uma que volta zera a contagem", async () => {
    vi.useFakeTimers();
    const outcomes = ["fail", "ok", ...Array<string>(COMMAND_AGENT_PROBE_FAILURES_MAX).fill("fail"), "ok"];
    const readProgress = vi.fn(async (offset: number): Promise<AgentProgress> => {
      if (outcomes.shift() === "fail") throw new Error("runner lento");
      return offset === 0 ? { found: true, offset: 100, toolCount: 1, currentTool: readTool } : { found: true, offset, toolCount: 0 };
    });
    const { published, watch } = watchHarness(readProgress);
    await vi.advanceTimersByTimeAsync(COMMAND_AGENT_POLL_MS * (COMMAND_AGENT_PROBE_FAILURES_MAX + 5));
    watch.stop();
    expect(readProgress).toHaveBeenCalledTimes(COMMAND_AGENT_PROBE_FAILURES_MAX + 2);
    expect(published).toEqual([{ toolCount: 1, currentTool: readTool }, { toolCount: 1, currentTool: readTool, updatesStopped: true }]);
  });
});
