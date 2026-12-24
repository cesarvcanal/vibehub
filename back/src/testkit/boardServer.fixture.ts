import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { onTestFinished, vi } from "vitest";
import { mockHostExecutor, type FakePipeCommand, type FakeRunScript } from "./fakeHost.js";
import { sessionCookie } from "./sessionCookie.js";

const PASSWORD = "supersecret";

export interface BoardServer {
  app: FastifyInstance;
  runnerScripts: string[];
  ownerCookie: string;
  addMember(username: string): Promise<{ id: string; cookie: string }>;
  createProject(name: string): Promise<string>;
  shareProject(projectId: string, userId: string, level: "work" | "view"): Promise<void>;
}

export async function bootBoardServer(opts: { pipeCommand?: FakePipeCommand; runScript?: FakeRunScript } = {}): Promise<BoardServer> {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-board-server-"));
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "";
  env.config.sessionSecret = "";
  env.config.insecureCookies = true;
  vi.doMock("../runtime/runner.js", async () => ({
    ...(await vi.importActual<typeof import("../runtime/runner.js")>("../runtime/runner.js")),
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "runner-token"),
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true, container: "vibehub-runner", host: "this machine",
    })),
  }));
  const runnerScripts: string[] = [];
  mockHostExecutor(async (script) => {
    runnerScripts.push(script);
    return opts.runScript ? await opts.runScript(script) : { stdout: "", stderr: "" };
  }, opts.pipeCommand);
  const { buildServer } = await import("../server.js");
  const app = await buildServer();
  await app.ready();
  onTestFinished(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const ownerCookie = sessionCookie(
    await app.inject({ method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: PASSWORD } }),
  );
  return {
    app,
    runnerScripts,
    ownerCookie,
    async addMember(username) {
      const created = await app.inject({
        method: "POST", url: "/api/users", headers: { cookie: ownerCookie }, payload: { username, password: PASSWORD, role: "member" },
      });
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: PASSWORD } });
      return { id: created.json().user.id as string, cookie: sessionCookie(login) };
    },
    async createProject(name) {
      const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: ownerCookie }, payload: { name } });
      return created.json().project.id as string;
    },
    async shareProject(projectId, userId, level) {
      await app.inject({
        method: "POST", url: `/api/projects/${projectId}/shares`, headers: { cookie: ownerCookie }, payload: { userId, level },
      });
    },
  };
}
