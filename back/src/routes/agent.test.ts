import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

let dir = "";
let app: FastifyInstance;
let cookie = "";

const setAccountToken = vi.fn();
const removeAccountToken = vi.fn();
const accountsTokenStatus = vi.fn();
const applyMcpsEverywhere = vi.fn();
const setMcpSecretById = vi.fn();
const deleteMcpSecrets = vi.fn();
const applyBrainEverywhere = vi.fn();
const applyPluginsEverywhere = vi.fn();
const pluginCatalog = vi.fn();
const importSessions = vi.fn();
const allAccountsUsage = vi.fn();

async function boot(): Promise<FastifyInstance> {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "";
  env.config.sessionSecret = "";
  env.config.insecureCookies = true;
  vi.doMock("../runtime/runner.js", () => ({
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "token"),
    statusUrl: () => "http://vibehub:3010/api/runner/status",
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true,
      container: "vibehub-runner", host: "this machine",
    })),
  }));
  vi.doMock("../services/accounts/token.js", () => ({
    setAccountToken, removeAccountToken, accountsTokenStatus,
  }));
  vi.doMock("../services/mcp/mcp.js", async () => {
    const actual = await vi.importActual<typeof import("../services/mcp/mcp.js")>("../services/mcp/mcp.js");
    return { ...actual, applyMcpsEverywhere, setMcpSecretById, deleteMcpSecrets };
  });
  vi.doMock("../services/brain/brain.js", async () => {
    const actual = await vi.importActual<typeof import("../services/brain/brain.js")>("../services/brain/brain.js");
    return { ...actual, applyBrainEverywhere };
  });
  vi.doMock("../services/plugins/plugins.js", async () => {
    const actual = await vi.importActual<typeof import("../services/plugins/plugins.js")>("../services/plugins/plugins.js");
    return { ...actual, applyPluginsEverywhere, pluginCatalog };
  });
  vi.doMock("../services/import/import.js", () => ({ importSessions }));
  vi.doMock("../services/accounts/usage.js", () => ({ allAccountsUsage }));
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-agent-"));
  vi.clearAllMocks();
  app = await boot();
  const res = await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  });
  cookie = `vibehub_session=${res.cookies.find((c) => c.name === "vibehub_session")?.value ?? ""}`;
});
afterEach(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

describe("account tokens", () => {
  it("stores a long-lived token", async () => {
    setAccountToken.mockResolvedValueOnce({ runners: 1 });
    const res = await app.inject({
      method: "POST", url: "/api/accounts/work/token", headers: { cookie }, payload: { token: "sk-ant-x" },
    });
    expect(res.statusCode).toBe(200);
    expect(setAccountToken).toHaveBeenCalledWith("work", "sk-ant-x");
  });

  it("400s a malformed token and 502s an unreachable runner", async () => {
    setAccountToken.mockRejectedValueOnce(new Error("token does not look like a Claude OAuth token"));
    expect((await app.inject({
      method: "POST", url: "/api/accounts/work/token", headers: { cookie }, payload: { token: "nope" },
    })).statusCode).toBe(400);

    setAccountToken.mockRejectedValueOnce(new Error("the runner is unreachable"));
    expect((await app.inject({
      method: "POST", url: "/api/accounts/work/token", headers: { cookie }, payload: { token: "sk-ant-x" },
    })).statusCode).toBe(502);
  });

  it("removes a token and reports which accounts have one", async () => {
    removeAccountToken.mockResolvedValueOnce({ runners: 1 });
    expect((await app.inject({ method: "DELETE", url: "/api/accounts/work/token", headers: { cookie } })).statusCode).toBe(200);
    accountsTokenStatus.mockResolvedValueOnce({ bySlug: { work: true }, defaultHasToken: false });
    const res = await app.inject({ method: "GET", url: "/api/accounts/tokens", headers: { cookie } });
    expect(res.json()).toEqual({ bySlug: { work: true }, defaultHasToken: false });
  });

  it("never echoes the token back", async () => {
    setAccountToken.mockResolvedValueOnce({ runners: 1 });
    const res = await app.inject({
      method: "POST", url: "/api/accounts/work/token", headers: { cookie }, payload: { token: "sk-ant-secret" },
    });
    expect(res.body).not.toContain("sk-ant-secret");
  });
});

describe("account usage", () => {
  it("reports the plan usage per account, session-protected", async () => {
    const body = {
      bySlug: {
        default: {
          available: true,
          fiveHour: { utilization: 31, resetsAt: "2026-08-22T18:00:00Z" },
          sevenDay: { utilization: 12, resetsAt: "2026-08-27T00:00:00Z" },
          sevenDayOpus: { utilization: 74, resetsAt: "2026-08-27T00:00:00Z" },
          fetchedAt: 1,
        },
        tech: { available: false, error: "no_credentials", fetchedAt: 1 },
      },
      fetchedAt: 1,
    };
    allAccountsUsage.mockResolvedValueOnce(body);
    const res = await app.inject({ method: "GET", url: "/api/accounts/usage", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(body);

    // No session, no numbers — this says how much of a paid plan is left.
    expect((await app.inject({ method: "GET", url: "/api/accounts/usage" })).statusCode).toBe(401);
  });
});

describe("mcps", () => {
  it("round-trips an MCP server", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "playwright", kind: "stdio", command: "npx", args: ["playwright-mcp"] },
    });
    expect(created.statusCode).toBe(200);
    const list = await app.inject({ method: "GET", url: "/api/mcps", headers: { cookie } });
    expect(list.json().mcps).toHaveLength(1);
    await app.inject({ method: "DELETE", url: `/api/mcps/${created.json().mcp.id}`, headers: { cookie } });
    expect((await app.inject({ method: "GET", url: "/api/mcps", headers: { cookie } })).json().mcps).toHaveLength(0);
  });

  it("rejects an MCP name with shell metacharacters", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "bad; rm -rf /", kind: "stdio", command: "npx" },
    });
    expect(res.statusCode).toBe(400);
    // a rejected write never reaches the runner
    expect(applyMcpsEverywhere).not.toHaveBeenCalled();
  });

  it("AUTO-APPLIES on every MCP write: create, delete and secret", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "playwright", kind: "stdio", command: "npx", envKeys: ["API_TOKEN"] },
    });
    expect(created.json()).toMatchObject({ applied: true, restarted: 0, pending: 0 });
    const id = created.json().mcp.id as string;

    // the secret is the moment the MCP becomes usable — it applies again
    const secret = await app.inject({
      method: "POST", url: `/api/mcps/${id}/secret`, headers: { cookie }, payload: { key: "API_TOKEN", value: "v" },
    });
    expect(secret.json()).toEqual({ ok: true, applied: true, restarted: 0, pending: 0 });
    expect(secret.body).not.toContain("\"v\"");

    const removed = await app.inject({ method: "DELETE", url: `/api/mcps/${id}`, headers: { cookie } });
    expect(removed.json()).toMatchObject({ applied: true, restarted: 0, pending: 0 });
    expect(applyMcpsEverywhere).toHaveBeenCalledTimes(3);
  });

  it("DELETE really drops the MCP: out of every profile AND its secrets out of the vault", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "erp", kind: "stdio", command: "npx", envKeys: ["ERP_TOKEN"] },
    });
    const id = created.json().mcp.id as string;
    applyMcpsEverywhere.mockClear();

    const res = await app.inject({ method: "DELETE", url: `/api/mcps/${id}`, headers: { cookie } });

    expect(res.statusCode).toBe(200);
    // Re-applying the remaining MCPs never touches the deleted one: it has to be removed by name,
    // or its token stays in every profile's .claude.json. The board records that debt, and the
    // apply pays it (services/mcp: dropDeletedMcps).
    const registry = await import("../services/board/registry.js");
    expect((await registry.owedMcpDrops()).map((d) => d.name)).toEqual(["erp"]);
    expect(applyMcpsEverywhere).toHaveBeenCalledTimes(1);
    expect(deleteMcpSecrets).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });

  it("DELETE forgets the secrets even when the runner is down", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "erp", kind: "stdio", command: "npx", envKeys: ["ERP_TOKEN"] },
    });
    const id = created.json().mcp.id as string;
    applyMcpsEverywhere.mockRejectedValueOnce(new Error("the runner is not running"));

    const res = await app.inject({ method: "DELETE", url: `/api/mcps/${id}`, headers: { cookie } });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: false });
    expect(deleteMcpSecrets).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });

  it("an MCP save SURVIVES an unreachable runner — the write is persisted, applied is false", async () => {
    applyMcpsEverywhere.mockRejectedValueOnce(new Error("the runner is not running"));
    const res = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "playwright", kind: "stdio", command: "npx" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: false, restarted: 0, pending: 0 });
    // the MCP is really there: the apply is best-effort, the save is not
    expect((await app.inject({ method: "GET", url: "/api/mcps", headers: { cookie } })).json().mcps).toHaveLength(1);
  });

  it("applies every MCP to every profile", async () => {
    applyMcpsEverywhere.mockResolvedValueOnce({ runners: 1, mcps: 3 });
    const res = await app.inject({ method: "POST", url: "/api/mcps/apply", headers: { cookie } });
    expect(res.json()).toEqual({ ok: true, runners: 1, mcps: 3 });
  });

  it("reports which declared secrets already have a value, without the values", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/mcps", headers: { cookie },
      payload: { name: "playwright", kind: "stdio", command: "npx", envKeys: ["API_TOKEN"] },
    });
    const id = created.json().mcp.id as string;
    const res = await app.inject({ method: "GET", url: "/api/mcps/secrets", headers: { cookie } });
    expect(res.json()).toEqual({ byMcp: { [id]: { API_TOKEN: false } } });
    expect(res.body).not.toContain("value");
  });

  it("404s a secret for an unknown MCP", async () => {
    setMcpSecretById.mockRejectedValueOnce(new Error("MCP not found"));
    const res = await app.inject({
      method: "POST", url: "/api/mcps/ghost/secret", headers: { cookie }, payload: { key: "TOKEN", value: "x" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("400s a secret the MCP never declared", async () => {
    setMcpSecretById.mockRejectedValueOnce(new Error("'EVIL' is not an env var or header declared by MCP 'x'"));
    const res = await app.inject({
      method: "POST", url: "/api/mcps/abc/secret", headers: { cookie }, payload: { key: "EVIL", value: "x" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("brain", () => {
  it("reads, writes and resets the shared instructions", async () => {
    const initial = (await app.inject({ method: "GET", url: "/api/brain", headers: { cookie } })).json();
    expect(initial).toHaveProperty("text");

    const saved = await app.inject({
      method: "POST", url: "/api/brain", headers: { cookie }, payload: { text: "# House rules\nBe brief." },
    });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/brain", headers: { cookie } })).json().text)
      .toContain("House rules");

    await app.inject({ method: "DELETE", url: "/api/brain", headers: { cookie } });
    expect((await app.inject({ method: "GET", url: "/api/brain", headers: { cookie } })).json().text)
      .not.toContain("House rules");
  });

  it("AUTO-APPLIES on save and on reset, reporting what the staggered restart did", async () => {
    const saved = await app.inject({
      method: "POST", url: "/api/brain", headers: { cookie }, payload: { text: "# House rules" },
    });
    expect(saved.json()).toMatchObject({ applied: true, restarted: 0, pending: 0 });
    expect(saved.json().text).toContain("House rules");

    const reset = await app.inject({ method: "DELETE", url: "/api/brain", headers: { cookie } });
    expect(reset.json()).toMatchObject({ applied: true, restarted: 0, pending: 0 });
    expect(applyBrainEverywhere).toHaveBeenCalledTimes(2);
  });

  it("a brain save SURVIVES an unreachable runner — the text is persisted, applied is false", async () => {
    applyBrainEverywhere.mockRejectedValueOnce(new Error("the runner is not provisioned"));
    const res = await app.inject({
      method: "POST", url: "/api/brain", headers: { cookie }, payload: { text: "# Offline rules" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: false, restarted: 0, pending: 0 });
    // the edit did NOT disappear: "apply now" stays as the path that fails loudly
    expect((await app.inject({ method: "GET", url: "/api/brain", headers: { cookie } })).json().text)
      .toContain("Offline rules");
  });

  it("an INVALID brain text is still a 400 — the auto-apply never runs", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/brain", headers: { cookie }, payload: { text: "   " },
    });
    expect(res.statusCode).toBe(400);
    expect(applyBrainEverywhere).not.toHaveBeenCalled();
  });

  it("pushes the brain into every profile", async () => {
    applyBrainEverywhere.mockResolvedValueOnce({ runners: 1, bytes: 120 });
    const res = await app.inject({ method: "POST", url: "/api/brain/apply", headers: { cookie } });
    expect(res.json()).toEqual({ ok: true, runners: 1, bytes: 120 });
  });
});

describe("project brain", () => {
  /** The board is real: a project created through its own route, so the id is a genuine one. */
  async function makeProject(name = "erp-aux"): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } });
    return res.json().project.id as string;
  }

  it("round-trips one project's brain WITHOUT touching the global or another project's", async () => {
    const p1 = await makeProject("alpha");
    const p2 = await makeProject("beta");

    expect((await app.inject({ method: "GET", url: `/api/brain/projects/${p1}`, headers: { cookie } })).json())
      .toEqual({ text: "" });

    const saved = await app.inject({
      method: "POST", url: `/api/brain/projects/${p1}`, headers: { cookie }, payload: { text: "# Só do alpha" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ text: "# Só do alpha", applied: true });

    expect((await app.inject({ method: "GET", url: `/api/brain/projects/${p1}`, headers: { cookie } })).json().text)
      .toBe("# Só do alpha");
    expect((await app.inject({ method: "GET", url: `/api/brain/projects/${p2}`, headers: { cookie } })).json().text)
      .toBe("");
    expect((await app.inject({ method: "GET", url: "/api/brain", headers: { cookie } })).json().text)
      .not.toContain("Só do alpha");
    // the GLOBAL apply is not part of a project save
    expect(applyBrainEverywhere).not.toHaveBeenCalled();
  });

  it("an EMPTY save clears the project brain", async () => {
    const p1 = await makeProject("alpha");
    await app.inject({ method: "POST", url: `/api/brain/projects/${p1}`, headers: { cookie }, payload: { text: "x" } });
    const cleared = await app.inject({
      method: "POST", url: `/api/brain/projects/${p1}`, headers: { cookie }, payload: { text: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/brain/projects/${p1}`, headers: { cookie } })).json())
      .toEqual({ text: "" });
  });

  it("404s an unknown project and 400s a text that would break the heredoc", async () => {
    expect((await app.inject({ method: "GET", url: "/api/brain/projects/nope", headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({
      method: "POST", url: "/api/brain/projects/nope", headers: { cookie }, payload: { text: "x" },
    })).statusCode).toBe(404);

    const p1 = await makeProject("alpha");
    expect((await app.inject({
      method: "POST", url: `/api/brain/projects/${p1}`, headers: { cookie }, payload: { text: "a\nVIBEHUB_BRAIN\nb" },
    })).statusCode).toBe(400);
  });

  it("the manual re-push reports the worktrees it wrote", async () => {
    const p1 = await makeProject("alpha");
    const res = await app.inject({ method: "POST", url: `/api/brain/projects/${p1}/apply`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, cards: 0, bytes: 0 }); // no cards yet — nothing to write
  });
});

describe("plugins (the Skills screen)", () => {
  it("serves the official catalogue as the runner answered it", async () => {
    pluginCatalog.mockResolvedValueOnce({
      marketplace: "claude-plugins-official",
      plugins: [{ name: "code-review", description: "Reviews diffs", installed: [], wanted: false }],
    });
    const res = await app.inject({ method: "GET", url: "/api/plugins", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().plugins.map((p: { name: string }) => p.name)).toEqual(["code-review"]);
  });

  it("a runner that cannot list is a 502, not an empty marketplace", async () => {
    pluginCatalog.mockRejectedValueOnce(new Error("the runner is not running"));
    const res = await app.inject({ method: "GET", url: "/api/plugins", headers: { cookie } });
    expect(res.statusCode).toBe(502);
  });

  it("installing adds to the wanted list and AUTO-APPLIES; removing takes it off the same way", async () => {
    const on = await app.inject({ method: "POST", url: "/api/plugins/code-review", headers: { cookie } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ enabled: ["code-review"], applied: true, restarted: 0, pending: 0 });

    const again = await app.inject({ method: "POST", url: "/api/plugins/code-review", headers: { cookie } });
    expect(again.json().enabled).toEqual(["code-review"]); // idempotent

    const off = await app.inject({ method: "DELETE", url: "/api/plugins/code-review", headers: { cookie } });
    expect(off.json()).toMatchObject({ enabled: [], applied: true });
    expect(applyPluginsEverywhere).toHaveBeenCalledTimes(3);
  });

  it("a name that could be a shell argument is a 400 and never reaches the apply", async () => {
    for (const bad of ["a;rm", "..%2F..", "x y", "$(id)"]) {
      const res = await app.inject({ method: "POST", url: `/api/plugins/${encodeURIComponent(bad)}`, headers: { cookie } });
      expect(res.statusCode, bad).toBe(400);
    }
    expect(applyPluginsEverywhere).not.toHaveBeenCalled();
  });

  it("the list SURVIVES an unreachable runner — the plugin stays wanted, applied is false", async () => {
    applyPluginsEverywhere.mockRejectedValueOnce(new Error("the runner is not provisioned"));
    const res = await app.inject({ method: "POST", url: "/api/plugins/superpowers", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: ["superpowers"], applied: false });
  });

  it("the manual apply fails loudly", async () => {
    applyPluginsEverywhere.mockResolvedValueOnce({ profiles: 2, plugins: 1 });
    const ok = await app.inject({ method: "POST", url: "/api/plugins/apply", headers: { cookie } });
    expect(ok.json()).toEqual({ ok: true, profiles: 2, plugins: 1 });

    applyPluginsEverywhere.mockRejectedValueOnce(new Error("the runner is not running"));
    const down = await app.inject({ method: "POST", url: "/api/plugins/apply", headers: { cookie } });
    expect(down.statusCode).toBe(502);
  });
});

describe("import", () => {
  it("adopts staged sessions as cards", async () => {
    importSessions.mockResolvedValueOnce({ results: [], created: 2, skipped: 1, failed: 0 });
    const res = await app.inject({
      method: "POST", url: "/api/import", headers: { cookie },
      payload: { items: [{ repo: "octocat/hello", title: "a session", sessionId: "u-1" }] },
    });
    expect(res.json()).toMatchObject({ created: 2, skipped: 1 });
    // The importer must be handed the workspace's own cwd derivation, not build paths itself.
    expect(typeof importSessions.mock.calls[0]?.[1]).toBe("function");
  });

  it("502s when the runner is not ready", async () => {
    importSessions.mockRejectedValueOnce(new Error("the runner is not provisioned — set it up before importing"));
    const res = await app.inject({
      method: "POST", url: "/api/import", headers: { cookie }, payload: { items: [] },
    });
    expect(res.statusCode).toBe(502);
  });
});

describe("agent routes require a session", () => {
  it("401s without a cookie", async () => {
    for (const [method, url] of [["GET", "/api/brain"], ["GET", "/api/mcps"], ["POST", "/api/mcps"],
      ["POST", "/api/mcps/apply"], ["GET", "/api/plugins"], ["POST", "/api/plugins/code-review"],
      ["DELETE", "/api/plugins/code-review"], ["POST", "/api/plugins/apply"], ["POST", "/api/import"]] as const) {
      expect((await app.inject({ method, url })).statusCode, url).toBe(401);
    }
  });
});
