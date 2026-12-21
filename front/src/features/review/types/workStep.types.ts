import type { WorkStepSide, WorkStepView } from "@/api/types";

export interface WorkStepGroup {
  side: WorkStepSide | undefined;
  steps: WorkStepView[];
}

export interface WorkStepRound {
  round: number;
  startedAt: number;
  groups: WorkStepGroup[];
}

export type WorkStepSides = Record<WorkStepSide, string>;
