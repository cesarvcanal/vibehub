import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * PLAN USAGE PER ACCOUNT. What is actually dangerous here — and therefore what is pinned:
 *  - the access token never reaches a log line, the response, or argv;
 *  - the docker command is READ-ONLY and fully quoted; the only write is Claude Code renewing an
 *    expired login itself (`auth status`), so an idle account still reads;
 *  - a profile logged in only by setup-token (no `claudeAiOauth`) is read off an inference call's
 *    rate-limit headers with the vault token — and is `no_credentials`, not a crash, without one;
 *  - a 429 backs off exponentially and keeps serving the last good numbers as stale;
 *  - a fresh reading is served from cache instead of hitting runner or network again.
 * The board is REAL (temp data dir); the host executor and `fetch` are mocked.
 */

vi.mock("../../runtime/host.js", async (orig) => ({
  ...(await orig<typeof import("../../runtime/host.js")>()),
  hostExecutor: vi.fn(),
}));

const ACCESS_TOKEN = "sk-ant-oat-ACCESSTOKEN-do-not-leak-1234567890";

/** The access token Claude Code writes after renewing an expired one. */
const RENEWED_TOKEN = "sk-ant-oat-RENEWED-do-not-leak-1122334455";

/** Claude Code's access tokens live 8h; a login in use is renewed before that. */
const LOGIN_TTL_MS = 8 * 3_600_000;

/** A `.credentials.json` as Claude Code writes it after an interactive `/login`. */
function credentials(token = ACCESS_TOKEN, expiresAt = Date.now() + LOGIN_TTL_MS): string {
  return JSON.stringify({
    claudeAiOauth: { accessToken: token, refreshToken: "rt", expiresAt, scopes: ["user:profile"] },
  });
}

/** The same login once its access token has expired — what an account nobody used for 8h holds. */
const EXPIRED_CREDENTIALS = credentials(ACCESS_TOKEN, Date.now() - 60_000);

/** The runner holds an expired login, and the renewal exec prints `afterRenewal`. */
function renewsTo(afterRenewal: string) {
  runScript
    .mockResolvedValueOnce({ stdout: EXPIRED_CREDENTIALS, stderr: "" })
    .mockResolvedValueOnce({ stdout: afterRenewal, stderr: "" });
}

/** The payload of a profile set up ONLY with a long-lived setup-token: no `claudeAiOauth` at all. */
const MCP_ONLY_CREDENTIALS = JSON.stringify({ mcpOAuth: { "some-server": { accessToken: "x" } } });

const USAGE_BODY = {
  five_hour: { utilization: 31.4, resets_at: "2026-08-22T18:00:00Z" },
  seven_day: { utilization: 12, resets_at: "2026-08-27T00:00:00Z" },
  seven_day_opus: { utilization: 74, resets_at: "2026-08-27T00:00:00Z" },
};

let dir = "";
let runScript: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
let logged: string[] = [];

const LONG_LIVED = "sk-ant-oat01-LONGLIVED-do-not-leak-0987654321";

/** An HTTP answer shaped the way `fetch` returns one. */
function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers(headers) };
}

/** The plan headers of an inference answer, as the API sent them during development. */
const PLAN_HEADERS = {
  "anthropic-ratelimit-unified-5h-utilization": "0.07",
  "anthropic-ratelimit-unified-5h-reset": "1792434600",
  "anthropic-ratelimit-unified-7d-utilization": "0.4",
  "anthropic-ratelimit-unified-7d-reset": "1792990800",
};

/** Puts a long-lived `setup-token` in the vault for `slug`, as `setAccountToken` would. */
async function storeLongLived(slug: string) {
  const { secretSet } = await import("../../secrets/vault.js");
  const { accountTokenKey } = await import("./token.js");
  await secretSet(accountTokenKey(slug), LONG_LIVED);
}

async function fresh(stdout = credentials()) {
  vi.resetModules();
  logged = [];
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "test-key";
  env.config.runner.container = "vibehub-runner";

  const host = await import("../../runtime/host.js");
  runScript = vi.fn(async () => ({ stdout, stderr: "" }));
  vi.mocked(host.hostExecutor).mockReturnValue({
    kind: "local", label: "this machine", runScript,
    ptyCommand: () => ({ file: "bash", args: [] }),
  } as unknown as import("../../runtime/host.js").HostExecutor);

  // Every log line this module writes is captured, so a test can assert the token is in none.
  const { logger } = await import("../../utils/logger.js");
  for (const level of ["info", "warn", "error", "debug"] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
      logged.push(args.map((a) => JSON.stringify(a)).join(" "));
    }) as never);
  }

  fetchMock = vi.fn(async () => response(200, USAGE_BODY));
  vi.stubGlobal("fetch", fetchMock);

  const usage = await import("./usage.js");
  usage.resetUsageCache();
  return { usage, registry: await import("../board/registry.js") };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-usage-"));
  vi.clearAllMocks();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe("pure parsing", () => {
  it("reads the Claude Code access token and its expiry, and only that login", async () => {
    const { usage } = await fresh();
    expect(usage.parseLogin(credentials(ACCESS_TOKEN, 1_000))).toEqual({ accessToken: ACCESS_TOKEN, expiresAt: 1_000 });
    // An expiry Claude Code did not write is unknown, not "expired": the endpoint gets to say.
    expect(usage.parseLogin(JSON.stringify({ claudeAiOauth: { accessToken: "t" } }))).toEqual({
      accessToken: "t",
      expiresAt: null,
    });
    // A setup-token profile: the file exists, the block does not.
    expect(usage.parseLogin(MCP_ONLY_CREDENTIALS)).toBeUndefined();
    expect(usage.parseLogin("")).toBeUndefined();
    expect(usage.parseLogin("not json at all")).toBeUndefined();
    expect(usage.parseLogin(JSON.stringify({ claudeAiOauth: { accessToken: "   " } }))).toBeUndefined();
  });

  it("clamps utilization and tolerates a window the payload did not send", async () => {
    const { usage } = await fresh();
    expect(usage.parseWindow({ utilization: 140, resets_at: "x" })).toEqual({ utilization: 100, resetsAt: "x" });
    expect(usage.parseWindow({ utilization: -3 })).toEqual({ utilization: 0, resetsAt: null });
    expect(usage.parseWindow({ resets_at: "x" })).toBeUndefined();
    expect(usage.parseUsage({ five_hour: { utilization: 5 } })).toEqual({ fiveHour: { utilization: 5, resetsAt: null } });
    expect(usage.parseUsage({ nothing: true })).toBeUndefined();
  });

  it("classifies a failure by what the operator can do about it", async () => {
    const { usage } = await fresh();
    expect(usage.classifyFailure(429, { error: { type: "rate_limit_error" } })).toBe("rate_limited");
    // A rate-limit envelope at any status is still the endpoint throttling US.
    expect(usage.classifyFailure(200, { error: { type: "rate_limit_error" } })).toBe("rate_limited");
    expect(usage.classifyFailure(401, null)).toBe("unauthorized");
    expect(usage.classifyFailure(403, null)).toBe("unauthorized");
    expect(usage.classifyFailure(400, { error: { type: "invalid_request", message: "missing scope user:profile" } }))
      .toBe("unauthorized");
    expect(usage.classifyFailure(500, null)).toBe("unreachable");
  });

  it("reads the plan windows off the rate-limit headers: fraction → %, epoch seconds → ISO", async () => {
    const { usage } = await fresh();
    expect(usage.parseRateLimitHeaders(new Headers(PLAN_HEADERS))).toEqual({
      fiveHour: { utilization: 7, resetsAt: "2026-10-19T18:30:00.000Z" },
      sevenDay: { utilization: 40, resetsAt: "2026-10-26T05:00:00.000Z" },
    });
    expect(
      usage.parseRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-7d_opus-utilization": "2" })),
    ).toEqual({ sevenDayOpus: { utilization: 100, resetsAt: null } });
    expect(usage.parseRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "" }))).toBeUndefined();
    expect(usage.parseRateLimitHeaders(new Headers({ "x-other": "1" }))).toBeUndefined();
  });

  it("backs off 2min, 4min, 8min… capped at 30min", async () => {
    const { usage } = await fresh();
    expect(usage.backoffMs(1)).toBe(120_000);
    expect(usage.backoffMs(2)).toBe(240_000);
    expect(usage.backoffMs(3)).toBe(480_000);
    expect(usage.backoffMs(4)).toBe(960_000);
    expect(usage.backoffMs(5)).toBe(1_800_000);
    expect(usage.backoffMs(99)).toBe(1_800_000);
  });
});

describe("the docker command", () => {
  it("is a read-only cat of the profile's credential file, fully quoted", async () => {
    const { usage } = await fresh();
    const script = usage.buildReadCredentialsScript("vibehub-runner", "/root/.claude-profiles/tech");
    expect(script).toBe(
      `docker exec 'vibehub-runner' sh -c 'cat "$1" 2>/dev/null || true' _ '/root/.claude-profiles/tech/.credentials.json'`,
    );
    // Nothing that could change a byte inside the runner.
    expect(script).not.toMatch(/\b(rm|mv|cp|chmod|tee|printf|>|sed -i)\b/);
  });

  it("refuses a path that is not an absolute, sane remote path", async () => {
    const { usage } = await fresh();
    expect(() => usage.buildReadCredentialsScript("c", "/root/../etc")).toThrow(/\.\./);
    expect(() => usage.buildReadCredentialsScript("c", "relative/dir")).toThrow(/absolute/);
    expect(() => usage.buildReadCredentialsScript("c", "/root/a b;rm -rf /")).toThrow(/invalid characters/);
  });

  it("renews a login with Claude Code's own `auth status` and prints the file, in ONE exec killed in the runner", async () => {
    const { usage } = await fresh();
    const { resolvedClaudeCommand } = await import("./claudeCli.js");
    expect(usage.buildRenewLoginScript("vibehub-runner", "/root/.claude-profiles/tech")).toBe(
      [
        `docker exec -i 'vibehub-runner' timeout -s KILL 15 bash -s <<'VIBEHUB_RENEW_LOGIN'`,
        `export CLAUDE_CONFIG_DIR='/root/.claude-profiles/tech'`,
        `{ ${resolvedClaudeCommand("auth status --json")}; } >/dev/null 2>&1`,
        `cat '/root/.claude-profiles/tech/.credentials.json' 2>/dev/null || true`,
        "VIBEHUB_RENEW_LOGIN",
      ].join("\n"),
    );
    // The default login runs with no CLAUDE_CONFIG_DIR, as its sessions do.
    expect(usage.buildRenewLoginScript("vibehub-runner", "/root/.claude")).not.toContain("CLAUDE_CONFIG_DIR");
    expect(() => usage.buildRenewLoginScript("c", "/root/a b;rm -rf /")).toThrow(/invalid characters/);
  });

  it("reads the EFFECTIVE profile: default outside the profiles dir, an account inside it", async () => {
    const { usage } = await fresh();
    await usage.accountUsage(undefined);
    expect(runScript.mock.calls[0][0]).toContain("'/root/.claude/.credentials.json'");
    usage.resetUsageCache();
    await usage.accountUsage("tech");
    expect(runScript.mock.calls[1][0]).toContain("'/root/.claude-profiles/tech/.credentials.json'");
  });
});

describe("accountUsage", () => {
  it("returns the three windows and sends the bearer plus the oauth beta header", async () => {
    const { usage } = await fresh();
    const result = await usage.accountUsage("tech");
    expect(result.available).toBe(true);
    expect(result.fiveHour).toEqual({ utilization: 31.4, resetsAt: "2026-08-22T18:00:00Z" });
    expect(result.sevenDayOpus).toEqual({ utilization: 74, resetsAt: "2026-08-27T00:00:00Z" });
    expect(result.error).toBeUndefined();

    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe(usage.USAGE_URL);
    expect(init.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(init.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
  });

  it("serves a fresh reading from cache — no second docker exec, no second call", async () => {
    const { usage } = await fresh();
    const first = await usage.accountUsage("tech");
    const second = await usage.accountUsage("tech");
    expect(second).toEqual(first);
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("calls again once the 60s of freshness are gone", async () => {
    const { usage } = await fresh();
    await usage.accountUsage("tech");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + usage.FRESH_MS + 1);
    await usage.accountUsage("tech");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a profile with no interactive login is no_credentials, and never calls the endpoint", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: false, error: "no_credentials" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a missing credential file is the same state", async () => {
    const { usage } = await fresh("");
    expect((await usage.accountUsage("tech")).error).toBe("no_credentials");
  });

  it("a token the endpoint rejects for scope is unauthorized, not no_credentials", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }));
    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: false, error: "unauthorized" });
  });

  it("with no interactive login, the vault token reads the plan off one minimal inference call", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValueOnce(response(200, { type: "message" }, PLAN_HEADERS));

    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: true });
    expect(result.error).toBeUndefined();
    expect(result.fiveHour).toEqual({ utilization: 7, resetsAt: "2026-10-19T18:30:00.000Z" });
    expect(result.sevenDay).toEqual({ utilization: 40, resetsAt: "2026-10-26T05:00:00.000Z" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(url).toBe(usage.MESSAGES_URL);
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe(`Bearer ${LONG_LIVED}`);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: usage.PROBE_MODEL, max_tokens: 1 });
  });

  it("an expired interactive login (blank access token) falls back the same way", async () => {
    const { usage } = await fresh(credentials(""));
    await storeLongLived("default");
    fetchMock.mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));
    expect((await usage.accountUsage(undefined)).sevenDay?.utilization).toBe(40);
  });

  it("an expired login is renewed by Claude Code first, then read with the renewed token", async () => {
    const { usage } = await fresh();
    renewsTo(credentials(RENEWED_TOKEN));

    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: true });
    expect(result.error).toBeUndefined();

    expect(runScript).toHaveBeenCalledTimes(2);
    expect(runScript.mock.calls[1][0]).toContain("CLAUDE_CONFIG_DIR='/root/.claude-profiles/tech'");
    expect(runScript.mock.calls[1][0]).toContain("auth status --json");
    // The expired token is never spent on a call that can only fail.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe(usage.USAGE_URL);
    expect(init.headers.authorization).toBe(`Bearer ${RENEWED_TOKEN}`);
  });

  it("a login still valid is read as is: no renewal", async () => {
    const { usage } = await fresh();
    await usage.accountUsage("tech");
    expect(runScript).toHaveBeenCalledTimes(1);
  });

  it("a renewal that leaves the token expired hands it to the endpoint: unauthorized, logged, not a crash", async () => {
    const { usage } = await fresh();
    // The refresh token itself was revoked: the CLI runs, the file comes back unchanged.
    renewsTo(EXPIRED_CREDENTIALS);
    fetchMock.mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }));

    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: false, error: "unauthorized" });
    expect(logged.some((line) => line.includes("login renewal failed"))).toBe(true);
    const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
  });

  it("a renewal exec that fails (CLI hung, KILLed) is a failed renewal: the vault probe still runs, and the exec is not repeated", async () => {
    const { usage } = await fresh();
    await storeLongLived("tech");
    runScript
      .mockResolvedValueOnce({ stdout: EXPIRED_CREDENTIALS, stderr: "" })
      .mockRejectedValueOnce(new Error("exit 137"));
    fetchMock
      .mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }))
      .mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));
    expect((await usage.accountUsage("tech")).available).toBe(true);
    expect(logged.some((line) => line.includes("login renewal failed"))).toBe(true);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + usage.PROBE_FRESH_MS + 1);
    runScript.mockResolvedValueOnce({ stdout: EXPIRED_CREDENTIALS, stderr: "" });
    await usage.accountUsage("tech");
    expect(runScript).toHaveBeenCalledTimes(3);
    expect(runScript.mock.calls[2][0]).not.toContain("auth status");
  });

  it("a renewal that did not take is not retried every poll — only once the login in the file changes", async () => {
    const { usage } = await fresh();
    renewsTo(EXPIRED_CREDENTIALS);
    fetchMock.mockResolvedValue(response(401, { error: { type: "authentication_error" } }));
    await usage.accountUsage("tech");
    expect(runScript).toHaveBeenCalledTimes(2);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + usage.FRESH_MS + 1);
    runScript.mockResolvedValueOnce({ stdout: EXPIRED_CREDENTIALS, stderr: "" });
    await usage.accountUsage("tech");
    // Same dead login as last time: read it, do not run the CLI again.
    expect(runScript).toHaveBeenCalledTimes(3);
    expect(runScript.mock.calls[2][0]).not.toContain("auth status");

    // Somebody logged in again (a new expiry in the file): it is worth one more renewal.
    vi.spyOn(Date, "now").mockReturnValue(now + 2 * (usage.FRESH_MS + 1));
    runScript
      .mockResolvedValueOnce({ stdout: credentials(ACCESS_TOKEN, now - 1_000), stderr: "" })
      .mockResolvedValueOnce({ stdout: credentials(RENEWED_TOKEN), stderr: "" });
    fetchMock.mockResolvedValue(response(200, USAGE_BODY));
    expect((await usage.accountUsage("tech")).available).toBe(true);
    expect(runScript.mock.calls[4][0]).toContain("auth status");
  });

  it("a token about to expire is renewed too — it would die on the way to the endpoint", async () => {
    const { usage } = await fresh();
    runScript
      .mockResolvedValueOnce({ stdout: credentials(ACCESS_TOKEN, Date.now() + 2_000), stderr: "" })
      .mockResolvedValueOnce({ stdout: credentials(RENEWED_TOKEN), stderr: "" });
    await usage.accountUsage("tech");
    const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers.authorization).toBe(`Bearer ${RENEWED_TOKEN}`);
  });

  it("two reads of the same account at once share one renewal", async () => {
    const { usage } = await fresh();
    renewsTo(credentials(RENEWED_TOKEN));
    const [a, b] = await Promise.all([usage.accountUsage("tech"), usage.accountUsage("tech")]);
    expect(a).toEqual(b);
    expect(runScript).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a login the usage endpoint refuses also falls back to the probe", async () => {
    const { usage } = await fresh();
    await storeLongLived("tech");
    fetchMock
      .mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }))
      .mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));
    const result = await usage.accountUsage("tech");
    expect(result.available).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a plan that is out still answers with headers: 429 with numbers is a reading at 100%", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValueOnce(
      response(429, { error: { type: "rate_limit_error" } }, { "anthropic-ratelimit-unified-7d-utilization": "1.0" }),
    );
    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: true, sevenDay: { utilization: 100, resetsAt: null } });
  });

  it("a probe reading stays fresh for PROBE_FRESH_MS — it spends plan, so it is not repeated every minute", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValue(response(200, {}, PLAN_HEADERS));
    await usage.accountUsage("tech");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + usage.FRESH_MS + 1);
    await usage.accountUsage("tech");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(now + usage.PROBE_FRESH_MS + 1);
    await usage.accountUsage("tech");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a probe that FAILS is held for PROBE_FRESH_MS too: a probe answered without headers still spends plan", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValue(response(200, { type: "message" }));
    expect((await usage.accountUsage("tech")).error).toBe("unreachable");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + usage.FRESH_MS + 1);
    await usage.accountUsage("tech");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a probe answer with no plan headers is classified like any failure", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }));
    expect((await usage.accountUsage("tech")).error).toBe("unauthorized");
  });

  it("a runner that is down is unreachable — and the probe is not tried", async () => {
    const { usage } = await fresh();
    await storeLongLived("tech");
    runScript.mockRejectedValueOnce(new Error("docker: command not found"));
    expect((await usage.accountUsage("tech")).error).toBe("unreachable");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a runner that is down is unreachable, not no_credentials", async () => {
    const { usage } = await fresh();
    runScript.mockRejectedValueOnce(new Error("docker: command not found"));
    expect((await usage.accountUsage("tech")).error).toBe("unreachable");
  });

  it("a network failure on the endpoint is unreachable", async () => {
    const { usage } = await fresh();
    fetchMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    expect((await usage.accountUsage("tech")).error).toBe("unreachable");
  });
});

describe("rate limiting", () => {
  it("backs off exponentially and serves the last good numbers as stale", async () => {
    const { usage } = await fresh();
    const good = await usage.accountUsage("tech");
    expect(good.available).toBe(true);

    // The window expires, and the endpoint starts throttling us.
    const t1 = Date.now() + usage.FRESH_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(t1);
    fetchMock.mockResolvedValue(response(429, { error: { type: "rate_limit_error" } }));

    const limited = await usage.accountUsage("tech");
    expect(limited.stale).toBe(true);
    expect(limited.error).toBe("rate_limited");
    // The numbers are the good ones, and they still say when they were read.
    expect(limited.fiveHour).toEqual(good.fiveHour);
    expect(limited.fetchedAt).toBe(good.fetchedAt);
    expect(limited.retryAt).toBe(t1 + 120_000);

    // Inside the back-off nothing goes out at all.
    vi.spyOn(Date, "now").mockReturnValue(t1 + 60_000);
    const during = await usage.accountUsage("tech");
    expect(during.stale).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Once it lifts we try once more; a second limit doubles the wait.
    const t2 = t1 + 120_001;
    vi.spyOn(Date, "now").mockReturnValue(t2);
    const again = await usage.accountUsage("tech");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(again.retryAt).toBe(t2 + 240_000);
  });

  it("throttled with no good reading (a fresh deploy), the plan is read off the probe with the login's own token", async () => {
    const { usage } = await fresh();
    fetchMock
      .mockResolvedValueOnce(response(429, { error: { type: "rate_limit_error" } }))
      .mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));

    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: true, sevenDay: { utilization: 40 } });
    expect(result.error).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[1] as [string, { headers: Record<string, string> }];
    expect(url).toBe(usage.MESSAGES_URL);
    expect(init.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);

    // The endpoint stays backed off and the probe reading is not repeated every minute.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + usage.FRESH_MS + 1);
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(40);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throttled with no good reading, a revoked vault token never shadows the working login", async () => {
    const { usage } = await fresh();
    await storeLongLived("tech");
    fetchMock
      .mockResolvedValueOnce(response(429, { error: { type: "rate_limit_error" } }))
      .mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));
    expect((await usage.accountUsage("tech")).available).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, { headers: Record<string, string> }];
    expect(init.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
  });

  it("throttled with no good reading and a login the probe refuses, the vault token is tried next", async () => {
    const { usage } = await fresh();
    await storeLongLived("tech");
    fetchMock
      .mockResolvedValueOnce(response(429, { error: { type: "rate_limit_error" } }))
      .mockResolvedValueOnce(response(401, { error: { type: "authentication_error" } }))
      .mockResolvedValueOnce(response(200, {}, PLAN_HEADERS));
    expect((await usage.accountUsage("tech")).available).toBe(true);
    const [, init] = fetchMock.mock.calls[2] as [string, { headers: Record<string, string> }];
    expect(init.headers.authorization).toBe(`Bearer ${LONG_LIVED}`);
  });

  it("with no good reading to fall back on it says rate_limited with no numbers", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValue(response(429, { error: { type: "rate_limit_error" } }));
    const result = await usage.accountUsage("tech");
    expect(result).toMatchObject({ available: false, error: "rate_limited" });
    expect(result.fiveHour).toBeUndefined();
    expect(result.retryAt).toBeGreaterThan(Date.now());
  });
});

describe("usageService — a login just concluded", () => {
  it("forgetAccountUsage drops the account's reading: the next read uses the new login at once", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    expect((await usage.accountUsage("tech")).error).toBe("no_credentials");
    runScript.mockResolvedValue({ stdout: credentials(), stderr: "" });

    usage.usageService.forgetAccountUsage("tech");
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);
  });

  it("forgetAccountUsage leaves the other accounts' readings in cache", async () => {
    const { usage } = await fresh();
    await usage.accountUsage("albert");
    usage.usageService.forgetAccountUsage("tech");
    await usage.accountUsage("albert");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("forgetAccountUsage keeps the rate-limit back-off: the endpoint throttles the caller, not the account", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValue(response(429, { error: { type: "rate_limit_error" } }));
    await usage.accountUsage("tech");
    const calls = fetchMock.mock.calls.length;
    usage.usageService.forgetAccountUsage("tech");
    expect((await usage.accountUsage("tech")).error).toBe("rate_limited");
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("confirmLiveLogin: a login the usage endpoint accepts is confirmed, and its reading is served without reading the runner again", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    expect((await usage.accountUsage("tech")).error).toBe("no_credentials");
    runScript.mockResolvedValue({ stdout: credentials(), stderr: "" });

    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(true);
    const execsAfterConfirm = runScript.mock.calls.length;
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);
    expect(runScript).toHaveBeenCalledTimes(execsAfterConfirm);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("confirmLiveLogin: a login whose date is still valid but the endpoint refuses (revoked) is not confirmed", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValue(response(401, { error: { type: "authentication_error" } }));
    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(false);
  });

  it("confirmLiveLogin: while the endpoint backs us off it says it could not check (not 'logged out'), and does not earn another 429", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValue(response(429, { error: { type: "rate_limit_error" } }));
    await usage.accountUsage("tech");
    const calls = fetchMock.mock.calls.length;
    await expect(usage.usageService.confirmLiveLogin("tech")).rejects.toBeInstanceOf(usage.LoginCheckUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("confirmLiveLogin: a 429 on the check itself says it could not check, and the next read still gets the numbers off the probe", async () => {
    const { usage } = await fresh();
    fetchMock.mockImplementation(async (url: string) =>
      url === usage.USAGE_URL ? response(429, { error: { type: "rate_limit_error" } }) : response(200, {}, PLAN_HEADERS));
    await expect(usage.usageService.confirmLiveLogin("tech")).rejects.toBeInstanceOf(usage.LoginCheckUnavailableError);
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(40);
  });

  it("confirmLiveLogin: a 429 on the check does not erase the reading the meter saved while the check was waiting", async () => {
    const { usage } = await fresh();
    const check: { answer?: (value: ReturnType<typeof response>) => void } = {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { check.answer = resolve; }));
    const confirming = usage.usageService.confirmLiveLogin("tech");
    await vi.waitFor(() => expect(check.answer).toBeDefined());
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);

    check.answer?.(response(429, { error: { type: "rate_limit_error" } }));
    await expect(confirming).rejects.toBeInstanceOf(usage.LoginCheckUnavailableError);
    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);
  });

  it.each([
    ["the network fails", () => Promise.reject(new TypeError("fetch failed"))],
    ["Anthropic answers 500", () => Promise.resolve(response(500, { error: { type: "api_error" } }))],
    ["Anthropic answers 200 with no usage windows", () => Promise.resolve(response(200, { unexpected: true }))],
  ])("confirmLiveLogin: when %s it says it could not check, not 'logged out'", async (_label, answer) => {
    const { usage } = await fresh();
    fetchMock.mockImplementation(answer);
    await expect(usage.usageService.confirmLiveLogin("tech")).rejects.toBeInstanceOf(usage.LoginCheckUnavailableError);
  });

  it("confirmLiveLogin: a refused login leaves the account's cached reading as it was, with no new read", async () => {
    const { usage } = await fresh();
    await usage.accountUsage("tech");
    fetchMock.mockResolvedValue(response(401, { error: { type: "authentication_error" } }));
    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(false);
    const execs = runScript.mock.calls.length;
    const calls = fetchMock.mock.calls.length;

    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);
    expect(runScript).toHaveBeenCalledTimes(execs);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("confirmLiveLogin: of two checks at once, the one that answers last does not overwrite the reading already saved", async () => {
    const { usage } = await fresh();
    const firstCheck: { answer?: (value: ReturnType<typeof response>) => void } = {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { firstCheck.answer = resolve; }));
    fetchMock.mockResolvedValueOnce(response(200, { seven_day: { utilization: 20, resets_at: null } }));

    const first = usage.usageService.confirmLiveLogin("tech");
    await vi.waitFor(() => expect(firstCheck.answer).toBeDefined());
    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(true);
    firstCheck.answer?.(response(200, { seven_day: { utilization: 10, resets_at: null } }));
    expect(await first).toBe(true);

    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(20);
  });

  it.each([
    ["an expired login", EXPIRED_CREDENTIALS],
    ["a profile with only a setup-token", MCP_ONLY_CREDENTIALS],
    ["no credential file", ""],
  ])("confirmLiveLogin: %s is not confirmed, without calling the endpoint", async (_label, stdout) => {
    const { usage } = await fresh(stdout);
    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("confirmLiveLogin with the runner down throws RunnerUnreachableError: unknown is not 'logged out'", async () => {
    const { usage } = await fresh();
    runScript.mockRejectedValue(new Error("docker: no such container"));
    await expect(usage.usageService.confirmLiveLogin("tech")).rejects.toBeInstanceOf(usage.RunnerUnreachableError);
  });

  it("a reading started before the login was confirmed does not overwrite the new login's reading when it lands", async () => {
    const { usage } = await fresh();
    const oldRead: { finish?: (value: { stdout: string; stderr: string }) => void } = {};
    runScript.mockImplementationOnce(() => new Promise((resolve) => { oldRead.finish = resolve; }));
    const readBeforeLogin = usage.accountUsage("tech");
    runScript.mockResolvedValue({ stdout: credentials(), stderr: "" });

    expect(await usage.usageService.confirmLiveLogin("tech")).toBe(true);
    oldRead.finish?.({ stdout: MCP_ONLY_CREDENTIALS, stderr: "" });
    expect((await readBeforeLogin).error).toBe("no_credentials");

    expect((await usage.accountUsage("tech")).sevenDay?.utilization).toBe(12);
  });
});

describe("the token never escapes", () => {
  it("is absent from the response, from every log line, and from argv", async () => {
    const { usage } = await fresh();
    fetchMock.mockResolvedValue(response(429, { error: { type: "rate_limit_error" } }));
    const limited = await usage.accountUsage("tech");
    usage.resetUsageCache();
    fetchMock.mockResolvedValue(response(200, USAGE_BODY));
    const ok = await usage.accountUsage("tech");

    for (const payload of [limited, ok]) {
      expect(JSON.stringify(payload)).not.toContain(ACCESS_TOKEN);
    }
    // The warn line about the back-off was written — and carries no secret.
    expect(logged.some((line) => line.includes("rate-limited"))).toBe(true);
    for (const line of logged) expect(line).not.toContain(ACCESS_TOKEN);
    // The script sent to the host only names the FILE; the value comes back on stdout.
    for (const call of runScript.mock.calls) expect(String(call[0])).not.toContain(ACCESS_TOKEN);
  });

  it("neither the expired nor the renewed token is in a response, log line or argv", async () => {
    const { usage } = await fresh();
    renewsTo(credentials(RENEWED_TOKEN));
    const ok = await usage.accountUsage("tech");
    for (const secret of [ACCESS_TOKEN, RENEWED_TOKEN]) {
      expect(JSON.stringify(ok)).not.toContain(secret);
      for (const line of logged) expect(line).not.toContain(secret);
      for (const call of runScript.mock.calls) expect(String(call[0])).not.toContain(secret);
    }
  });

  it("the long-lived token of the probe is in no response, log line or argv either", async () => {
    const { usage } = await fresh(MCP_ONLY_CREDENTIALS);
    await storeLongLived("tech");
    fetchMock.mockResolvedValue(response(200, {}, PLAN_HEADERS));
    const ok = await usage.accountUsage("tech");
    expect(JSON.stringify(ok)).not.toContain(LONG_LIVED);
    for (const line of logged) expect(line).not.toContain(LONG_LIVED);
    for (const call of runScript.mock.calls) expect(String(call[0])).not.toContain(LONG_LIVED);
  });
});

describe("allAccountsUsage", () => {
  it("covers the default profile plus every registered account, keyed by slug", async () => {
    const { usage, registry } = await fresh();
    await registry.createAccount({ name: "Tech" });
    await registry.createAccount({ name: "Personal" });

    const { bySlug } = await usage.allAccountsUsage();
    expect(Object.keys(bySlug)).toEqual(["default", "tech", "personal"]);
    expect(bySlug.default.available).toBe(true);
    expect(bySlug.tech.available).toBe(true);
    // One call per account — in series, never a fan-out.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a cached listing costs nothing: no docker exec, no call, no pause", async () => {
    const { usage, registry } = await fresh();
    await registry.createAccount({ name: "Tech" });
    await usage.allAccountsUsage();
    runScript.mockClear();
    fetchMock.mockClear();

    const started = Date.now();
    const { bySlug } = await usage.allAccountsUsage();
    expect(Object.keys(bySlug)).toEqual(["default", "tech"]);
    expect(runScript).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(usage.SERIAL_DELAY_MS);
  });
});
