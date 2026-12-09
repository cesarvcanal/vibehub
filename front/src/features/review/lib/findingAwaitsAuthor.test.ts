import { describe, expect, it } from "vitest";
import type { Finding } from "@/api/types";
import { findingAwaitsAuthor } from "@/features/review/lib/findingAwaitsAuthor";

describe("findingAwaitsAuthor", () => {
  const requested = { by: "cesar", at: 1 };
  it.each<[string, Pick<Finding, "status" | "humanDecision" | "requested">, boolean]>([
    ["dúvida aberta decidida como bloqueio", { status: "open", humanDecision: "block" }, true],
    ["travado aberto mantido por uma pessoa", { status: "open", humanDecision: "keep" }, true],
    ["sugestão aberta pedida ao autor", { status: "open", requested }, true],
    ["achado contestado depois da decisão", { status: "contested", humanDecision: "block" }, false],
    ["achado aberto sem decisão", { status: "open" }, false],
    ["achado retirado", { status: "dropped", humanDecision: "drop" }, false],
    ["achado corrigido", { status: "fixed", humanDecision: "block" }, false],
  ])("%s → %s", (_case, finding, expected) => {
    expect(findingAwaitsAuthor(finding)).toBe(expected);
  });
});
