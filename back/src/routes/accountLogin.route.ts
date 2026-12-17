import type { FastifyInstance } from "fastify";
import { requireOwner } from "../auth/session.js";
import { hostExecutor, shQuote } from "../runtime/host.js";
import { config } from "../config/env.js";
import { accountRegistry, assertAccountSlug } from "../services/board/registry.js";
import { LoginCheckUnavailableError, RunnerUnreachableError } from "../services/accounts/usage.js";
import { profileDirFor, DEFAULT_ACCOUNT_SLUG } from "../services/accounts/profiles.js";
import { firstRunSeedCommand } from "../services/accounts/firstRun.js";
import { resolvedClaudeCommand } from "../services/accounts/claudeCli.js";
import { bridgePty, spawnTerminalPty } from "./session.js";
import { logger } from "../utils/logger.js";
import { accountLoginService } from "../services/accounts/accountLogin.service.js";
import { sendError } from "./httpError.js";

/**
 * INTERACTIVE ACCOUNT LOGIN, from the screen.
 *
 * `claude /login` is a TUI: it prints an authorization URL and asks for the pasted code back. That
 * cannot be a form — but it CAN be a terminal we open for the person, already in the right profile,
 * so "log this account in" is a button instead of a shell incantation. The login writes the
 * refreshable credentials into the profile's `.credentials.json`, which is also what the usage
 * meter reads — so this one flow both keeps the account signed in and lights its usage bars up.
 *
 * The command is fixed and built from validated parts: the container from config, the profile dir
 * derived from a validated slug ("default" = the built-in profile), everything shell-quoted.
 */
/**
 * Deadlines for what the login panel leaves running INSIDE the runner. Closing the panel kills only
 * the local `docker exec -it` client — the `claude /login` it started went on, one per panel ever
 * opened (seven of them, 25-28h old, on 2026-10-20). `--foreground` keeps the TUI on the tty (a
 * background group would be stopped on its first read); the command is the direct child, so it is
 * the one killed. A login is minutes of work: half an hour is plenty.
 */
export const LOGIN_DEADLINE = "timeout --foreground -s KILL 1800";
/** The shell left behind to read the closing message, bounded the same way. */
export const SHELL_AFTER_LOGIN = "timeout --foreground -s KILL 300 bash";

export async function accountLoginRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { slug: string } }>(
    "/api/accounts/:slug/login-terminal",
    { websocket: true, preHandler: requireOwner },
    (socket, req) => {
      const raw = req.params.slug;
      const slug = raw === DEFAULT_ACCOUNT_SLUG ? undefined : assertAccountSlug(raw);
      const profileDir = profileDirFor(slug);
      // The profile of an account that never ran Claude has no `.claude.json`: `claude /login` would
      // open the setup wizard first and the login would be two screens away. Seeded here too.
      // The binary is resolved, not assumed: the global CLI can be missing while every card still
      // runs on the SDK's own copy (see claudeCli.ts).
      const inner =
        `${firstRunSeedCommand(profileDir)}; ` +
        `${resolvedClaudeCommand("/login", undefined, LOGIN_DEADLINE)}; echo; ` +
        `echo '--- login flow ended — you can close this panel ---'; exec ${SHELL_AFTER_LOGIN}`;
      const line =
        `docker exec -it ${shQuote(config.runner.container)} ` +
        `env LANG=C.UTF-8 LC_ALL=C.UTF-8 CLAUDE_CONFIG_DIR=${shQuote(profileDir)} ` +
        `bash -lc ${shQuote(inner)}`;
      const { file, args } = hostExecutor().ptyCommand(line);
      const term = spawnTerminalPty(file, args);
      logger.info({ audit: true, action: "account.login.terminal", account: raw }, "interactive login terminal opened");
      bridgePty(socket, term, `login-${raw}`);
    },
  );

  app.post<{ Params: { slug: string } }>("/api/accounts/:slug/login/confirm", { preHandler: requireOwner }, async (req, reply) => {
    const slug = req.params.slug;
    try {
      await accountRegistry.assertKnownAccount(slug);
    } catch (err) {
      return await sendError(reply, err);
    }
    try {
      return await reply.send(await accountLoginService.confirmLogin(slug));
    } catch (err) {
      if (err instanceof RunnerUnreachableError || err instanceof LoginCheckUnavailableError) {
        logger.warn({ action: "account.login.confirm", account: slug }, err.message);
        return await reply.code(err instanceof RunnerUnreachableError ? 502 : 503).send({ error: err.message });
      }
      logger.error({ action: "account.login.confirm", account: slug, err }, "login confirm failed");
      return await reply.code(500).send({ error: "could not confirm the account login" });
    }
  });
}
