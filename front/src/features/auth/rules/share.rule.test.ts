import { describe, expect, it } from "vitest";
import { shareRule } from "@/features/auth/rules/share.rule";

describe("shareRule.canShareCard", () => {
  it.each([
    ["o dono da instalação", { ownerUserId: "u9" }, { id: "u1" }, true, true],
    ["quem criou o card", { ownerUserId: "u2" }, { id: "u2" }, false, true],
    ["um membro com o card compartilhado", { ownerUserId: "u9" }, { id: "u2" }, false, false],
    ["ninguém logado", { ownerUserId: "u9" }, null, false, false],
    ["a central, nem pelo dono", { ownerUserId: "u1", central: true as const }, { id: "u1" }, true, false],
  ])("%s", (_who, card, user, isOwner, expected) => {
    expect(shareRule.canShareCard(card, user, isOwner)).toBe(expected);
  });
});
