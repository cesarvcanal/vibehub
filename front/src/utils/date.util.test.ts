import { describe, expect, it } from "vitest";
import { dateUtils } from "@/utils/date.util";

const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

describe("dateUtils.formatShortDateTime", () => {
  it.each([
    ["en", "1/10/26, 12:00 PM"],
    ["pt-BR", "10/01/2026, 12:00"],
  ])("escreve a data e a hora curtas no idioma %s", (locale, expected) => {
    expect(dateUtils.formatShortDateTime(NOW, locale, "UTC").replace(/\u202f/g, " ")).toBe(expected);
  });
});

describe("dateUtils.readElapsedTime", () => {
  it.each([
    ["menos de um minuto é agora", NOW - 59_000, { unit: "now" }],
    ["um instante no futuro (relógios diferentes) é agora", NOW + 5_000, { unit: "now" }],
    ["um minuto cheio", NOW - MINUTE_MS, { unit: "minutes", value: 1 }],
    ["59 minutos ainda são minutos", NOW - 59 * MINUTE_MS, { unit: "minutes", value: 59 }],
    ["uma hora cheia", NOW - HOUR_MS, { unit: "hours", value: 1 }],
    ["23 horas ainda são horas", NOW - 23 * HOUR_MS - 59 * MINUTE_MS, { unit: "hours", value: 23 }],
    ["um dia cheio", NOW - DAY_MS, { unit: "days", value: 1 }],
    ["dias inteiros, sem arredondar para cima", NOW - 3 * DAY_MS - 23 * HOUR_MS, { unit: "days", value: 3 }],
  ])("%s", (_label, pastInstant, expected) => {
    expect(dateUtils.readElapsedTime(pastInstant, NOW)).toEqual(expected);
  });
});
