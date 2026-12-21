import { afterEach, beforeEach, vi } from "vitest";

export function installStrictlyIncreasingClock(): void {
  const realDateNow = Date.now.bind(Date);
  const clock = { lastReading: 0 };
  beforeEach(() => {
    vi.spyOn(Date, "now").mockImplementation(() => {
      clock.lastReading = Math.max(realDateNow(), clock.lastReading + 1);
      return clock.lastReading;
    });
  });
  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
  });
}
