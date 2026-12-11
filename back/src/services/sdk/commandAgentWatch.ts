import { logger } from "../../utils/logger.js";
import type { AgentProgress } from "./detail.js";
import type { CommandAgentTool } from "./protocol.js";

export const COMMAND_AGENT_POLL_MS = 4_000;
export const COMMAND_AGENT_PROBE_FAILURES_MAX = 3;

export interface CommandAgentProgress { toolCount?: number; currentTool?: CommandAgentTool; updatesStopped?: true }

export interface CommandAgentWatchDeps {
  label: string;
  agentId: string;
  readProgress: (offset: number) => Promise<AgentProgress>;
  watchers: () => number;
  publish: (progress: CommandAgentProgress) => void;
}

export interface CommandAgentWatch { stop(): void }

export function startCommandAgentWatch(deps: CommandAgentWatchDeps): CommandAgentWatch {
  const state: { busy: boolean; failures: number; offset: number; published: CommandAgentProgress } = { busy: false, failures: 0, offset: 0, published: {} };
  const timer = setInterval(() => void followCommandAgent(), COMMAND_AGENT_POLL_MS);
  timer.unref?.();
  const stop = (): void => clearInterval(timer);

  async function followCommandAgent(): Promise<void> {
    if (state.busy || deps.watchers() <= 0) return;
    state.busy = true;
    try {
      const read = await deps.readProgress(state.offset);
      state.failures = 0;
      if (!read.found) return;
      state.offset = read.offset;
      if (read.toolCount === 0) return;
      const currentTool = read.currentTool ?? state.published.currentTool;
      const progress: CommandAgentProgress = { toolCount: (state.published.toolCount ?? 0) + read.toolCount, ...(currentTool ? { currentTool } : {}) };
      state.published = progress;
      deps.publish(progress);
    } catch (err) {
      state.failures += 1;
      if (state.failures >= COMMAND_AGENT_PROBE_FAILURES_MAX) {
        logger.warn({ card: deps.label, agentId: deps.agentId, detail: err instanceof Error ? err.message : String(err) }, "command agent probe gave up");
        stop();
        deps.publish({ ...state.published, updatesStopped: true });
      }
    } finally {
      state.busy = false;
    }
  }

  return { stop };
}
