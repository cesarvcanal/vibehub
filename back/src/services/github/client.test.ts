import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir = "";

/**
 * A pristine module graph per test: `client.ts` and `registry.ts` both cache (the vault document and
 * board.json), so the data directory has to be swapped BEFORE they are imported.
 */
async function fresh() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.secretKey = "";
  const gh = await import("./client.js");
  const registry = await import("../board/registry.js");
  const vault = await import("../../secrets/vault.js");
  return { gh, registry, vault };
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

/** Every request answers as `login`, with the given classic scopes. */
function stubIdentity(login: string, scopes = ""): void {
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(
    { login, name: null, email: null },
    scopes ? { headers: { "x-oauth-scopes": scopes } } : {},
  )));
}

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "vibehub-gh-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); vi.unstubAllGlobals(); });

describe("connect", () => {
  it("validates the token, stores it under the connection's key, and records the identity", async () => {
    const { gh, vault } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(
      { login: "octocat", name: "Octo", email: "o@example.com" },
      { headers: { "x-oauth-scopes": "repo, read:org" } },
    )));
    const { connection, identity } = await gh.connect("personal", "ghp_token");
    expect(identity).toEqual({ login: "octocat", name: "Octo", email: "o@example.com", scopes: ["repo", "read:org"] });
    expect(connection).toMatchObject({ id: "OCTOCAT", label: "personal", login: "octocat", scopes: ["repo", "read:org"] });
    expect(await vault.secretGet(gh.tokenKeyFor(connection.id))).toBe("ghp_token");
    // the legacy single-token key is never written any more
    expect(await vault.secretGet(gh.GITHUB_TOKEN_KEY)).toBeUndefined();
  });

  it("falls back to the login when no label is typed", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    const { connection } = await gh.connect("   ", "ghp_token");
    expect(connection.label).toBe("octocat");
  });

  it("holds two accounts side by side, each with its own token", async () => {
    const { gh, vault } = await fresh();
    stubIdentity("octocat");
    const personal = (await gh.connect("personal", "ghp_personal")).connection;
    stubIdentity("acme-inc");
    const org = (await gh.connect("acme org", "ghp_org")).connection;

    expect((await gh.listConnections()).map((c) => c.id)).toEqual([personal.id, org.id]);
    expect(await vault.secretGet(gh.tokenKeyFor(personal.id))).toBe("ghp_personal");
    expect(await vault.secretGet(gh.tokenKeyFor(org.id))).toBe("ghp_org");
  });

  it("gives two tokens for the SAME login distinct ids", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    const a = (await gh.connect("classic", "ghp_a")).connection;
    const b = (await gh.connect("fine-grained", "ghp_b")).connection;
    expect(a.id).toBe("OCTOCAT");
    expect(b.id).toBe("OCTOCAT_2");
  });

  it("does not store a token GitHub rejects", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Bad credentials" }, { status: 401 })));
    await expect(gh.connect("personal", "bad")).rejects.toThrow(/401/);
    expect(await gh.listConnections()).toEqual([]);
  });

  it("refuses an empty token without calling GitHub", async () => {
    const { gh } = await fresh();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(gh.connect("personal", "   ")).rejects.toThrow(/cannot be empty/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the token as a bearer header, never in the URL", async () => {
    const { gh } = await fresh();
    const fetchMock = vi.fn(async () => jsonResponse({ login: "octocat", name: null, email: null }));
    vi.stubGlobal("fetch", fetchMock);
    await gh.connect("personal", "ghp_secret");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain("ghp_secret");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer ghp_secret");
  });
});

describe("migration of the pre-connections single token", () => {
  it("turns GITHUB_TOKEN into connection #1 and moves the secret", async () => {
    const { gh, vault } = await fresh();
    await vault.secretSet(gh.GITHUB_TOKEN_KEY, "ghp_legacy");
    stubIdentity("octocat", "repo");

    const connections = await gh.listConnections();
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({ id: "OCTOCAT", label: "octocat", login: "octocat", scopes: ["repo"] });
    expect(await vault.secretGet(gh.tokenKeyFor("OCTOCAT"))).toBe("ghp_legacy");
    expect(await vault.secretGet(gh.GITHUB_TOKEN_KEY)).toBeUndefined();
  });

  it("is idempotent — running it again changes nothing", async () => {
    const { gh, vault } = await fresh();
    await vault.secretSet(gh.GITHUB_TOKEN_KEY, "ghp_legacy");
    stubIdentity("octocat");
    await gh.migrateLegacyToken();
    gh.resetMigrationForTesting();
    await gh.migrateLegacyToken();
    await gh.migrateLegacyToken();
    expect(await gh.listConnections()).toHaveLength(1);
  });

  it("does not touch an install that already has connections", async () => {
    const { gh, vault } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_new");
    gh.resetMigrationForTesting();
    await vault.secretSet(gh.GITHUB_TOKEN_KEY, "ghp_legacy");
    await gh.migrateLegacyToken();
    expect(await gh.listConnections()).toHaveLength(1);
    expect(await vault.secretGet(gh.GITHUB_TOKEN_KEY)).toBe("ghp_legacy");
  });

  it("migrates anyway when GitHub cannot be reached — a network blip must not lose the token", async () => {
    const { gh, vault } = await fresh();
    await vault.secretSet(gh.GITHUB_TOKEN_KEY, "ghp_legacy");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ENETDOWN"); }));
    const connections = await gh.listConnections();
    expect(connections).toHaveLength(1);
    expect(await vault.secretGet(gh.tokenKeyFor(connections[0]!.id))).toBe("ghp_legacy");
    expect(await vault.secretGet(gh.GITHUB_TOKEN_KEY)).toBeUndefined();
  });

  it("does nothing at all when there is no legacy token", async () => {
    const { gh } = await fresh();
    await gh.migrateLegacyToken();
    expect(await gh.listConnections()).toEqual([]);
  });
});

describe("state", () => {
  it("is an empty list when nothing was ever connected", async () => {
    const { gh } = await fresh();
    expect(await gh.state()).toEqual({ connections: [] });
  });

  it("reports each account's live check instead of throwing when a token died", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_ok");
    stubIdentity("acme-inc");
    await gh.connect("acme org", "ghp_dead");

    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) =>
      (init.headers as Record<string, string>).authorization === "Bearer ghp_ok"
        ? jsonResponse({ login: "octocat", name: null, email: null })
        : jsonResponse({ message: "Bad credentials" }, { status: 401 })));

    const { connections } = await gh.state();
    expect(connections.map((c) => c.ok)).toEqual([true, false]);
    expect(connections[1]!.error).toMatch(/401/);
  });

  it("forgets every account on disconnect", async () => {
    const { gh, vault } = await fresh();
    stubIdentity("octocat");
    const { connection } = await gh.connect("personal", "ghp_token");
    await gh.disconnect();
    expect(await gh.listConnections()).toEqual([]);
    expect(await vault.secretGet(gh.tokenKeyFor(connection.id))).toBeUndefined();
  });
});

describe("connectOrReplaceFirst (the wizard's POST /api/github/token)", () => {
  it("creates the first connection when there is none", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    const { connection } = await gh.connectOrReplaceFirst("ghp_token");
    expect(await gh.listConnections()).toHaveLength(1);
    expect(connection.login).toBe("octocat");
  });

  it("replaces the token of the existing one instead of adding a second", async () => {
    const { gh, vault } = await fresh();
    stubIdentity("octocat");
    const first = (await gh.connect("personal", "ghp_old")).connection;
    stubIdentity("octocat-renamed");
    await gh.connectOrReplaceFirst("ghp_new");
    const connections = await gh.listConnections();
    expect(connections).toHaveLength(1);
    expect(connections[0]!.login).toBe("octocat-renamed");
    expect(await vault.secretGet(gh.tokenKeyFor(first.id))).toBe("ghp_new");
  });
});

describe("removeConnection", () => {
  it("removes the account and its secret", async () => {
    const { gh, vault } = await fresh();
    stubIdentity("octocat");
    const { connection } = await gh.connect("personal", "ghp_token");
    await gh.removeConnection(connection.id);
    expect(await gh.listConnections()).toEqual([]);
    expect(await vault.secretGet(gh.tokenKeyFor(connection.id))).toBeUndefined();
  });

  it("REFUSES while a project points at it, and keeps the token", async () => {
    const { gh, registry, vault } = await fresh();
    stubIdentity("octocat");
    const { connection } = await gh.connect("personal", "ghp_token");
    await registry.createProject({ name: "erp", githubConnectionId: connection.id });

    await expect(gh.removeConnection(connection.id)).rejects.toThrow(/in use by 1 project/);
    expect(await gh.listConnections()).toHaveLength(1);
    expect(await vault.secretGet(gh.tokenKeyFor(connection.id))).toBe("ghp_token");
  });

  it("rejects an id that is not shaped like one", async () => {
    const { gh } = await fresh();
    await expect(gh.removeConnection("../../etc")).rejects.toThrow(/invalid GitHub connection id/);
  });
});

describe("per-project credential resolution", () => {
  async function twoAccounts() {
    const ctx = await fresh();
    stubIdentity("octocat");
    const personal = (await ctx.gh.connect("personal", "ghp_personal")).connection;
    stubIdentity("acme-inc");
    const org = (await ctx.gh.connect("acme org", "ghp_org")).connection;
    return { ...ctx, personal, org };
  }

  function decode(header: string): string {
    return Buffer.from(header.split(" ")[2] ?? "", "base64").toString();
  }

  it("uses the connection the project names", async () => {
    const { gh, org } = await twoAccounts();
    const header = await gh.gitAuthHeaderFor({ githubConnectionId: org.id });
    expect(decode(header)).toBe("x-access-token:ghp_org");
  });

  it("falls back to the FIRST connection when the project names none", async () => {
    const { gh } = await twoAccounts();
    expect(decode(await gh.gitAuthHeaderFor({}))).toBe("x-access-token:ghp_personal");
  });

  it("explains itself when NO account is connected", async () => {
    const { gh } = await fresh();
    await expect(gh.gitAuthHeaderFor({})).rejects.toThrow(/GitHub is not connected/);
  });

  it("names the missing account when a project points at one that is gone", async () => {
    const { gh } = await twoAccounts();
    await expect(gh.gitAuthHeaderFor({ githubConnectionId: "GONE" })).rejects.toThrow(/'GONE' does not exist/);
  });

  it("builds a basic AUTHORIZATION header", async () => {
    const { gh } = await twoAccounts();
    const header = await gh.gitAuthHeaderFor({});
    expect(header.startsWith("AUTHORIZATION: basic ")).toBe(true);
  });
});

describe("listRepos", () => {
  const repo = (name: string) => ({
    full_name: name, clone_url: `https://github.com/${name}.git`, private: false,
    default_branch: "main", updated_at: "2026-08-01T00:00:00Z", description: null,
  });

  it("explains itself when GitHub was never connected", async () => {
    const { gh } = await fresh();
    await expect(gh.listRepos()).rejects.toThrow(/not connected/);
  });

  it("maps the payload and filters by query", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse([repo("octocat/hello"), repo("octocat/world")])));
    expect((await gh.listRepos()).map((r) => r.fullName)).toEqual(["octocat/hello", "octocat/world"]);
    expect((await gh.listRepos("", "WOR")).map((r) => r.fullName)).toEqual(["octocat/world"]);
  });

  it("reads through the account it was asked for", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_personal");
    stubIdentity("acme-inc");
    const org = (await gh.connect("acme org", "ghp_org")).connection;

    const fetchMock = vi.fn(async () => jsonResponse([repo("acme-inc/erp")]));
    vi.stubGlobal("fetch", fetchMock);
    await gh.listRepos(org.id);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer ghp_org");
  });
});

describe("canPushToRepo", () => {
  async function connected() {
    const env = await fresh();
    stubIdentity("octocat");
    const { connection } = await env.gh.connect("personal", "ghp_token");
    return { ...env, connectionId: connection.id };
  }

  it.each([
    ["push no repo", { permissions: { admin: false, push: true, pull: true } }, true],
    ["só leitura", { permissions: { admin: false, push: false, pull: true } }, false],
  ])("lê permissions.push do GET /repos (%s)", async (_case, body, expected) => {
    const { gh, connectionId } = await connected();
    const fetchMock = vi.fn(async () => jsonResponse(body));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.canPushToRepo(connectionId, "acme/erp")).toBe(expected);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/acme/erp");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer ghp_token");
  });

  it("repo que o token não enxerga (404) é sem push, não erro", async () => {
    const { gh, connectionId } = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Not Found" }, { status: 404 })));
    expect(await gh.canPushToRepo(connectionId, "acme/erp")).toBe(false);
  });

  it("falha do GitHub (5xx) aparece como erro, não como 'sem permissão'", async () => {
    const { gh, connectionId } = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, { status: 502 })));
    await expect(gh.canPushToRepo(connectionId, "acme/erp")).rejects.toThrow(/502/);
  });
});

describe("listBranches", () => {
  it("devolve a lista na ordem do GitHub com a branch padrão à parte", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("/branches")
        ? jsonResponse([{ name: "feature" }, { name: "main" }])
        : jsonResponse({ default_branch: "main" })));
    expect(await gh.listBranches("", "octocat", "hello")).toEqual({ branches: ["feature", "main"], defaultBranch: "main", truncada: false });
  });

  it("lê todas as páginas, não só as 100 primeiras", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    const pagina = (n: number) => Array.from({ length: n === 3 ? 7 : 100 }, (_, i) => ({ name: `b${n}-${i}` }));
    const fetchMock = vi.fn(async (url: string) => {
      if (!url.includes("/branches")) return jsonResponse({ default_branch: "b3-6" });
      const numero = Number(new URL(url).searchParams.get("page"));
      const link = numero === 1
        ? '<https://api.github.com/repositories/1/branches?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/branches?per_page=100&page=3>; rel="last"'
        : "";
      return jsonResponse(pagina(numero), { headers: link ? { link } : {} });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { branches, defaultBranch } = await gh.listBranches("", "octocat", "hello");
    expect(branches).toHaveLength(207);
    expect(new Set(branches).size).toBe(207);
    expect(defaultBranch).toBe("b3-6");
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/branches"))).toHaveLength(3);
  });

  it("repo com mais de 20 páginas: lê só 20, no máximo 4 ao mesmo tempo, e avisa que cortou", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    let emAndamento = 0;
    let picoSimultaneo = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (!url.includes("/branches")) return jsonResponse({ default_branch: "b1-0" });
      const numero = Number(new URL(url).searchParams.get("page"));
      emAndamento += 1;
      picoSimultaneo = Math.max(picoSimultaneo, emAndamento);
      await new Promise((r) => setTimeout(r, 1));
      emAndamento -= 1;
      const link = numero === 1 ? '<https://api.github.com/x/branches?per_page=100&page=25>; rel="last"' : "";
      return jsonResponse([{ name: `b${numero}-0` }], { headers: link ? { link } : {} });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { branches, truncada } = await gh.listBranches("", "octocat", "hello");
    expect(branches).toHaveLength(20);
    expect(truncada).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/branches"))).toHaveLength(20);
    expect(picoSimultaneo).toBeLessThanOrEqual(4);
  });

  it("branch que escorrega entre páginas durante a leitura não vem duplicada", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("/branches")) return jsonResponse({ default_branch: "a" });
      if (url.includes("page=2")) return jsonResponse([{ name: "b" }, { name: "c" }]);
      return jsonResponse([{ name: "a" }, { name: "b" }], { headers: { link: '<https://x/branches?page=2>; rel="last"' } });
    }));
    expect((await gh.listBranches("", "octocat", "hello")).branches).toEqual(["a", "b", "c"]);
  });

  it("falha visível quando uma página do meio dá erro, em vez de devolver lista parcial", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("/branches")) return jsonResponse({ default_branch: "main" });
      if (url.includes("page=2")) return jsonResponse({ message: "boom" }, { status: 502 });
      return jsonResponse([{ name: "main" }], { headers: { link: '<https://x/branches?page=2>; rel="last"' } });
    }));
    await expect(gh.listBranches("", "octocat", "hello")).rejects.toThrow(/502/);
  });

  it("sem branch padrão legível, devolve a lista como veio e defaultBranch null", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("/branches") ? jsonResponse([{ name: "a" }, { name: "b" }]) : jsonResponse({}, { status: 404 })));
    expect(await gh.listBranches("", "octocat", "hello")).toEqual({ branches: ["a", "b"], defaultBranch: null, truncada: false });
  });

  it("rejects path segments that are not repository names", async () => {
    const { gh } = await fresh();
    await expect(gh.listBranches("", "../../etc", "repo")).rejects.toThrow(/invalid owner/);
    await expect(gh.listBranches("", "octocat", "a b")).rejects.toThrow(/invalid repository/);
  });
});

describe("listOpenPulls", () => {
  const pull = (n: number, over: Record<string, unknown> = {}) => ({
    number: n,
    title: `PR ${n}`,
    html_url: `https://github.com/octocat/hello/pull/${n}`,
    draft: false,
    updated_at: "2026-11-16T12:00:00Z",
    user: { login: "alice" },
    head: { ref: `feat-${n}`, repo: { full_name: "octocat/hello" } },
    base: { ref: "main", repo: { full_name: "octocat/hello" } },
    ...over,
  });

  it("lê as PRs abertas do GitHub e marca a que vem de fork", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    const fetchMock = vi.fn(async () => jsonResponse([
      pull(7),
      pull(8, { draft: true, head: { ref: "patch", repo: { full_name: "stranger/hello" } } }),
      pull(9, { head: { ref: "gone", repo: null } }),
    ]));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.listOpenPulls("", "octocat", "hello")).toEqual([
      { number: 7, title: "PR 7", url: "https://github.com/octocat/hello/pull/7", author: "alice", branch: "feat-7", base: "main", fromFork: false, draft: false, updatedAt: "2026-11-16T12:00:00Z" },
      { number: 8, title: "PR 8", url: "https://github.com/octocat/hello/pull/8", author: "alice", branch: "patch", base: "main", fromFork: true, draft: true, updatedAt: "2026-11-16T12:00:00Z" },
      { number: 9, title: "PR 9", url: "https://github.com/octocat/hello/pull/9", author: "alice", branch: "gone", base: "main", fromFork: true, draft: false, updatedAt: "2026-11-16T12:00:00Z" },
    ]);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain("/repos/octocat/hello/pulls?state=open");
  });

  it("lê todas as páginas, não só as 100 primeiras", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("page=2")
        ? jsonResponse([pull(101)])
        : jsonResponse(Array.from({ length: 100 }, (_, i) => pull(i + 1)))));
    expect(await gh.listOpenPulls("", "octocat", "hello")).toHaveLength(101);
  });

  it("repositório que a conta não enxerga é null, não lista vazia: 404 (privado) e 403 (SSO, permissão)", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Not Found" }, { status: 404 })));
    expect(await gh.listOpenPulls("", "octocat", "hello")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Resource protected by organization SAML enforcement" }, { status: 403 })));
    expect(await gh.listOpenPulls("", "octocat", "hello")).toBeNull();
  });

  it("limite de uso (403 com a cota zerada ou retry-after) não é falta de acesso: falha à vista", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } })));
    await expect(gh.listOpenPulls("", "octocat", "hello")).rejects.toThrow(/403/);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, { status: 403, headers: { "retry-after": "60" } })));
    await expect(gh.listOpenPulls("", "octocat", "hello")).rejects.toThrow(/403/);
    // the secondary limit may come with quota left and no retry-after: only the body says it
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(
      { message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." },
      { status: 403, headers: { "x-ratelimit-remaining": "4000" } },
    )));
    await expect(gh.listOpenPulls("", "octocat", "hello")).rejects.toThrow(/403/);
  });

  it("404 numa página seguinte não descarta as lidas como se fosse falta de acesso", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("page=2")
        ? jsonResponse({ message: "Not Found" }, { status: 404 })
        : jsonResponse(Array.from({ length: 100 }, (_, i) => pull(i + 1)))));
    await expect(gh.listOpenPulls("", "octocat", "hello")).rejects.toThrow(/404/);
  });

  it("erro do GitHub falha à vista, nunca vira lista vazia", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Server Error" }, { status: 500 })));
    await expect(gh.listOpenPulls("", "octocat", "hello")).rejects.toThrow(/500/);
  });

  it("rejects path segments that are not repository names", async () => {
    const { gh } = await fresh();
    await expect(gh.listOpenPulls("", "../../etc", "repo")).rejects.toThrow(/invalid owner/);
  });
});

describe("readPull", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    number: 7, title: "PR 7", html_url: "https://github.com/octocat/hello/pull/7", draft: false, state: "open",
    updated_at: "2026-11-16T12:00:00Z", user: { login: "alice" },
    head: { ref: "feat-7", repo: { full_name: "octocat/hello" } }, base: { ref: "main" }, ...over,
  });

  it("lê UMA PR pelo número, dizendo se está aberta", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    const fetchMock = vi.fn(async () => jsonResponse(row({ state: "closed" })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.readPull("", "octocat", "hello", 7)).toMatchObject({ number: 7, branch: "feat-7", base: "main", fromFork: false, open: false });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toMatch(/\/repos\/octocat\/hello\/pulls\/7$/);
  });

  it.each([
    { state: "closed", merged_at: "2026-12-01T19:13:20Z", mergedAt: Date.parse("2026-12-01T19:13:20Z") },
    { state: "closed", merged_at: null, mergedAt: undefined },
    { state: "open", merged_at: null, mergedAt: undefined },
  ])("PR $state com merged_at $merged_at diz quando foi mergeada", async ({ state, merged_at, mergedAt }) => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(row({ state, merged_at }))));
    const pull = await gh.readPull("", "octocat", "hello", 7);
    expect(pull?.mergedAt).toBe(mergedAt);
    expect(pull && "mergedAt" in pull).toBe(mergedAt !== undefined);
  });

  it("PR inexistente é null; outro erro do GitHub falha à vista", async () => {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Not Found" }, { status: 404 })));
    expect(await gh.readPull("", "octocat", "hello", 7)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 502 })));
    await expect(gh.readPull("", "octocat", "hello", 7)).rejects.toThrow(/502/);
  });
});

describe("githubClient.findPullByHead", () => {
  const checkRun = (conclusion: string | null) => ({ __typename: "CheckRun", conclusion });
  const pullNode = (over: Record<string, unknown> = {}, rollup: unknown = null) => ({
    number: 12, title: "feat: issue 46", url: "https://github.com/octocat/hello/pull/12",
    state: "OPEN", isDraft: false, headRefName: "fix-issue-46", baseRefName: "dev",
    commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
    ...over,
  });
  const answer = (nodes: unknown[]) => jsonResponse({ data: { repository: { pullRequests: { nodes } } } });

  async function connected() {
    const { gh } = await fresh();
    stubIdentity("octocat");
    await gh.connect("personal", "ghp_token");
    return gh;
  }

  it("acha o PR pela branch numa chamada só, com o resumo dos checks", async () => {
    const gh = await connected();
    const contexts = {
      totalCount: 4,
      nodes: [checkRun("SUCCESS"), checkRun("SKIPPED"), checkRun("FAILURE"), { __typename: "StatusContext", state: "SUCCESS" }],
    };
    const fetchMock = vi.fn(async () => answer([pullNode({}, { state: "FAILURE", contexts })]));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46" })).toEqual({
      number: 12, title: "feat: issue 46", url: "https://github.com/octocat/hello/pull/12",
      state: "open", head: "fix-issue-46", base: "dev",
      checks: { state: "failed", passed: 3, total: 4 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/graphql");
    expect(JSON.parse(String(init.body)).variables).toEqual({
      owner: "octocat", repo: "hello", head: "fix-issue-46", base: null, states: null,
    });
  });

  it("busca só entre os PRs abertos quando pedido, para um PR fechado mais recente não esconder o aberto", async () => {
    const gh = await connected();
    const fetchMock = vi.fn(async () => answer([]));
    vi.stubGlobal("fetch", fetchMock);
    await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "prod", openOnly: true });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const request = JSON.parse(String(init.body));
    expect(request.variables.states).toEqual(["OPEN"]);
    expect(request.query).toContain("states: $states");
  });

  it("a base pedida vai para a consulta", async () => {
    const gh = await connected();
    const fetchMock = vi.fn(async () => answer([]));
    vi.stubGlobal("fetch", fetchMock);
    await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46", base: "dev" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).variables.base).toBe("dev");
  });

  it.each([
    { node: { state: "OPEN", isDraft: true }, state: "draft" },
    { node: { state: "MERGED" }, state: "merged" },
    { node: { state: "CLOSED" }, state: "closed" },
  ])("PR $node.state vira o estado $state", async ({ node, state }) => {
    const gh = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => answer([pullNode(node)])));
    expect((await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46" }))?.state).toBe(state);
  });

  it.each([
    { rollup: "SUCCESS", state: "passed" },
    { rollup: "ERROR", state: "failed" },
    { rollup: "PENDING", state: "pending" },
    { rollup: "EXPECTED", state: "pending" },
  ])("checks $rollup viram $state", async ({ rollup, state }) => {
    const gh = await connected();
    const contexts = { totalCount: 1, nodes: [checkRun(null)] };
    vi.stubGlobal("fetch", vi.fn(async () => answer([pullNode({}, { state: rollup, contexts })])));
    const pull = await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46" });
    expect(pull?.checks).toEqual({ state, passed: 0, total: 1 });
  });

  it("PR sem checks não traz o resumo", async () => {
    const gh = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => answer([pullNode()])));
    const pull = await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46" });
    expect(pull).not.toHaveProperty("checks");
  });

  it("branch sem PR é null", async () => {
    const gh = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => answer([])));
    expect(await gh.githubClient.findPullByHead("", "octocat", "hello", { head: "fix-issue-46" })).toBeNull();
  });

  it("repositório que a conta não vê e erro do GitHub falham à vista", async () => {
    const gh = await connected();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] })));
    await expect(gh.githubClient.findPullByHead("", "octocat", "hello", { head: "x" })).rejects.toThrow(/not visible/);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 502 })));
    await expect(gh.githubClient.findPullByHead("", "octocat", "hello", { head: "x" })).rejects.toThrow(/502/);
  });
});

describe("githubClient.readHasPullRequestWorkflow", () => {
  const workflowFile = (text: string) => jsonResponse({ content: Buffer.from(text).toString("base64"), encoding: "base64" });

  it.each([
    ["roda em pull_request", "on:\n  pull_request:\n  push:\n    branches: [main]\n", true],
    ["lista pull_request entre colchetes", "on: [push, pull_request]\n", true],
    ["só roda em push", "on:\n  push:\n    branches: [main]\n", false],
    ["só roda em pull_request_target", "on:\n  pull_request_target:\n", false],
  ])("workflow que %s", async (_case, text, expected) => {
    const { gh } = await fresh();
    const fetchMock = vi.fn(async (url: string) => url.includes("/contents/.github/workflows?")
      ? jsonResponse([{ type: "file", name: "ci.yml", path: ".github/workflows/ci.yml" }, { type: "file", name: "README", path: ".github/workflows/README" }])
      : workflowFile(text));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.githubClient.readHasPullRequestWorkflow("tok", "octocat/hello", "main")).toBe(expected);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/octocat/hello/contents/.github/workflows?ref=main",
      "https://api.github.com/repos/octocat/hello/contents/.github/workflows/ci.yml?ref=main",
    ]);
  });

  it("repositório sem a pasta de workflows não tem CI", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Not Found" }, { status: 404 })));
    expect(await gh.githubClient.readHasPullRequestWorkflow("tok", "octocat/hello", "main")).toBe(false);
  });

  it("falha do GitHub ao ler a pasta não vira 'sem CI'", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 502 })));
    await expect(gh.githubClient.readHasPullRequestWorkflow("tok", "octocat/hello", "main")).rejects.toThrow(/502/);
  });
});

describe("githubClient.readPullRequestTestMerge", () => {
  it.each([
    ["combinado com a base", true, { mergeable: true, testMergeSha: "f".repeat(40) }],
    ["ainda sendo combinado, sem devolver o commit combinado antigo", null, { mergeable: null }],
    ["em conflito com a base, sem devolver o commit combinado antigo", false, { mergeable: false }],
  ])("lê a abertura e a situação do PR %s", async (_case, mergeable, testMerge) => {
    const { gh } = await fresh();
    const fetchMock = vi.fn(async () => jsonResponse({ created_at: "2026-12-28T20:00:00Z", mergeable, merge_commit_sha: "f".repeat(40) }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await gh.githubClient.readPullRequestTestMerge("tok", "octocat/hello", 7)).toEqual({ openedAt: Date.UTC(2026, 11, 28, 20), ...testMerge });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.github.com/repos/octocat/hello/pulls/7");
  });

  it("falha do GitHub falha à vista", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 500 })));
    await expect(gh.githubClient.readPullRequestTestMerge("tok", "octocat/hello", 7)).rejects.toThrow(/500/);
  });
});

describe("githubClient.listPullRequestFiles", () => {
  it("lê todas as páginas dos arquivos do PR", async () => {
    const { gh } = await fresh();
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ filename: `src/${index}.ts` }));
    const fetchMock = vi.fn(async (url: string) => jsonResponse(url.endsWith("&page=1") ? firstPage : [{ filename: "README.md" }]));
    vi.stubGlobal("fetch", fetchMock);
    const files = await gh.githubClient.listPullRequestFiles("tok", "octocat/hello", 7);
    expect(files).toHaveLength(101);
    expect(files.at(-1)).toBe("README.md");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falha do GitHub falha à vista", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 500 })));
    await expect(gh.githubClient.listPullRequestFiles("tok", "octocat/hello", 7)).rejects.toThrow(/500/);
  });
});

describe("githubClient.listWorkflowRuns", () => {
  it("lê as execuções do commit com a tentativa de cada uma", async () => {
    const { gh } = await fresh();
    const fetchMock = vi.fn(async () => jsonResponse({
      workflow_runs: [{ id: 7, name: "CI", status: "completed", conclusion: "failure", run_attempt: 2, event: "pull_request", html_url: "https://github.com/octocat/hello/actions/runs/7" }],
    }));
    vi.stubGlobal("fetch", fetchMock);
    const sha = "a".repeat(40);
    expect(await gh.githubClient.listWorkflowRuns("tok", "octocat/hello", sha)).toEqual([
      { id: 7, name: "CI", status: "completed", conclusion: "failure", runAttempt: 2, event: "pull_request", url: "https://github.com/octocat/hello/actions/runs/7" },
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://api.github.com/repos/octocat/hello/actions/runs?head_sha=${sha}&per_page=100`);
  });

  it("falha do GitHub falha à vista", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "boom" }, { status: 500 })));
    await expect(gh.githubClient.listWorkflowRuns("tok", "octocat/hello", "a".repeat(40))).rejects.toThrow(/500/);
  });
});

describe("githubClient.rerunFailedJobs", () => {
  it("pede ao GitHub para re-rodar só os jobs que falharam", async () => {
    const { gh } = await fresh();
    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await gh.githubClient.rerunFailedJobs("tok", "octocat/hello", 7);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/octocat/hello/actions/runs/7/rerun-failed-jobs",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("conta sem permissão de Actions diz o que falta", async () => {
    const { gh } = await fresh();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "Resource not accessible" }, { status: 403 })));
    await expect(gh.githubClient.rerunFailedJobs("tok", "octocat/hello", 7)).rejects.toThrow(/Actions/);
  });
});

describe("splitRepo", () => {
  it("splits and validates owner/repo", async () => {
    const { gh } = await fresh();
    expect(gh.splitRepo("octocat/hello")).toEqual({ owner: "octocat", repo: "hello" });
    expect(() => gh.splitRepo("octocat")).toThrow(/invalid repository name/);
    expect(() => gh.splitRepo("a/b/c")).toThrow(/invalid repository name/);
  });
});
