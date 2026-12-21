import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireOwner, sessionUserId } from "../auth/session.js";
import { isCentralOutOfReach, requireCardOwner } from "../auth/access.js";
import { centralService } from "../services/central/central.service.js";
import type { PurgeReport } from "../services/board/purge.js";
import { endCardSockets } from "../auth/sessionSockets.js";
import { findUser, listUsers } from "../auth/users.js";
import * as registry from "../services/board/registry.js";
import type { ShareKind } from "../services/board/registry.js";
import { logger } from "../utils/logger.js";
import { sendError } from "./httpError.js";

/**
 * SHARING — handing a card (or a whole project) to somebody who is not the owner.
 *
 * A share is `{ kind, targetId, userId, level }` and PUT-like: sharing the same thing with the same
 * person again just sets the level, so the dialog sends what it wants instead of diffing first.
 *
 * The responses carry the username alongside the share — the screen shows people, not ids.
 */

interface ShareBody { userId?: string; level?: string }

async function withUsernames(shares: registry.Share[]): Promise<
  { userId: string; username: string; level: string; kind: ShareKind; targetId: string; createdAt: number }[]
> {
  const users = await listUsers();
  return shares.map((s) => ({
    ...s,
    username: users.find((u) => u.id === s.userId)?.username ?? "(removed)",
  }));
}

async function purgeCentralsOutOfReachOf(userId: string, req: FastifyRequest): Promise<PurgeReport[]> {
  return await centralService.purgeCentralsOutOfReach(
    await registry.cardRegistry.listCentralsOf(userId), isCentralOutOfReach, (await sessionUserId(req)) ?? undefined,
  );
}

export async function sharesRoutes(app: FastifyInstance): Promise<void> {
  for (const [kind, path, requireSharer] of [["card", "cards", requireCardOwner], ["project", "projects", requireOwner]] as const) {
    app.get<{ Params: { id: string } }>(
      `/api/${path}/:id/shares`, { preHandler: requireSharer },
      async (req, reply) => {
        return await reply.send({ shares: await withUsernames(await registry.sharesForTarget(kind, req.params.id)) });
      },
    );

    app.post<{ Params: { id: string }; Body: ShareBody }>(
      `/api/${path}/:id/shares`, { preHandler: requireSharer },
      async (req, reply) => {
        const userId = String(req.body?.userId ?? "");
        try {
          const user = await findUser(userId);
          if (!user) return await reply.code(404).send({ error: "user not found" });
          if (user.role === "owner") {
            return await reply.code(400).send({ error: "an owner already sees everything — nothing to share" });
          }
          if (kind === "card" && (await registry.getCard(req.params.id))?.ownerUserId === user.id) {
            return await reply.code(400).send({ error: "this card already belongs to that person — nothing to share" });
          }
          const previousLevel = (await registry.sharesForTarget(kind, req.params.id)).find((existing) => existing.userId === userId)?.level;
          const share = await registry.shareWith({
            kind, targetId: req.params.id, userId, level: req.body?.level ?? "work",
          });
          const lostWork = previousLevel === "work" && share.level === "view";
          if (kind === "card" && lostWork) endCardSockets(userId, req.params.id);
          const purgedCentrals = kind === "project" ? await purgeCentralsOutOfReachOf(userId, req) : [];
          logger.info(
            { audit: true, action: "share.add", kind, target: req.params.id, user: user.username, level: share.level },
            "shared",
          );
          return await reply.send({ share: (await withUsernames([share]))[0], ...centralService.purgedCentralsField(purgedCentrals) });
        } catch (err) {
          return await sendError(reply, err);
        }
      },
    );

    app.delete<{ Params: { id: string; userId: string } }>(
      `/api/${path}/:id/shares/:userId`, { preHandler: requireSharer },
      async (req, reply) => {
        const removed = await registry.unshare(kind, req.params.id, req.params.userId);
        if (kind === "card" && removed) endCardSockets(req.params.userId, req.params.id);
        const purgedCentrals = kind === "project" ? await purgeCentralsOutOfReachOf(req.params.userId, req) : [];
        if (removed) {
          logger.info({ audit: true, action: "share.remove", kind, target: req.params.id, user: req.params.userId },
            "unshared");
        }
        return await reply.send({ ok: true, removed, ...centralService.purgedCentralsField(purgedCentrals) });
      },
    );
  }
}
