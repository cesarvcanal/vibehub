import type { WorkStepSide, WorkStepView } from "@/api/types";
import type { ToolStatus } from "@/features/board/lib/sdkDetail";
import type { WorkStepGroup, WorkStepRound } from "@/features/review/types/workStep.types";

export const workStepsRule = {
  groupByRound(steps: readonly WorkStepView[]): WorkStepRound[] {
    const byStart = [...steps].sort((first, second) => first.startedAt - second.startedAt);
    const roundNumbers = [...new Set(byStart.map((step) => step.round))].sort((first, second) => first - second);
    return roundNumbers.map((round) => {
      const roundSteps = byStart.filter((step) => step.round === round);
      return { round, startedAt: roundSteps[0]!.startedAt, groups: workStepsRule.groupBySide(roundSteps) };
    });
  },

  groupBySide(roundSteps: readonly WorkStepView[]): WorkStepGroup[] {
    const sidesInStartOrder = [...new Set(roundSteps.map((step) => workStepsRule.sideOf(step)))];
    return sidesInStartOrder.map((side) => ({ side, steps: roundSteps.filter((step) => workStepsRule.sideOf(step) === side) }));
  },

  sideOf(step: WorkStepView): WorkStepSide | undefined {
    return step.flow.kind === "review" ? step.flow.side : undefined;
  },

  rowStatus(step: WorkStepView): ToolStatus {
    switch (step.status) {
      case "running":
        return "running";
      case "done":
        return "ok";
      case "failed":
        return "error";
      case "interrupted":
        return "stopped";
    }
  },

  elapsedMs(step: WorkStepView, now: number): number | undefined {
    if (step.endedAt !== undefined) return step.endedAt - step.startedAt;
    return step.status === "running" ? Math.max(0, now - step.startedAt) : undefined;
  },
};
