import type { FastifyInstance } from "fastify";
import { requireCardAccess } from "../auth/access.js";
import { branchPrService } from "../services/github/branchPr.service.js";
import { sendError } from "./httpError.js";

export async function branchPrRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/cards/:id/branch-pr", { preHandler: requireCardAccess }, async (req, reply) => {
    try {
      return await reply.send(await branchPrService.readCardBranchPr(req.params.id));
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });
}
