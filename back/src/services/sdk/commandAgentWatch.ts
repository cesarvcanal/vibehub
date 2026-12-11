import { logger } from "../../utils/logger.js";
import type { AgentTimeline } from "./detail.js";
import type { CommandAgentTool } from "./protocol.js";

export const COMMAND_AGENT_POLL_MS = 4_000;
export const COMMAND_AGENT_PROBE_FAILURES_MAX = 3;
const TOOL_INPUT_TEXT_MAX = 300;

export interface CommandAgentProgress { toolCount?: number; currentTool?: CommandAgentTool }

export interface CommandAgentWatchDeps {
  label: string;
  readTimeline: (agentId: string) => Promise<AgentTimeline>;
  watchers: () => number;
  publish: (progress: CommandAgentProgress) => void;
}

export interface CommandAgentWatch { stop(): void }

function summarizeCurrentTool(timeline: AgentTimeline): CommandAgentTool | undefined {
  const lastTool = timeline.items.findLast((item) => item.kind === "tool");
  if (lastTool?.kind !== "tool") return undefined;
  const fields = lastTool.input && typeof lastTool.input === "object" ? Object.entries(lastTool.input) : [];
  const textFields = fields.filter((field): field is [string, string] => typeof field[1] === "string");
  return { name: lastTool.name, input: Object.fromEntries(textFields.map(([key, text]) => [key, text.slice(0, TOOL_INPUT_TEXT_MAX)])) };
}

function readCommandAgentProgress(timeline: AgentTimeline): CommandAgentProgress {
  const currentTool = summarizeCurrentTool(timeline);
  return {
    ...(typeof timeline.toolCount === "number" ? { toolCount: timeline.toolCount } : {}),
    ...(currentTool ? { currentTool } : {}),
  };
}

export function startCommandAgentWatch(agentId: string, deps: CommandAgentWatchDeps): CommandAgentWatch {
  const state = { busy: false, failures: 0, published: "" };
  const timer = setInterval(() => void followCommandAgent(), COMMAND_AGENT_POLL_MS);
  timer.unref?.();
  const stop = (): void => clearInterval(timer);

  async function followCommandAgent(): Promise<void> {
    if (state.busy || deps.watchers() <= 0) return;
    state.busy = true;
    try {
      const timeline = await deps.readTimeline(agentId);
      state.failures = 0;
      if (!timeline.found) return;
      const progress = readCommandAgentProgress(timeline);
      const serialized = JSON.stringify(progress);
      if (serialized === state.published) return;
      state.published = serialized;
      deps.publish(progress);
    } catch (err) {
      state.failures += 1;
      if (state.failures >= COMMAND_AGENT_PROBE_FAILURES_MAX) {
        logger.warn({ card: deps.label, agentId, detail: (err as Error).message }, "command agent probe gave up");
        stop();
      }
    } finally {
      state.busy = false;
    }
  }

  return { stop };
}
