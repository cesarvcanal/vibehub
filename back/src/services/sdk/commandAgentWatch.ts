import { logger } from "../../utils/logger.js";
import type { AgentProgress } from "./detail.js";
import type { CommandAgentTool } from "./protocol.js";

export const COMMAND_AGENT_POLL_MS = 4_000;
export const COMMAND_AGENT_PROBE_FAILURES_MAX = 3;

export interface CommandAgentProgress { toolCount?: number; currentTool?: CommandAgentTool; updatesStopped?: true }

export interface CommandAgentWatchDeps {
  label: string;
  readProgress: (agentId: string) => Promise<AgentProgress>;
  watchers: () => number;
  publish: (progress: CommandAgentProgress) => void;
}

export interface CommandAgentWatch { stop(): void }

export function startCommandAgentWatch(agentId: string, deps: CommandAgentWatchDeps): CommandAgentWatch {
  const state: { busy: boolean; failures: number; published: CommandAgentProgress } = { busy: false, failures: 0, published: {} };
  const timer = setInterval(() => void followCommandAgent(), COMMAND_AGENT_POLL_MS);
  timer.unref?.();
  const stop = (): void => clearInterval(timer);

  async function followCommandAgent(): Promise<void> {
    if (state.busy || deps.watchers() <= 0) return;
    state.busy = true;
    try {
      const { found, ...progress } = await deps.readProgress(agentId);
      state.failures = 0;
      if (!found) return;
      if (JSON.stringify(progress) === JSON.stringify(state.published)) return;
      state.published = progress;
      deps.publish(progress);
    } catch (err) {
      state.failures += 1;
      if (state.failures >= COMMAND_AGENT_PROBE_FAILURES_MAX) {
        logger.warn({ card: deps.label, agentId, detail: (err as Error).message }, "command agent probe gave up");
        stop();
        deps.publish({ ...state.published, updatesStopped: true });
      }
    } finally {
      state.busy = false;
    }
  }

  return { stop };
}
