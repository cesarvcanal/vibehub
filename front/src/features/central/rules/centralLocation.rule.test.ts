import { describe, expect, it } from "vitest";
import { centralLocationRule } from "@/features/central/rules/centralLocation.rule";

describe("centralLocationRule", () => {
  it("o endereço da central leva o projeto e a marca da central, e é lido de volta como central aberta", () => {
    const params = centralLocationRule.toSearchParams("p1");
    expect(params.toString()).toBe("project=p1&central=1");
    expect(centralLocationRule.isCentralRequested(params)).toBe(true);
    expect(centralLocationRule.toHref("p1")).toBe("?project=p1&central=1");
  });

  it.each([
    ["sem a marca", "project=p1"],
    ["com a marca vazia", "project=p1&central="],
    ["com outro valor na marca", "project=p1&central=0"],
    ["sem projeto", "central=1"],
    ["com um card aberto, que tem precedência", "project=p1&card=c1&central=1"],
  ])("endereço %s não pede a central", (_case, query) => {
    expect(centralLocationRule.isCentralRequested(new URLSearchParams(query))).toBe(false);
  });
});
