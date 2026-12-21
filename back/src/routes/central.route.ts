import type { FastifyInstance } from "fastify";
import { canWorkOnProject, requireCardAccess, requireCardWork, requireProjectAccess } from "../auth/access.js";
import { requestUser } from "../auth/session.js";
import { creatorAccountSlug } from "../auth/userGit.js";
import { cardRegistry, getCard, type Card } from "../services/board/registry.js";
import { centralService } from "../services/central/central.service.js";
import { centralPanelService } from "../services/central/centralPanel.service.js";
import type { PendencyReplyInput } from "../services/central/centralPanel.types.js";
import { definitionRequestService } from "../services/central/definitionRequest.service.js";
import { sendToCardAs } from "../services/maestro/asUser.js";
import { NOT_FOUND, sendError, type ErrorStatusRule } from "./httpError.js";

const PENDENCY_CLOSED: ErrorStatusRule = [/^this pendency is (no longer open|being answered)/, 409];
const ANSWER_INVALID: ErrorStatusRule = [/^answer is /, 400];
const ANSWER_NOT_DELIVERED_STATUS = 502;

async function readCentralOfRoute(cardId: string): Promise<Card> {
  const card = await getCard(cardId);
  if (!card || !cardRegistry.isCentralCard(card)) throw new Error("project central not found");
  return card;
}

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

  app.get<{ Params: { id: string } }>("/api/projects/:id/central/summary", { preHandler: requireProjectAccess }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const ownCentral = (await cardRegistry.listCentralsOf(person.id)).find((central) => central.projectId === req.params.id);
    const openPendencies = ownCentral ? await centralPanelService.countOpenPendencies(ownCentral.id) : 0;
    const definitionRequests = await definitionRequestService.countAwaitingAnswerOf(req.params.id, person.id);
    return await reply.send({ openPendencies: openPendencies + definitionRequests });
  });

  app.get<{ Params: { id: string } }>("/api/cards/:id/central/panel", { preHandler: requireCardAccess }, async (req, reply) => {
    try {
      const central = await readCentralOfRoute(req.params.id);
      return await reply.send(await centralPanelService.readOpenPanel(central.id));
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string; pendencyId: string }; Body: PendencyReplyInput }>(
    "/api/cards/:id/central/pendencies/:pendencyId/answer",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const central = await readCentralOfRoute(req.params.id);
        const pendency = await centralPanelService.answerPendency(
          central, req.params.pendencyId, { answer: req.body?.answer, instruction: req.body?.instruction }, (message) => sendToCardAs(person, { cardId: central.id, text: message }),
        );
        return await reply.send({ pendency });
      } catch (error) {
        return await sendError(reply, error, { rules: [NOT_FOUND, PENDENCY_CLOSED, ANSWER_INVALID], fallback: ANSWER_NOT_DELIVERED_STATUS });
      }
    },
  );
}
