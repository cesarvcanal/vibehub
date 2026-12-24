import { readFileSync } from "node:fs";

const packageManifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
if (typeof packageManifest.version !== "string" || packageManifest.version === "") {
  throw new Error("the back's package.json declares no version");
}

export const APP_VERSION = packageManifest.version;
