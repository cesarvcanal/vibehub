import { onTestFinished } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ISOLATED_GIT_CONFIG = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
} as const;

export async function createGitSandbox(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const gitEnv = { ...env, ...ISOLATED_GIT_CONFIG };
  const sh = (script: string) => execFileSync("bash", ["-c", script], { cwd: root, encoding: "utf8", env: gitEnv });
  const commit = (message: string) => `git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${message}`;
  return { root, sh, commit };
}
