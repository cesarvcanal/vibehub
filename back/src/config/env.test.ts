import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";

/**
 * The runner's container name is interpolated into shell scripts everywhere (`docker exec`,
 * `docker ps -f name=^…$`). It comes from the environment, so it is validated where it is read:
 * a bad value stops vibehub at boot with a message that names the variable, instead of reaching a
 * shell — or merely producing docker errors nobody can trace back to a typo.
 */

const ORIGINAL = process.env.VIBEHUB_RUNNER_CONTAINER;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.VIBEHUB_RUNNER_CONTAINER;
  else process.env.VIBEHUB_RUNNER_CONTAINER = ORIGINAL;
  vi.resetModules();
});

async function loadWith(container: string | undefined) {
  vi.resetModules();
  if (container === undefined) delete process.env.VIBEHUB_RUNNER_CONTAINER;
  else process.env.VIBEHUB_RUNNER_CONTAINER = container;
  return await import("./env.js");
}

describe("VIBEHUB_RUNNER_CONTAINER", () => {
  it("defaults to vibehub-runner", async () => {
    expect((await loadWith(undefined)).config.runner.container).toBe("vibehub-runner");
  });

  it("accepts a docker container name", async () => {
    expect((await loadWith("my_runner.2-b")).config.runner.container).toBe("my_runner.2-b");
  });

  it("REFUSES anything a shell would read as more than a name", async () => {
    for (const bad of ["x; rm -rf /", 'a"$(id)"', "-flag", "with space", "a'b", ".hidden"]) {
      await expect(loadWith(bad)).rejects.toThrow(/VIBEHUB_RUNNER_CONTAINER/);
    }
  });
});

/**
 * VIBEHUB_TRUST_PROXY decides what `req.ip` is — the key of the sign-in ceilings. Unset must stay
 * "trust nobody": a direct install that honoured X-Forwarded-For would let any client forge fresh
 * counters with a header.
 */
describe("VIBEHUB_TRUST_PROXY", () => {
  const ORIGINAL_TRUST = process.env.VIBEHUB_TRUST_PROXY;
  afterEach(() => {
    if (ORIGINAL_TRUST === undefined) delete process.env.VIBEHUB_TRUST_PROXY;
    else process.env.VIBEHUB_TRUST_PROXY = ORIGINAL_TRUST;
  });

  async function trustWith(value: string | undefined) {
    vi.resetModules();
    if (value === undefined) delete process.env.VIBEHUB_TRUST_PROXY;
    else process.env.VIBEHUB_TRUST_PROXY = value;
    return (await import("./env.js")).config.trustProxy;
  }

  it("unset or blank trusts no proxy", async () => {
    expect(await trustWith(undefined)).toBe(false);
    expect(await trustWith("  ")).toBe(false);
  });

  it("a whole number is a hop count; anything else is an address list for Fastify", async () => {
    expect(await trustWith("1")).toBe(1);
    expect(await trustWith("10.0.0.250, 172.16.0.0/12")).toBe("10.0.0.250, 172.16.0.0/12");
    expect(await trustWith("loopback")).toBe("loopback");
  });

  it("'false' / 'no' / 'off' read as unset, not as an address Fastify would choke on", async () => {
    for (const off of ["false", "FALSE", "no", "off"]) expect(await trustWith(off)).toBe(false);
  });

  it("REFUSES at boot, naming the variable, what is neither a hop count nor an address list", async () => {
    // 'true' would be "trust everyone" (forgeable counters) and proxy-addr reads it as an IP and
    // throws deep inside Fastify's constructor — the back would not come up and nothing would say why.
    for (const bad of ["true", "yes", "1.2.3", "10.0.0.0/99", "loopback, banana"]) {
      await expect(trustWith(bad)).rejects.toThrow(/VIBEHUB_TRUST_PROXY/);
    }
  });

  it("accepts IPv6, CIDRs and dotted netmasks the way proxy-addr does", async () => {
    expect(await trustWith("::1, fd00::/8")).toBe("::1, fd00::/8");
    expect(await trustWith("10.0.0.0/255.0.0.0,uniquelocal")).toBe("10.0.0.0/255.0.0.0,uniquelocal");
  });

  /**
   * Trusting a gateway is only safe while the gateway is the ONLY way in: a client that reaches the
   * port directly from an address the setting trusts (any peer, for a hop count; docker-proxy's
   * 172.x for `uniquelocal`) forges X-Forwarded-For and gets fresh sign-in counters every try.
   * vibehub cannot see how the port is published, so it says so at boot.
   */
  it("warns at boot, whenever a gateway is trusted, that its port must be reachable only through it", async () => {
    const { trustProxyBootWarning } = await import("./env.js");
    expect(trustProxyBootWarning(false)).toBeNull();
    expect(trustProxyBootWarning(0)).toBeNull();
    for (const trusted of [1, "uniquelocal", "10.0.0.5"] as const) {
      expect(trustProxyBootWarning(trusted)).toMatch(/VIBEHUB_TRUST_PROXY.*127\.0\.0\.1:3010:3010/s);
    }
  });

  it("hands Fastify a hop count as the predicate its types accept — 0 trusting nobody", async () => {
    // Fastify's declarations take no number (its runtime does): passing the raw count broke the
    // build. The predicate is the one Fastify builds from a count: trust the first N hops.
    const { fastifyTrustProxy } = await import("./env.js");
    const zero = fastifyTrustProxy(0);
    const one = fastifyTrustProxy(1);
    if (typeof zero !== "function" || typeof one !== "function") throw new Error("expected predicates");
    expect(zero("10.0.0.250", 0)).toBe(false);
    expect(one("10.0.0.250", 0)).toBe(true);
    expect(one("203.0.113.7", 1)).toBe(false);
    expect(fastifyTrustProxy("loopback")).toBe("loopback");
    expect(fastifyTrustProxy(false)).toBe(false);
  });
});

/**
 * A value that is SET but not one vibehub understands stops the boot naming the variable, like the
 * docker names and VIBEHUB_TRUST_PROXY: read loosely, `VIBEHUB_RUNNER_KIND=SSH` ran every card on
 * the LOCAL Docker without a word, and `VIBEHUB_PORT=3010abc` listened on 3010.
 */
describe("VIBEHUB_RUNNER_KIND and VIBEHUB_PORT", () => {
  const ORIGINAL_KIND = process.env.VIBEHUB_RUNNER_KIND;
  const ORIGINAL_PORT = process.env.VIBEHUB_PORT;
  afterEach(() => {
    if (ORIGINAL_KIND === undefined) delete process.env.VIBEHUB_RUNNER_KIND;
    else process.env.VIBEHUB_RUNNER_KIND = ORIGINAL_KIND;
    if (ORIGINAL_PORT === undefined) delete process.env.VIBEHUB_PORT;
    else process.env.VIBEHUB_PORT = ORIGINAL_PORT;
  });

  async function loadWithEnv(name: "VIBEHUB_RUNNER_KIND" | "VIBEHUB_PORT", value: string | undefined) {
    vi.resetModules();
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return (await import("./env.js")).config;
  }

  it("the runner kind defaults to local when unset or blank, and takes exactly local or ssh", async () => {
    expect((await loadWithEnv("VIBEHUB_RUNNER_KIND", undefined)).runner.kind).toBe("local");
    expect((await loadWithEnv("VIBEHUB_RUNNER_KIND", "")).runner.kind).toBe("local");
    expect((await loadWithEnv("VIBEHUB_RUNNER_KIND", "local")).runner.kind).toBe("local");
    expect((await loadWithEnv("VIBEHUB_RUNNER_KIND", "ssh")).runner.kind).toBe("ssh");
  });

  it("REFUSES at boot, naming the variable, a runner kind that is neither — never a silent local", async () => {
    for (const bad of ["SSH", "ssh ", "sh", "remote", "Local"]) {
      await expect(loadWithEnv("VIBEHUB_RUNNER_KIND", bad)).rejects.toThrow(/VIBEHUB_RUNNER_KIND/);
    }
  });

  it("the port defaults to 3010 when unset or blank, and takes a whole number up to 65535 — 0 included", async () => {
    expect((await loadWithEnv("VIBEHUB_PORT", undefined)).port).toBe(3010);
    expect((await loadWithEnv("VIBEHUB_PORT", "")).port).toBe(3010);
    const custom = await loadWithEnv("VIBEHUB_PORT", "3011");
    expect(custom.port).toBe(3011);
    expect(custom.publicUrl).toBe("http://127.0.0.1:3011");
    expect((await loadWithEnv("VIBEHUB_PORT", "65535")).port).toBe(65535);
    // 0 = "any free port", which Fastify takes; it was accepted before and stays so.
    expect((await loadWithEnv("VIBEHUB_PORT", "0")).port).toBe(0);
  });

  it("REFUSES at boot, naming the variable, a port that is not a whole number in range", async () => {
    for (const bad of ["abc", "3010abc", " 3010", "3010 ", "-1", "1e3", "30.10", "65536", "99999"]) {
      await expect(loadWithEnv("VIBEHUB_PORT", bad)).rejects.toThrow(/VIBEHUB_PORT/);
    }
  });
});

describe("VIBEHUB_MCP_TOKEN_TTL_DAYS", () => {
  const loadTokenTtlDays = async (value: string | undefined) => {
    vi.resetModules();
    vi.stubEnv("VIBEHUB_MCP_TOKEN_TTL_DAYS", value);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    return (await import("./env.js")).config.mcpTokenTtlDays;
  };

  it.each([
    { value: undefined, days: 90 },
    { value: "", days: 90 },
    { value: "90", days: 90 },
    { value: "1", days: 1 },
    { value: "365", days: 365 },
    { value: "9999", days: 9999 },
    { value: "0", days: 0 },
  ])("reads $days days of external MCP token lifetime when the variable is $value", async ({ value, days }) => {
    expect(await loadTokenTtlDays(value)).toBe(days);
  });

  it.each(["abc", "-1", "1.5", "90d", " 90", "1e3", "10000", "never"])(
    "REFUSES at boot, naming the variable, the lifetime '%s' — never a silent 90 days or a silent forever",
    async (invalidValue) => {
      await expect(loadTokenTtlDays(invalidValue)).rejects.toThrow(/VIBEHUB_MCP_TOKEN_TTL_DAYS/);
    },
  );
});

describe("the answered-definition notice (VIBEHUB_ZAPI_INSTANCE_URL, VIBEHUB_ZAPI_CLIENT_TOKEN, VIBEHUB_DEFINITION_NOTICE_PHONE)", () => {
  const NOTICE_ENV = {
    VIBEHUB_ZAPI_INSTANCE_URL: "https://zapi.example.test/instances/INSTANCE-1/token/INSTANCE-SECRET",
    VIBEHUB_ZAPI_CLIENT_TOKEN: "CLIENT-SECRET",
    VIBEHUB_DEFINITION_NOTICE_PHONE: "000000000000-group",
  };
  const loadAnsweredNotice = async (noticeEnv: Record<string, string | undefined>) => {
    vi.resetModules();
    for (const [name, value] of Object.entries(noticeEnv)) vi.stubEnv(name, value);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    return (await import("./env.js")).config.answeredNotice;
  };

  it("is on with the three variables set, and reads the instance URL without a trailing slash", async () => {
    const notice = await loadAnsweredNotice({ ...NOTICE_ENV, VIBEHUB_ZAPI_INSTANCE_URL: `${NOTICE_ENV.VIBEHUB_ZAPI_INSTANCE_URL}/` });

    expect(notice).toEqual({
      zapiInstanceUrl: NOTICE_ENV.VIBEHUB_ZAPI_INSTANCE_URL, zapiClientToken: "CLIENT-SECRET", phone: "000000000000-group",
    });
  });

  it.each(Object.keys(NOTICE_ENV).flatMap((name) => [{ name, value: undefined }, { name, value: "" }]))(
    "stays off, without stopping the boot, when $name is '$value'",
    async ({ name, value }) => {
      expect(await loadAnsweredNotice({ ...NOTICE_ENV, [name]: value })).toBeNull();
    },
  );

  it.each(["zapi.example.test/instances/INSTANCE-SECRET", "ftp://zapi.example.test/INSTANCE-SECRET", "not a url INSTANCE-SECRET"])(
    "REFUSES at boot an instance URL that is not http(s), naming the variable without printing the value",
    async (invalidUrl) => {
      const refusal = await loadAnsweredNotice({ ...NOTICE_ENV, VIBEHUB_ZAPI_INSTANCE_URL: invalidUrl }).catch((error: unknown) => error as Error);

      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toContain("VIBEHUB_ZAPI_INSTANCE_URL");
      expect((refusal as Error).message).not.toContain("INSTANCE-SECRET");
    },
  );
});
