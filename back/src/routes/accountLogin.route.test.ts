import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockHostExecutor } from "../testkit/fakeHost.js";
import { sessionCookie } from "../testkit/sessionCookie.js";

vi.setConfig({ testTimeout: 30_000 });

const USAGE_BODY = { seven_day: { utilization: 12, resets_at: "2026-12-20T00:00:00Z" } };
const LIVE_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-NEW", refreshToken: "rt", expiresAt: Date.now() + 8 * 3_600_000 } });

async function boot(readCredentials: () => Promise<{ stdout: string; stderr: string }>, { boardReadFails = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-account-login-routes-"));
  vi.resetModules();
  const env = await import("../config/env.js");
  Object.assign(env.config, { dataDir, secretKey: "", sessionSecret: "", insecureCookies: true });
  env.config.runner.container = "vibehub-runner";
  mockHostExecutor(vi.fn(readCredentials));
  vi.doMock("../runtime/runner.js", () => ({
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "runner-token"),
  }));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => USAGE_BODY, headers: new Headers() })));
  if (boardReadFails) {
    vi.doMock("../services/board/registry.js", async () => {
      const actual = await vi.importActual<typeof import("../services/board/registry.js")>("../services/board/registry.js");
      return { ...actual, listAllCards: vi.fn(async () => { throw new Error("board.json unreadable"); }) };
    });
  }
  const { buildServer } = await import("../server.js");
  const app = await buildServer();
  await app.ready();
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    vi.doUnmock("../services/board/registry.js");
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const registry = await import("../services/board/registry.js");
  await registry.createAccount({ name: "mussa" });
  const owner = sessionCookie(await app.inject({ method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" } }));
  await app.inject({ method: "POST", url: "/api/users", headers: { cookie: owner }, payload: { username: "alex", password: "supersecret", role: "member" } });
  const member = sessionCookie(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alex", password: "supersecret" } }));
  const confirm = (slug: string, cookie: string) => app.inject({ method: "POST", url: `/api/accounts/${slug}/login/confirm`, headers: { cookie } });
  return { owner, member, confirm };
}

describe("POST /api/accounts/:slug/login/confirm", () => {
  it.each([
    { scenario: "login concluído", credentials: LIVE_LOGIN, loggedIn: true },
    { scenario: "login não concluído", credentials: "", loggedIn: false },
  ])("o dono confirma o login da conta: $scenario", async ({ credentials, loggedIn }) => {
    const { owner, confirm } = await boot(async () => ({ stdout: credentials, stderr: "" }));
    const res = await confirm("mussa", owner);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ loggedIn });
  });

  it("a conta padrão também se confirma", async () => {
    const { owner, confirm } = await boot(async () => ({ stdout: LIVE_LOGIN, stderr: "" }));
    expect((await confirm("default", owner)).json()).toEqual({ loggedIn: true });
  });

  it("membro não confirma login de conta", async () => {
    const { member, confirm } = await boot(async () => ({ stdout: LIVE_LOGIN, stderr: "" }));
    expect((await confirm("mussa", member)).statusCode).toBe(403);
  });

  it.each([
    { scenario: "conta inexistente", slug: "ghost", status: 404 },
    { scenario: "slug inválido", slug: "A_B", status: 400 },
  ])("$scenario responde $status", async ({ slug, status }) => {
    const { owner, confirm } = await boot(async () => ({ stdout: LIVE_LOGIN, stderr: "" }));
    const res = await confirm(slug, owner);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toHaveProperty("error");
  });

  it("runner fora do ar responde 502, sem dizer que a conta está deslogada", async () => {
    const { owner, confirm } = await boot(async () => { throw new Error("docker: no such container"); });
    const res = await confirm("mussa", owner);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "could not read the account login in the runner" });
  });

  it.each([
    { scenario: "a Anthropic limitando consultas", answer: async () => ({ ok: false, status: 429, json: async () => ({ error: { type: "rate_limit_error" } }), headers: new Headers() }) },
    { scenario: "a Anthropic fora do alcance", answer: async () => { throw new TypeError("fetch failed"); } },
  ])("$scenario responde 503 'não deu para conferir', nunca 'deslogado'", async ({ answer }) => {
    const { owner, confirm } = await boot(async () => ({ stdout: LIVE_LOGIN, stderr: "" }));
    vi.stubGlobal("fetch", vi.fn(answer));
    const res = await confirm("mussa", owner);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "could not check the account login with Anthropic right now" });
  });

  it("falha que não é do runner nem da Anthropic responde 500 no formato do projeto, sem a mensagem interna", async () => {
    const { owner, confirm } = await boot(async () => ({ stdout: LIVE_LOGIN, stderr: "" }), { boardReadFails: true });
    const res = await confirm("mussa", owner);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "could not confirm the account login" });
    expect(res.body).not.toContain("board.json");
  });
});
