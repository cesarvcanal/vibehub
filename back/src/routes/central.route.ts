import type { FastifyInstance } from "fastify";
import { canWorkOnProject, requireProjectAccess } from "../auth/access.js";
import { requestUser } from "../auth/session.js";
import { creatorAccountSlug } from "../auth/userGit.js";
import { centralService } from "../services/central/central.service.js";
import { sendError } from "./httpError.js";

export async function centralRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string } }>("/api/projects/:id/central", { preHandler: requireProjectAccess }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const projectId = req.params.id;
    if (!(await canWorkOnProject(person, projectId))) {
      return await reply.code(403).send({ error: "this project is not shared with you to work on" });
    }
    try {
      const ownAccountSlug = await creatorAccountSlug(person.id);
      const central = await centralService.ensureCentral({ projectId, userId: person.id, accountSlug: ownAccountSlug || undefined });
      return await reply.send({ card: central });
    } catch (error) {
      return await sendError(reply, error);
    }
  });
}
