import { describe, expect, it } from "vitest";
import { guestLinkRule } from "@/features/auth/rules/guestLink.rule";

const TOKEN = "a".repeat(43);

describe("guestLinkRule", () => {
  it("o link leva o token no fragmento, que nunca vai ao servidor", () => {
    expect(guestLinkRule.buildGuestUrl("https://vibehub.example", TOKEN)).toBe(`https://vibehub.example/guest#${TOKEN}`);
  });

  it.each([
    [`#${TOKEN}`, TOKEN],
    ["", null],
    ["#curto", null],
    [`#${TOKEN}x`, null],
    [`#${"a".repeat(42)}!`, null],
  ])("lê o token de %s", (hash, expected) => {
    expect(guestLinkRule.readTokenFromHash(hash)).toBe(expected);
  });

});
