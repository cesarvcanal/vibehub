const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type ElapsedTime = { unit: "now" } | { unit: "minutes" | "hours" | "days"; value: number };

export const dateUtils = {
  formatShortDateTime(instant: number, locale: string, timeZone?: string): string {
    return new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short", timeZone }).format(new Date(instant));
  },

  readElapsedTime(pastInstant: number, now: number): ElapsedTime {
    const elapsedMs = now - pastInstant;
    if (elapsedMs < MINUTE_MS) return { unit: "now" };
    if (elapsedMs < HOUR_MS) return { unit: "minutes", value: Math.floor(elapsedMs / MINUTE_MS) };
    if (elapsedMs < DAY_MS) return { unit: "hours", value: Math.floor(elapsedMs / HOUR_MS) };
    return { unit: "days", value: Math.floor(elapsedMs / DAY_MS) };
  },
};
