import { describe, expect, it } from "vitest";
import type { Finding, ReviewPhase } from "@/api/types";
import { findingAwaitsAuthor, findingAwaitsPeople } from "@/features/review/lib/findingAwaitsAuthor";

type FindingFacts = Pick<Finding, "severity" | "status" | "humanDecision" | "requested">;

describe("findingAwaitsAuthor", () => {
  const requested = { by: "cesar", at: 1 };
  it.each<[string, FindingFacts, ReviewPhase, boolean]>([
    ["dúvida aberta decidida como bloqueio", { severity: "question", status: "open", humanDecision: "block" }, "fixing", true],
    ["dúvida decidida na rodada do revisor, a caminho do autor", { severity: "question", status: "open", humanDecision: "block" }, "reviewing", true],
    ["sugestão aberta pedida ao autor", { severity: "suggestion", status: "open", requested }, "fixing", true],
    ["sugestão pedida ao autor durante o impasse", { severity: "suggestion", status: "open", requested }, "impasse", true],
    ["travado mantido sem ordem no impasse: ninguém aplica", { severity: "blocking", status: "open", humanDecision: "keep" }, "impasse", false],
    ["achado contestado depois da decisão", { severity: "question", status: "contested", humanDecision: "block" }, "fixing", false],
    ["achado aberto sem decisão", { severity: "blocking", status: "open" }, "fixing", false],
    ["achado retirado", { severity: "question", status: "dropped", humanDecision: "drop" }, "fixing", false],
    ["achado corrigido", { severity: "question", status: "fixed", humanDecision: "block" }, "fixing", false],
    ["achado derrubado pelo revisor", { severity: "refuted", status: "open", humanDecision: "block" }, "fixing", false],
  ])("%s → %s", (_case, finding, phase, expected) => {
    expect(findingAwaitsAuthor(finding, phase)).toBe(expected);
  });
});

describe("findingAwaitsPeople", () => {
  it.each<[string, FindingFacts, ReviewPhase, boolean]>([
    ["aberto sem decisão espera alguém", { severity: "blocking", status: "open" }, "fixing", true],
    ["contestado espera o revisor", { severity: "blocking", status: "contested" }, "fixing", true],
    ["decidido e com o autor não espera ninguém", { severity: "question", status: "open", humanDecision: "block" }, "fixing", false],
    ["travado mantido no impasse continua em pé", { severity: "blocking", status: "open", humanDecision: "keep" }, "impasse", true],
    ["derrubado não conta", { severity: "refuted", status: "open" }, "fixing", false],
    ["resolvido não conta", { severity: "blocking", status: "fixed" }, "fixing", false],
  ])("%s → %s", (_case, finding, phase, expected) => {
    expect(findingAwaitsPeople(finding, phase)).toBe(expected);
  });
});
