import { describe, expect, it } from "vitest";
import type { WorkStepView } from "@/api/types";
import { workStepsRule } from "@/features/review/rules/workSteps.rule";

const reviewStep = (id: string, side: "reviewer" | "author", round: number, startedAt: number, kind: WorkStepView["kind"]): WorkStepView => ({
  id, flow: { kind: "review", side }, round, kind, startedAt, endedAt: startedAt + 10, status: "done",
});

const analysisStep = (id: string, startedAt: number, kind: WorkStepView["kind"]): WorkStepView => ({
  id, flow: { kind: "analysis" }, round: 1, kind, startedAt, endedAt: startedAt + 10, status: "done",
});

describe("groupByRound — as etapas da aba Agentes por rodada e por lado", () => {
  it.each([
    {
      name: "revisão em 2 rodadas: revisor e autor na ordem em que começaram, rodadas em ordem",
      steps: [
        reviewStep("simplify-1", "author", 1, 300, "simplify"),
        reviewStep("review-2", "reviewer", 2, 500, "codeReview"),
        reviewStep("review-1", "reviewer", 1, 100, "codeReview"),
        reviewStep("fixes-1", "author", 1, 200, "fixes"),
      ],
      expected: [
        { round: 1, startedAt: 100, groups: [{ side: "reviewer", stepIds: ["review-1"] }, { side: "author", stepIds: ["fixes-1", "simplify-1"] }] },
        { round: 2, startedAt: 500, groups: [{ side: "reviewer", stepIds: ["review-2"] }] },
      ],
    },
    {
      name: "análise em 1 rodada: um grupo só, sem lado, em ordem de início",
      steps: [analysisStep("fixes", 200, "fixes"), analysisStep("review", 100, "codeReview"), analysisStep("recheck", 400, "recheck")],
      expected: [{ round: 1, startedAt: 100, groups: [{ side: undefined, stepIds: ["review", "fixes", "recheck"] }] }],
    },
  ])("$name", ({ steps, expected }) => {
    const rounds = workStepsRule.groupByRound(steps).map((round) => ({
      round: round.round,
      startedAt: round.startedAt,
      groups: round.groups.map((group) => ({ side: group.side, stepIds: group.steps.map((step) => step.id) })),
    }));
    expect(rounds).toEqual(expected);
  });
});
