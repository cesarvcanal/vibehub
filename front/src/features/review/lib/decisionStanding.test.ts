import { describe, expect, it } from "vitest";
import type { Finding, ReviewPhase } from "@/api/types";
import { readDecisionStanding, suggestionAwaitsChoice } from "@/features/review/lib/decisionStanding";
import type { DecisionStanding } from "@/features/review/types/decisionChoice";

function createFinding(overrides: Partial<Finding> & Pick<Finding, "severity">): Finding {
  return { id: "f1", title: "achado", status: "open", introducedInRound: 1, ...overrides };
}

describe("readDecisionStanding", () => {
  it.each<[string, Partial<Finding> & Pick<Finding, "severity">, ReviewPhase, DecisionStanding | null]>([
    ["dúvida sem decisão espera decisão", { severity: "question" }, "fixing", "pending"],
    ["dúvida já decidida não espera", { severity: "question", humanDecision: "block" }, "fixing", null],
    ["dúvida decidida como bloqueio, travada no impasse, só aceita sair", { severity: "question", humanDecision: "block" }, "impasse", "held"],
    ["bloqueante travado no impasse espera decisão", { severity: "blocking" }, "impasse", "stuck"],
    ["bloqueante mantido no impasse só aceita sair", { severity: "blocking", humanDecision: "keep" }, "impasse", "held"],
    ["bloqueante fora do impasse é com o autor", { severity: "blocking" }, "fixing", null],
    ["sugestão não é decisão do revisor", { severity: "suggestion" }, "impasse", null],
  ])("%s", (_case, finding, phase, expected) => {
    expect(readDecisionStanding(createFinding(finding), phase)).toBe(expected);
  });
});

describe("suggestionAwaitsChoice", () => {
  it.each<[string, Partial<Finding> & Pick<Finding, "severity">, boolean]>([
    ["sugestão aberta", { severity: "suggestion" }, true],
    ["sugestão já pedida ao autor", { severity: "suggestion", requested: { by: "cesar", at: 1 } }, false],
    ["sugestão descartada", { severity: "suggestion", status: "dropped" }, false],
    ["melhoria aberta", { severity: "improvement" }, false],
  ])("%s → %s", (_case, finding, expected) => {
    expect(suggestionAwaitsChoice(createFinding(finding))).toBe(expected);
  });
});
