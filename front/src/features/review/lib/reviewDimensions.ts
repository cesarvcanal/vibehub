import { ANALYSIS_DIMENSIONS, type AnalysisDimension, type DimensionHealth, type ReviewFleetRun } from "@/api/types";
import { agentRole, readAgentResult } from "@/features/board/lib/reviewFleet";

export interface DimensionReading {
  health: Extract<DimensionHealth, "ok" | "attention" | "not_run">;
  confirmed: number;
}

export function readDimensionReadings(runs: ReviewFleetRun[]): Record<AnalysisDimension, DimensionReading> {
  const roles = runs.flatMap((run) => run.agents).map((agent) => ({ agent, role: agentRole(agent.label) }));
  const readingOf = (dimension: AnalysisDimension): DimensionReading => {
    const reviewed = roles.some(({ role }) => role.kind === "review" && role.dimension === dimension);
    if (!reviewed) return { health: "not_run", confirmed: 0 };
    const confirmed = roles.filter(({ agent, role }) => {
      if (role.kind !== "verification" || role.dimension !== dimension || agent.result === undefined) return false;
      const reading = readAgentResult(agent.result);
      return reading.kind === "verdict" && reading.confirmed;
    }).length;
    return { health: confirmed > 0 ? "attention" : "ok", confirmed };
  };
  return Object.fromEntries(ANALYSIS_DIMENSIONS.map((dimension) => [dimension, readingOf(dimension)])) as Record<AnalysisDimension, DimensionReading>;
}
