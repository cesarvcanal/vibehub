import type { FastifyInstance } from "fastify";
import { requireCardOwner } from "../auth/access.js";
import { guestLinkService } from "../auth/guestLink.service.js";
import { GUEST_COOKIE, requestUser } from "../auth/session.js";
import { endCardSockets } from "../auth/sessionSockets.js";
import * as registry from "../services/board/registry.js";
import { restartOrMarkPending } from "../services/board/workspace.js";
import { logger } from "../utils/logger.js";
import { sendError } from "./httpError.js";

interface CreateGuestLinkBody { withOwnerMcps?: unknown; duration?: unknown; label?: unknown }

const LINK_UNAVAILABLE = "this link expired or was revoked";

export async function guestLinkRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/cards/:id/guest-links", { preHandler: requireCardOwner }, async (req, reply) => {
    return await reply.send({ links: await guestLinkService.listActiveLinks(req.params.id) });
  });

  app.post<{ Params: { id: string }; Body: CreateGuestLinkBody }>(
    "/api/cards/:id/guest-links", { preHandler: requireCardOwner },
    async (req, reply) => {
      try {
        const withOwnerMcps = req.body?.withOwnerMcps;
        if (typeof withOwnerMcps !== "boolean") throw new Error("withOwnerMcps must be true or false");
        const duration = guestLinkService.assertDuration(req.body?.duration);
        const label = guestLinkService.readLabel(req.body?.label);
        const owner = (await requestUser(req))!;
        const created = await guestLinkService.createLink({ cardId: req.params.id, withOwnerMcps, duration, label, createdBy: owner.id });
        const session = withOwnerMcps ? "none" : await restartOrMarkPending(req.params.id, owner.username);
        logger.info(
          { audit: true, action: "guest_link.create", card: req.params.id, link: created.link.id, withOwnerMcps, duration, by: owner.username },
          "guest link created",
        );
        return await reply.send({ ...created, session });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string; linkId: string } }>(
    "/api/cards/:id/guest-links/:linkId", { preHandler: requireCardOwner },
    async (req, reply) => {
      const removed = await guestLinkService.revokeLink(req.params.id, req.params.linkId);
      endCardSockets(guestLinkService.guestUserId(req.params.linkId), req.params.id);
      if (removed) {
        logger.info(
          { audit: true, action: "guest_link.revoke", card: req.params.id, link: req.params.linkId, by: (await requestUser(req))!.username },
          "guest link revoked",
        );
      }
      return await reply.send({ ok: true, removed });
    },
  );

  app.post<{ Body: { token?: unknown } }>("/api/guest/session", async (req, reply) => {
    const link = await guestLinkService.findLinkByToken(req.body?.token);
    if (!link || !(await registry.getCard(link.cardId))) {
      reply.clearCookie(GUEST_COOKIE, { path: "/" });
      return await reply.code(401).send({ error: LINK_UNAVAILABLE });
    }
    await guestLinkService.setGuestCookie(reply, link);
    logger.info({ audit: true, action: "guest_link.use", card: link.cardId, link: link.id, ip: req.ip }, "guest link opened");
    return await reply.send({ cardId: link.cardId });
  });

  app.get("/api/guest/me", async (req, reply) => {
    const guest = await guestLinkService.guestFromRequest(req);
    const card = guest ? await registry.getCard(guest.guestLink.cardId) : undefined;
    const project = card ? await registry.getProject(card.projectId) : undefined;
    if (!guest || !card || !project) return await reply.code(401).send({ error: LINK_UNAVAILABLE });
    return await reply.send({
      guest: {
        cardId: card.id,
        project: { id: project.id, name: project.name, repoFullName: project.repoFullName, baseBranch: project.baseBranch, position: project.position, createdAt: project.createdAt },
        label: guest.guestLink.label ?? null,
        expiresAt: guest.guestLink.expiresAt,
        withOwnerMcps: guest.guestLink.withOwnerMcps,
      },
    });
  });
}
