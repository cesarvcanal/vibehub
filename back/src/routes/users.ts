import type { FastifyInstance } from "fastify";
import {
  requireOwner, requireSession, requestUser, sessionUserId, clearSessionCookie, setSessionCookie,
} from "../auth/session.js";
import { endRevokedSessionSockets } from "../auth/sessionSockets.js";
import {
  getUserGit, setUserGit, removeUserGit, assertGitName, assertGitEmail, type UserGitIdentity,
} from "../auth/userGit.js";
import { isCentralOutOfReach } from "../auth/access.js";
import { cardRegistry, listGithubConnections, listAccounts, removeSharesForUser } from "../services/board/registry.js";
import { centralService } from "../services/central/central.service.js";
import { DEFAULT_ACCOUNT_SLUG } from "../services/accounts/profiles.js";
import { reapplyIdentityForUser } from "../services/board/workspace.js";
import {
  createUser, listUsers, findUser, changePassword, removeUser, setRole, assertRole, assertPassword, publicUser,
} from "../auth/users.js";
import { logger } from "../utils/logger.js";
import { sendError } from "./httpError.js";

/**
 * ACCESS — the install's people. Owner-only, all of it: creating an account, resetting somebody's
 * password, changing a role, removing a person.
 *
 * There is still no sign-up and no invitation email. The owner types a username and a password and
 * hands them over — this is a self-hosted tool for a handful of people, and a mail server (or an
 * invite-token lifecycle) would be more machinery than the problem has.
 *
 * The last owner cannot be demoted or removed (enforced in `auth/users.ts`): an install with no
 * owner is an install nobody can administer.
 */
/** Body shared by the owner's PATCH and the self-service one (the latter ignores role/password). */
interface UserPatchBody {
  password?: string;
  role?: string;
  githubConnectionId?: string | null;
  gitName?: string | null;
  gitEmail?: string | null;
  /** Owner's PATCH only — the self-service door never reads it. */
  claudeAccountSlug?: string | null;
}

/** The identity as it leaves the server: no secret in it (the token lives in the vault). PURE. */
function publicGit(git: UserGitIdentity): Omit<UserGitIdentity, "userId"> {
  const { githubConnectionId, gitName, gitEmail, claudeAccountSlug } = git;
  return { githubConnectionId, gitName, gitEmail, claudeAccountSlug };
}

/**
 * Checks the git fields of a patch WITHOUT storing anything — so a route that writes other things
 * too can refuse the whole patch before the first write. A DANGLING connection id would make every
 * push of that person fail with a credential that is not in the vault — the same guard
 * `Project.githubConnectionId` already has. THROWS on the first bad field.
 */
async function assertGitPatch(body: UserPatchBody): Promise<void> {
  const { githubConnectionId, gitName, gitEmail } = body;
  if (gitName !== undefined && gitName !== null) assertGitName(gitName);
  if (gitEmail !== undefined && gitEmail !== null) assertGitEmail(gitEmail);
  if (githubConnectionId !== undefined && githubConnectionId !== null) {
    const connections = await listGithubConnections();
    if (!connections.some((c) => c.id === githubConnectionId)) {
      throw new Error(`GitHub connection '${githubConnectionId}' does not exist`);
    }
  }
}

/**
 * The Claude account the owner ties a person to. A DANGLING slug would make every card that person
 * creates fail its creation (the card patch checks the account exists). THROWS.
 */
async function assertClaudeAccountPatch(slug: string | null | undefined): Promise<void> {
  if (slug === undefined || slug === null || slug === DEFAULT_ACCOUNT_SLUG) return;
  if (!(await listAccounts()).some((a) => a.slug === slug)) throw new Error(`Claude account '${slug}' does not exist`);
}

/**
 * Applies the git fields of a patch, if it carries any, and the Claude account when the OWNER's
 * PATCH passes one (`claudeAccountSlug`; the self-service door never does) — in one write. Does NOT
 * validate: every caller runs {@link assertGitPatch} (and the owner {@link assertClaudeAccountPatch})
 * first — the owner's PATCH before its first write of anything — and checking again here only read
 * the connection list a second time.
 */
async function applyGitPatch(
  userId: string, body: UserPatchBody, claudeAccountSlug?: string | null,
): Promise<{ touched: boolean; identity: UserGitIdentity | null }> {
  const { githubConnectionId, gitName, gitEmail } = body;
  const gitTouched = githubConnectionId !== undefined || gitName !== undefined || gitEmail !== undefined;
  if (!gitTouched && claudeAccountSlug === undefined) return { touched: false, identity: await getUserGit(userId) };
  const identity = await setUserGit(userId, { githubConnectionId, gitName, gitEmail, claudeAccountSlug });
  // The cards this person is ALREADY working pick the git identity up now, not on their next open.
  // Fire and forget: a wedged runner must not fail the save the screen is waiting on. The Claude
  // account is not re-applied: it is read when a card is CREATED, so the cards this person already
  // has keep the account they were born with.
  if (gitTouched) void reapplyIdentityForUser(userId).catch(() => undefined);
  return { touched: true, identity };
}

export async function usersRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/users", { preHandler: requireOwner }, async (_req, reply) => {
    // The identity rides WITH the user: the screen that edits it IS the user list, and a second
    // round-trip per row would be the same data arriving later.
    const users = await listUsers();
    const git = await Promise.all(users.map((u) => getUserGit(u.id)));
    return await reply.send({ users: users.map((u, i) => (git[i] ? { ...u, git: publicGit(git[i]!) } : u)) });
  });

  app.post<{ Body: { username?: string; password?: string; role?: string } }>(
    "/api/users", { preHandler: requireOwner },
    async (req, reply) => {
      const { username = "", password = "", role = "member" } = req.body ?? {};
      try {
        const user = await createUser(username, password, assertRole(role));
        logger.info({ audit: true, action: "user.create", user: user.username, role: user.role }, "user created");
        return await reply.send({ user: publicUser(user) });
      } catch (err) {
        return await reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  /**
   * Reset a password, change a role, edit the git identity — any subset. ALL OR NOTHING: every field
   * is validated before the first write, so a bad e-mail cannot answer 400 over a role that was
   * already promoted. The one refusal that depends on state — the last-owner guard — belongs to
   * `setRole`, which is therefore the FIRST write: when it refuses, nothing has been stored yet.
   */
  app.patch<{ Params: { id: string }; Body: UserPatchBody }>(
    "/api/users/:id", { preHandler: requireOwner },
    async (req, reply) => {
      const body = req.body ?? {};
      const { password, role } = body;
      const me = await sessionUserId(req);
      try {
        if (!(await findUser(req.params.id))) return await reply.code(404).send({ error: "user not found" });
        const nextRole = role !== undefined ? assertRole(role) : undefined;
        if (password !== undefined) assertPassword(password);
        await assertGitPatch(body);
        await assertClaudeAccountPatch(body.claudeAccountSlug);

        if (nextRole !== undefined) await setRole(req.params.id, nextRole);
        if (password !== undefined) {
          await changePassword(req.params.id, password);
          // The reset revoked that person's open sessions. When the owner reset their OWN password
          // through this screen, the session that did it is one of them: hand it a fresh cookie.
          if (me === req.params.id) await setSessionCookie(reply, req.params.id);
          // ...and what the revoked sessions already have open (terminals, tunnels) ends now too.
          await endRevokedSessionSockets(req.params.id);
        }
        const git = await applyGitPatch(req.params.id, body, body.claudeAccountSlug);
        const user = await findUser(req.params.id);
        if (!user) return await reply.code(404).send({ error: "user not found" });
        const purgedCentrals = nextRole === "member"
          ? await centralService.purgeCentralsOutOfReach(await cardRegistry.listCentralsOf(user.id), isCentralOutOfReach, me ?? undefined)
          : [];
        logger.info(
          {
            audit: true, action: "user.update", user: user.username, role: user.role,
            password: password !== undefined, git: git.touched, claudeAccount: body.claudeAccountSlug,
          },
          "user updated",
        );
        return await reply.send({
          user, git: git.identity ? publicGit(git.identity) : undefined, ...centralService.purgedCentralsField(purgedCentrals),
        });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  /**
   * MY OWN git identity — the second door into the same record. A PAT expires, and if only the owner
   * could store it, every rotation would be the owner's task, whose workaround is handing them the
   * token. Role and password are NOT here: those stay the owner's.
   */
  app.get("/api/me/git", { preHandler: requireSession }, async (req, reply) => {
    const me = (await sessionUserId(req))!;
    const git = await getUserGit(me);
    return await reply.send({ git: git ? publicGit(git) : undefined });
  });

  app.patch<{ Body: UserPatchBody }>("/api/me/git", { preHandler: requireSession }, async (req, reply) => {
    const me = (await sessionUserId(req))!;
    const wantedConnectionId = req.body?.githubConnectionId;
    const picksConnection = wantedConnectionId !== undefined && wantedConnectionId !== null;
    if (picksConnection && (await requestUser(req))?.role !== "owner" && wantedConnectionId !== (await getUserGit(me))?.githubConnectionId) {
      return await reply.code(403).send({ error: "only the owner can change which GitHub connection you use" });
    }
    try {
      await assertGitPatch(req.body ?? {});
      const git = await applyGitPatch(me, req.body ?? {});
      logger.info({ audit: true, action: "user.git.self", user: me, git: git.touched }, "own git identity updated");
      return await reply.send({ git: git.identity ? publicGit(git.identity) : undefined });
    } catch (err) {
      return await reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/users/:id", { preHandler: requireOwner }, async (req, reply) => {
    // Removing YOURSELF is not a mistake worth blocking (a second owner may be taking over), but it
    // does end the session that just did it — otherwise the browser keeps a cookie signed for an
    // account that no longer exists and every request 401s from somewhere unhelpful.
    const me = await sessionUserId(req);
    try {
      const removed = await removeUser(req.params.id);
      // Their shares go with them: a share pointing at a user that no longer exists is access
      // nobody can see and nobody can revoke, and a recycled id would inherit it.
      await removeSharesForUser(removed.id);
      // And their git identity: a record keyed by an id nobody holds is dead weight, and a recycled
      // id would inherit somebody else's GitHub connection.
      await removeUserGit(removed.id);
      if (me === removed.id) clearSessionCookie(reply);
      // A removed account's sockets outlive the cookie check they passed at the handshake: end them.
      await endRevokedSessionSockets(removed.id);
      const purgedCentrals = await centralService.purgeCentralsOutOfReach(
        await cardRegistry.listCentralsOf(removed.id), isCentralOutOfReach, me ?? undefined,
      );
      logger.info({ audit: true, action: "user.remove", user: removed.username }, "user removed");
      return await reply.send({ ok: true, user: removed, ...centralService.purgedCentralsField(purgedCentrals) });
    } catch (err) {
      return await sendError(reply, err);
    }
  });
}
