import { secretGet, secretSet, secretDelete } from "../../secrets/vault.js";
import { logger } from "../../utils/logger.js";
import type { BranchPr, BranchPrChecks, BranchPrChecksState, BranchPrState } from "./branchPr.types.js";
import type { PullRequestTestMerge } from "./pullRequestTestMerge.types.js";
import type { WorkflowRun } from "./workflowRun.types.js";
import {
  addGithubConnection,
  clearGithubConnections,
  listGithubConnections,
  removeGithubConnection,
  updateGithubConnection,
  type GithubConnection,
  type Project,
} from "../board/registry.js";

/**
 * GITHUB — vibehub talks to GitHub for exactly three things: listing the repos you can work on,
 * listing their branches, and handing an EPHEMERAL credential to `git clone/fetch` inside the
 * runner.
 *
 * MULTIPLE ACCOUNTS. A personal account and an org account are the normal case, so the unit here is
 * a CONNECTION: an identity in the board document (`githubConnections`) plus one token in the vault
 * under `GITHUB_TOKEN_<ID>`. A project names the connection it clones with; a project that names
 * none uses the first one, which is exactly how a single-account install behaves.
 *
 * There is no OAuth flow: you PASTE a token (a fine-grained PAT with Contents read/write, or a
 * classic token with `repo`). That is the whole login story, and the UI says so.
 *
 * The tokens never leave this process except as an http header. In particular they never land in
 * `/work/<repo>/.git/config`, which any process in the container can read — including the agent
 * itself, which routinely processes untrusted repository content and has network egress. The
 * credential travels per-command, as an http header, through stdin.
 */

/** Where the SINGLE token used to live, before connections existed. Migrated away on first load. */
export const GITHUB_TOKEN_KEY = "GITHUB_TOKEN";
const API = "https://api.github.com";

/** Vault key holding the token of a connection. The id is validated by the registry. */
export function tokenKeyFor(connectionId: string): string {
  return `${GITHUB_TOKEN_KEY}_${connectionId}`;
}

export interface GithubIdentity {
  login: string;
  name: string | null;
  email: string | null;
  /** OAuth scopes the token carries, when GitHub reports them (classic tokens only). */
  scopes: string[];
}

/** A connection plus the result of checking its token against GitHub right now. */
export interface GithubConnectionState extends GithubConnection {
  /** The stored token still works. */
  ok: boolean;
  /** Why it does not (revoked, expired, network) — the UI shows "reconnect". */
  error?: string;
}

export interface GithubState {
  connections: GithubConnectionState[];
}

export interface GithubRepo {
  fullName: string;
  cloneUrl: string;
  private: boolean;
  defaultBranch: string;
  updatedAt: string;
  description: string | null;
}

/** Ceiling for one GitHub call. Nothing here is worth blocking a request on for longer. */
const GITHUB_TIMEOUT_MS = 8_000;

async function githubFetch(path: string, token: string, method: "GET" | "POST" = "GET"): Promise<Response> {
  return await fetch(`${API}${path}`, {
    method,
    // Without this an unreachable github.com does not fail — it HANGS, and it hangs inside whatever
    // request asked (the setup probe used to be one of them, which is a blank app until it gives up).
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "vibehub",
    },
  });
}

// ---------------------------------------------------------------------------
// Migration: the pre-connections single token
// ---------------------------------------------------------------------------

let migration: Promise<void> | null = null;

/**
 * MIGRATION — an install from before multiple accounts has one token under `GITHUB_TOKEN` and no
 * connections. Turn it into connection #1 and MOVE the secret to `GITHUB_TOKEN_<ID>`.
 *
 * Idempotent by construction: it only fires when the old key exists AND the list is empty, and the
 * move deletes the old key, so a second run is a no-op. Serialized through a module promise so two
 * concurrent requests cannot both migrate.
 *
 * The identity comes from GitHub when reachable; when it is not (offline, dead token) the token is
 * STILL migrated — losing a stored credential because a network call failed would be the worse bug.
 */
export async function migrateLegacyToken(): Promise<void> {
  if (!migration) {
    migration = (async () => {
      const legacy = await secretGet(GITHUB_TOKEN_KEY);
      if (!legacy) return;
      if ((await listGithubConnections()).length > 0) return;
      let login = "";
      let scopes: string[] = [];
      try {
        const identity = await identify(legacy);
        login = identity.login;
        scopes = identity.scopes;
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "migrating the GitHub token without a live identity check");
      }
      const connection = await addGithubConnection({
        login: login || "github",
        label: login || "GitHub",
        scopes,
      });
      await secretSet(tokenKeyFor(connection.id), legacy);
      await secretDelete(GITHUB_TOKEN_KEY);
      logger.info(
        { audit: true, action: "github.migrate", id: connection.id, login: connection.login },
        "migrated the single GitHub token into a connection",
      );
    })().catch((err) => {
      // A failed migration must not poison every later call — retry on the next one.
      migration = null;
      throw err;
    });
  }
  return await migration;
}

/** Tests and hot-reload only. */
export function resetMigrationForTesting(): void {
  migration = null;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** Checks a token against the API and returns who it belongs to. Throws when it is not usable. */
export async function identify(token: string): Promise<GithubIdentity> {
  const res = await githubFetch("/user", token);
  if (res.status === 401) throw new Error("GitHub rejected this token (401) — is it expired or revoked?");
  if (!res.ok) throw new Error(`GitHub returned ${res.status} while checking the token`);
  const body = (await res.json()) as { login: string; name: string | null; email: string | null };
  const scopeHeader = res.headers.get("x-oauth-scopes") ?? "";
  return {
    login: body.login,
    name: body.name ?? null,
    email: body.email ?? null,
    scopes: scopeHeader.split(",").map((s) => s.trim()).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export async function listConnections(): Promise<GithubConnection[]> {
  await migrateLegacyToken();
  return await listGithubConnections();
}

/**
 * Adds an account: validate the pasted token against GitHub, record the identity, store the secret.
 * Returns the connection AND the identity, because the caller (the wizard) uses the email to seed
 * the git identity of a fresh install.
 */
export async function connect(
  label: string,
  token: string,
): Promise<{ connection: GithubConnection; identity: GithubIdentity }> {
  await migrateLegacyToken();
  const clean = String(token ?? "").trim();
  if (!clean) throw new Error("token cannot be empty");
  const identity = await identify(clean);
  const connection = await addGithubConnection({
    login: identity.login,
    label: String(label ?? "").trim() || identity.login,
    scopes: identity.scopes,
  });
  await secretSet(tokenKeyFor(connection.id), clean);
  logger.info(
    { audit: true, action: "github.connect", id: connection.id, login: identity.login },
    "GitHub account connected",
  );
  return { connection, identity };
}

/**
 * BACKWARD COMPATIBILITY for the setup wizard's `POST /api/github/token`: create the first
 * connection, or replace the token of the one that already exists. An install that never had more
 * than one account keeps behaving exactly as before.
 */
export async function connectOrReplaceFirst(
  token: string,
  label?: string,
): Promise<{ connection: GithubConnection; identity: GithubIdentity }> {
  await migrateLegacyToken();
  const clean = String(token ?? "").trim();
  if (!clean) throw new Error("token cannot be empty");
  const existing = (await listGithubConnections())[0];
  if (!existing) return await connect(label ?? "", clean);
  const identity = await identify(clean);
  await secretSet(tokenKeyFor(existing.id), clean);
  const connection = await updateGithubConnection(existing.id, {
    login: identity.login,
    scopes: identity.scopes,
    ...(label?.trim() ? { label: label.trim() } : {}),
  });
  logger.info(
    { audit: true, action: "github.replace", id: connection.id, login: identity.login },
    "GitHub token replaced",
  );
  return { connection, identity };
}

/** Removes one account. THROWS while a project still points at it (the registry decides). */
export async function removeConnection(id: string): Promise<GithubConnection> {
  await migrateLegacyToken();
  const removed = await removeGithubConnection(id);
  await secretDelete(tokenKeyFor(removed.id));
  logger.info({ audit: true, action: "github.remove", id: removed.id }, "GitHub account removed");
  return removed;
}

/** Forgets EVERY account — the "disconnect GitHub" button. */
export async function disconnect(): Promise<void> {
  await migrateLegacyToken();
  const gone = await clearGithubConnections();
  for (const c of gone) await secretDelete(tokenKeyFor(c.id));
  await secretDelete(GITHUB_TOKEN_KEY);
  logger.info({ audit: true, action: "github.disconnect", count: gone.length }, "GitHub disconnected");
}

/** State for the UI: every connection with a live identity check. Never throws — a dead token is a state. */
export async function state(): Promise<GithubState> {
  const connections = await listConnections();
  const checked = await Promise.all(
    connections.map(async (c): Promise<GithubConnectionState> => {
      const token = await secretGet(tokenKeyFor(c.id));
      if (!token) return { ...c, ok: false, error: "no token stored for this account — paste it again" };
      try {
        const identity = await identify(token);
        return { ...c, login: identity.login, scopes: identity.scopes, ok: true };
      } catch (err) {
        return { ...c, ok: false, error: (err as Error).message };
      }
    }),
  );
  return { connections: checked };
}

// ---------------------------------------------------------------------------
// Credential resolution
// ---------------------------------------------------------------------------

/**
 * The connection a request means: the one it named, or — when it named none — the first stored
 * account. THROWS with a message the UI can show verbatim when there is nothing to fall back to.
 */
export async function resolveConnection(connectionId?: string | null): Promise<GithubConnection> {
  const connections = await listConnections();
  if (connections.length === 0) throw new Error("GitHub is not connected — paste a token in Settings");
  const wanted = String(connectionId ?? "").trim();
  if (!wanted) return connections[0]!;
  const found = connections.find((c) => c.id === wanted);
  if (!found) throw new Error(`GitHub account '${wanted}' does not exist — pick another one in Settings`);
  return found;
}

/** The token behind a connection. THROWS when the account exists but its secret is gone. */
export async function tokenFor(connectionId?: string | null): Promise<string> {
  const connection = await resolveConnection(connectionId);
  const token = await secretGet(tokenKeyFor(connection.id));
  if (!token) throw new Error(`no token stored for the GitHub account '${connection.label}' — paste it again`);
  return token;
}

/**
 * The header git uses to authenticate a single clone/fetch OF THIS PROJECT. Built fresh per command
 * and passed via `GIT_CONFIG_*` so it lives only in that process's environment — never in a config
 * file, never in argv, never persisted in the runner.
 */
export async function gitAuthHeaderFor(project: Pick<Project, "githubConnectionId">): Promise<string> {
  const token = await tokenFor(project?.githubConnectionId);
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Repos and branches
// ---------------------------------------------------------------------------

/**
 * Repositories the token can push to, newest first. `q` filters client-side on full name so typing
 * in the picker stays instant and does not burn search API quota.
 */
export async function listRepos(connectionId?: string | null, q = "", limit = 100): Promise<GithubRepo[]> {
  const token = await tokenFor(connectionId);
  const repos: GithubRepo[] = [];
  const perPage = 100;
  for (let page = 1; page <= 5 && repos.length < limit; page += 1) {
    const res = await githubFetch(`/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`, token);
    if (!res.ok) throw new Error(`GitHub returned ${res.status} while listing repositories`);
    const body = (await res.json()) as {
      full_name: string; clone_url: string; private: boolean; default_branch: string;
      updated_at: string; description: string | null;
    }[];
    for (const r of body) {
      repos.push({
        fullName: r.full_name,
        cloneUrl: r.clone_url,
        private: r.private,
        defaultBranch: r.default_branch,
        updatedAt: r.updated_at,
        description: r.description,
      });
    }
    if (body.length < perPage) break;
  }
  const needle = q.trim().toLowerCase();
  const filtered = needle ? repos.filter((r) => r.fullName.toLowerCase().includes(needle)) : repos;
  return filtered.slice(0, limit);
}

/** Whether the connection's account can push to `fullName`, by `permissions.push` of GET /repos/{owner}/{repo}. */
export async function canPushToRepo(connectionId: string, fullName: string): Promise<boolean> {
  const { owner, repo } = splitRepo(fullName);
  const token = await tokenFor(connectionId);
  const response = await githubFetch(`/repos/${owner}/${repo}`, token);
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub returned ${response.status} while checking access to ${fullName}`);
  }
  const body = (await response.json()) as { permissions?: { push?: boolean } };
  return body.permissions?.push === true;
}

export interface RepoBranches {
  branches: string[];
  defaultBranch: string | null;
  /** The repo has more branches than `MAX_BRANCH_PAGES` pages hold; the list came truncated. */
  truncada: boolean;
}

/** Cap of pages of 100: a repo with more than 2000 branches lists the first 2000. */
const MAX_BRANCH_PAGES = 20;

/** Pages fetched at the same time: a bigger burst triggers GitHub's secondary limit (403). */
const CONCURRENT_PAGES = 4;

/**
 * All the repository's branches, in GitHub's order, with the default one apart (sorting for display is
 * the front's job). Reads from GitHub on every call (no cache), so a deleted branch disappears and a new
 * branch shows up. Page 1 says in `Link` how many there are; the rest come out in batches.
 */
export async function listBranches(connectionId: string | null | undefined, owner: string, repo: string): Promise<RepoBranches> {
  assertRepoPart(owner, "owner");
  assertRepoPart(repo, "repository");
  const token = await tokenFor(connectionId);
  const fetchPage = (page: number) => githubFetch(`/repos/${owner}/${repo}/branches?per_page=100&page=${page}`, token);
  const [firstPage, repoRes] = await Promise.all([fetchPage(1), githubFetch(`/repos/${owner}/${repo}`, token)]);
  const responses = [firstPage];
  const discardResponses = () => Promise.all([repoRes, ...responses].map((res) => res.body?.cancel()));
  if (!firstPage.ok) {
    await discardResponses();
    throw new Error(`GitHub returned ${firstPage.status} while listing branches`);
  }
  const githubPages = lastPageFromLink(firstPage.headers.get("link"));
  const lastPage = Math.min(githubPages, MAX_BRANCH_PAGES);
  for (let start = 2; start <= lastPage; start += CONCURRENT_PAGES) {
    const end = Math.min(start + CONCURRENT_PAGES - 1, lastPage);
    const batch = await Promise.all(Array.from({ length: end - start + 1 }, (_, i) => fetchPage(start + i)));
    responses.push(...batch);
    const failed = batch.find((res) => !res.ok);
    if (failed) {
      await discardResponses();
      throw new Error(`GitHub returned ${failed.status} while listing branches`);
    }
  }
  const pages = await Promise.all(responses.map((res) => res.json() as Promise<{ name: string }[]>));
  const branches = [...new Set(pages.flat().map((b) => b.name))];
  const defaultBranch = repoRes.ok ? ((await repoRes.json()) as { default_branch: string }).default_branch : null;
  if (!repoRes.ok) await repoRes.body?.cancel();
  return { branches, defaultBranch, truncada: githubPages > MAX_BRANCH_PAGES };
}

export interface OpenPull {
  number: number;
  title: string;
  url: string;
  author: string;
  branch: string;
  base: string;
  /** The head lives in another repository (a fork, or one GitHub no longer shows): nowhere to push a fix. */
  fromFork: boolean;
  draft: boolean;
  updatedAt: string;
}

/** The fields of a GitHub pull request read here (REST `pulls` endpoints). */
interface GithubPullRow {
  number: number; title: string; html_url: string; draft: boolean; updated_at: string; state: string; merged_at: string | null;
  user: { login: string } | null;
  head: { ref: string; repo: { full_name: string } | null };
  base: { ref: string };
}

/** A GitHub pull request row as {@link OpenPull}. `fullName` is the project's `owner/repo`, lowercased. PURE. */
function openPullOf(row: GithubPullRow, fullName: string): OpenPull {
  return {
    number: row.number,
    title: row.title,
    url: row.html_url,
    author: row.user?.login ?? "",
    branch: row.head.ref,
    base: row.base.ref,
    fromFork: row.head.repo?.full_name.toLowerCase() !== fullName,
    draft: row.draft,
    updatedAt: row.updated_at,
  };
}

/** Cap of pages of 100 open PRs: more than 500 open at once is not a list anyone picks from. */
const MAX_PULL_PAGES = 5;

/**
 * The repository's OPEN pull requests, read from GitHub on every call: the PR analysis picks from what
 * is on GitHub right now, never from a list kept by vibehub (a PR opened by hand shows up at once).
 * `null` = the account does not see the repository, on the first page: 404 for a private repository the
 * token does not reach (or one that is gone), 403 for an organization's SAML SSO not authorized or a
 * fine-grained token without "Pull requests: read". A rate limit is also a 403 — the quota at zero, a
 * `retry-after`, or only the body's message for the secondary limit, which may come with quota left and
 * no `retry-after`: that one throws, like any other failure.
 */
export async function listOpenPulls(connectionId: string | null | undefined, owner: string, repo: string): Promise<OpenPull[] | null> {
  assertRepoPart(owner, "owner");
  assertRepoPart(repo, "repository");
  const token = await tokenFor(connectionId);
  const fullName = `${owner}/${repo}`.toLowerCase();
  const pulls: OpenPull[] = [];
  const perPage = 100;
  for (let page = 1; page <= MAX_PULL_PAGES; page += 1) {
    const res = await githubFetch(`/repos/${owner}/${repo}/pulls?state=open&per_page=${perPage}&page=${page}&sort=updated&direction=desc`, token);
    if (page === 1 && (res.status === 404 || res.status === 403)) {
      if (!(await isRateLimited(res))) return null;
      throw new Error(`GitHub returned ${res.status} while listing pull requests`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while listing pull requests`);
    }
    const body = (await res.json()) as GithubPullRow[];
    pulls.push(...body.map((row) => openPullOf(row, fullName)));
    if (body.length < perPage) break;
  }
  return pulls;
}

/**
 * Whether a 403 is GitHub's rate limit rather than a refusal of the repository (see {@link listOpenPulls}).
 * Reads (and so consumes) the body: the secondary limit only says so in its `message`.
 */
async function isRateLimited(res: Response): Promise<boolean> {
  const body = await res.text();
  if (res.status !== 403) return false;
  if (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")) return true;
  return /rate limit/i.test(body);
}

/**
 * ONE pull request by number, as GitHub has it now, with whether it is still open. `null` = GitHub does
 * not know it (404); any other failure throws. Starting an analysis reads only the PR it was asked for.
 */
export async function readPull(
  connectionId: string | null | undefined, owner: string, repo: string, number: number,
): Promise<(OpenPull & { open: boolean; mergedAt?: number }) | null> {
  assertRepoPart(owner, "owner");
  assertRepoPart(repo, "repository");
  if (!Number.isInteger(number) || number <= 0) throw new Error(`invalid pull request number: '${number}'`);
  const token = await tokenFor(connectionId);
  const res = await githubFetch(`/repos/${owner}/${repo}/pulls/${number}`, token);
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`GitHub returned ${res.status} while reading the pull request`);
  }
  const row = (await res.json()) as GithubPullRow;
  return {
    ...openPullOf(row, `${owner}/${repo}`.toLowerCase()),
    open: row.state === "open",
    ...(row.merged_at ? { mergedAt: Date.parse(row.merged_at) } : {}),
  };
}

/** The number of the `rel="last"` page of GitHub's `Link` header; without it, there is only one page. */
function lastPageFromLink(link: string | null): number {
  const last = link?.match(/[?&]page=(\d+)[^>]*>;\s*rel="last"/);
  return last ? Number(last[1]) : 1;
}

/** GitHub path segments are `[A-Za-z0-9._-]` — anything else is someone probing the URL. */
function assertRepoPart(value: string, what: string): string {
  const v = String(value ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v)) throw new Error(`invalid ${what}: '${value}'`);
  return v;
}

/** Splits "owner/repo" into its parts, validating both. */
export function splitRepo(fullName: string): { owner: string; repo: string } {
  const [owner, repo, ...rest] = String(fullName ?? "").trim().split("/");
  if (!owner || !repo || rest.length > 0) throw new Error(`invalid repository name: '${fullName}'`);
  return { owner: assertRepoPart(owner, "owner"), repo: assertRepoPart(repo, "repository") };
}

const PULL_BY_HEAD_QUERY = `query($owner: String!, $repo: String!, $head: String!, $base: String, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $repo) {
    pullRequests(headRefName: $head, baseRefName: $base, states: $states, first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number title url state isDraft headRefName baseRefName
        commits(last: 1) { nodes { commit { statusCheckRollup {
          state
          contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { conclusion } ... on StatusContext { state } } }
        } } } }
      }
    }
  }
}`;

interface GithubCheckContext { __typename: string; conclusion?: string | null; state?: string }

interface GithubStatusCheckRollup { state: string; contexts: { totalCount: number; nodes: GithubCheckContext[] } }

interface GithubPullNode {
  number: number; title: string; url: string; state: string; isDraft: boolean; headRefName: string; baseRefName: string;
  commits: { nodes: { commit: { statusCheckRollup: GithubStatusCheckRollup | null } }[] };
}

interface GithubPullByHeadAnswer { data?: { repository: { pullRequests: { nodes: GithubPullNode[] } } | null } }

const PASSED_CHECK_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

const CHECKS_STATE_BY_ROLLUP: Record<string, BranchPrChecksState> = {
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
  PENDING: "pending",
  EXPECTED: "pending",
};

const PULL_REQUEST_FILES_PER_PAGE = 100;

export const githubClient = {
  async findPullByHead(
    connectionId: string | null | undefined, owner: string, repo: string, lookup: { head: string; base?: string; openOnly?: true },
  ): Promise<BranchPr | null> {
    const token = await tokenFor(connectionId);
    const res = await fetch(`${API}/graphql`, {
      method: "POST",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "vibehub" },
      body: JSON.stringify({
        query: PULL_BY_HEAD_QUERY,
        variables: {
          owner: assertRepoPart(owner, "owner"),
          repo: assertRepoPart(repo, "repository"),
          head: lookup.head,
          base: lookup.base ?? null,
          states: lookup.openOnly ? ["OPEN"] : null,
        },
      }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while looking up the branch's pull request`);
    }
    const answer = (await res.json()) as GithubPullByHeadAnswer;
    const repository = answer.data?.repository;
    if (!repository) throw new Error(`repository ${owner}/${repo} is not visible to this GitHub account`);
    const node = repository.pullRequests.nodes[0];
    return node ? githubClient.toBranchPr(node) : null;
  },

  toBranchPr(node: GithubPullNode): BranchPr {
    const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
    return {
      number: node.number,
      title: node.title,
      url: node.url,
      state: githubClient.toBranchPrState(node),
      head: node.headRefName,
      base: node.baseRefName,
      ...(rollup ? { checks: githubClient.toBranchPrChecks(rollup) } : {}),
    };
  },

  toBranchPrState(node: Pick<GithubPullNode, "state" | "isDraft">): BranchPrState {
    switch (node.state) {
      case "OPEN": return node.isDraft ? "draft" : "open";
      case "MERGED": return "merged";
      case "CLOSED": return "closed";
      default: throw new Error(`unknown pull request state from GitHub: '${node.state}'`);
    }
  },

  toBranchPrChecks(rollup: GithubStatusCheckRollup): BranchPrChecks {
    const state = CHECKS_STATE_BY_ROLLUP[rollup.state];
    if (!state) throw new Error(`unknown checks state from GitHub: '${rollup.state}'`);
    const passedContexts = rollup.contexts.nodes.filter((context) =>
      context.__typename === "StatusContext" ? context.state === "SUCCESS" : PASSED_CHECK_CONCLUSIONS.has(context.conclusion ?? ""));
    return { state, passed: passedContexts.length, total: rollup.contexts.totalCount };
  },

  async listWorkflowPaths(token: string, repoFullName: string, ref: string): Promise<string[]> {
    const { owner, repo } = splitRepo(repoFullName);
    const listing = await githubFetch(`/repos/${owner}/${repo}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`, token);
    if (listing.status === 404) {
      await listing.body?.cancel();
      return [];
    }
    if (!listing.ok) {
      await listing.body?.cancel();
      throw new Error(`GitHub returned ${listing.status} while listing the repository's workflows`);
    }
    const entries = (await listing.json()) as { type: string; name: string; path: string }[];
    return entries.filter((entry) => entry.type === "file" && /\.ya?ml$/.test(entry.name)).map((entry) => entry.path);
  },

  async readWorkflowText(token: string, repoFullName: string, ref: string, path: string): Promise<string> {
    const { owner, repo } = splitRepo(repoFullName);
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const file = await githubFetch(`/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`, token);
    if (!file.ok) {
      await file.body?.cancel();
      throw new Error(`GitHub returned ${file.status} while reading the workflow ${path}`);
    }
    const { content } = (await file.json()) as { content: string };
    return Buffer.from(content, "base64").toString("utf8");
  },

  async readHasPullRequestWorkflow(token: string, repoFullName: string, ref: string): Promise<boolean> {
    for (const path of await githubClient.listWorkflowPaths(token, repoFullName, ref)) {
      if (/\bpull_request\b/.test(await githubClient.readWorkflowText(token, repoFullName, ref, path))) return true;
    }
    return false;
  },

  async listDisabledWorkflowPaths(token: string, repoFullName: string): Promise<string[]> {
    const { owner, repo } = splitRepo(repoFullName);
    const res = await githubFetch(`/repos/${owner}/${repo}/actions/workflows?per_page=100`, token);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while reading which workflows are enabled`);
    }
    const { workflows } = (await res.json()) as { workflows: { path: string; state: string }[] };
    return workflows.filter((workflow) => workflow.state.startsWith("disabled")).map((workflow) => workflow.path);
  },

  async readEnabledWorkflowTexts(token: string, repoFullName: string, ref: string): Promise<string[]> {
    const [paths, disabledPaths] = await Promise.all([
      githubClient.listWorkflowPaths(token, repoFullName, ref),
      githubClient.listDisabledWorkflowPaths(token, repoFullName),
    ]);
    const enabledPaths = paths.filter((path) => !disabledPaths.includes(path));
    return await Promise.all(enabledPaths.map((path) => githubClient.readWorkflowText(token, repoFullName, ref, path)));
  },

  async readPullRequestTestMerge(token: string, repoFullName: string, prNumber: number): Promise<PullRequestTestMerge> {
    const { owner, repo } = splitRepo(repoFullName);
    const res = await githubFetch(`/repos/${owner}/${repo}/pulls/${prNumber}`, token);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while reading PR #${prNumber}`);
    }
    // external: `mergeable` is null while GitHub computes the test merge; only with true is `merge_commit_sha` that merge (docs.github.com, REST "Get a pull request")
    const pull = (await res.json()) as { created_at: string } & ({ mergeable: true; merge_commit_sha: string } | { mergeable: false | null });
    const openedAt = Date.parse(pull.created_at);
    return pull.mergeable ? { openedAt, mergeable: true, testMergeSha: pull.merge_commit_sha } : { openedAt, mergeable: pull.mergeable };
  },

  async listPullRequestFiles(token: string, repoFullName: string, prNumber: number, page = 1): Promise<string[]> {
    const { owner, repo } = splitRepo(repoFullName);
    const res = await githubFetch(`/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=${PULL_REQUEST_FILES_PER_PAGE}&page=${page}`, token);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while listing the files of PR #${prNumber}`);
    }
    const files = ((await res.json()) as { filename: string }[]).map((file) => file.filename);
    if (files.length < PULL_REQUEST_FILES_PER_PAGE) return files;
    return [...files, ...(await githubClient.listPullRequestFiles(token, repoFullName, prNumber, page + 1))];
  },

  async listWorkflowRuns(token: string, repoFullName: string, sha: string): Promise<WorkflowRun[]> {
    const { owner, repo } = splitRepo(repoFullName);
    const res = await githubFetch(`/repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`, token);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned ${res.status} while reading the commit's workflow runs`);
    }
    const { workflow_runs: rows } = (await res.json()) as {
      workflow_runs: { id: number; name: string; status: string; conclusion: string | null; run_attempt: number; event: string; html_url: string }[];
    };
    return rows.map((row) => ({
      id: row.id, name: row.name, status: row.status, conclusion: row.conclusion, runAttempt: row.run_attempt, event: row.event, url: row.html_url,
    }));
  },

  async rerunFailedJobs(token: string, repoFullName: string, runId: number): Promise<void> {
    const { owner, repo } = splitRepo(repoFullName);
    const res = await githubFetch(`/repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs`, token, "POST");
    await res.body?.cancel();
    if (res.status === 403) {
      throw new Error("a conta GitHub de quem mandou mergear não tem permissão para re-rodar o CI (Actions: escrita)");
    }
    if (!res.ok) throw new Error(`GitHub returned ${res.status} while re-running the failed jobs of run ${runId}`);
  },
};
