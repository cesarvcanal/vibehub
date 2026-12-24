import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { APP_VERSION } from "./appVersion.config.js";

describe("versão do back", () => {
  it("é a que o package.json do back declara", () => {
    const declared = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
    expect(APP_VERSION).toBe(declared);
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
