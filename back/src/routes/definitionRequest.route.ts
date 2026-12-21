import type { FastifyInstance } from "fastify";
import { cardLevel, requestCardLevel, requireCardAccess, requireCardWork, requireProjectAccess } from "../auth/access.js";
import { requestUser, requireOwner, requireSession } from "../auth/session.js";
import type { PublicUser } from "../auth/users.js";
import { getCard, type Card } from "../services/board/registry.js";
import { definitionRequestService, type AnswerDelivery } from "../services/central/definitionRequest.service.js";
import { SEND_READY_WAIT_MS, sendToTerminal } from "../services/maestro/maestro.js";
import { NOT_FOUND, sendError, type ErrorStatusRule } from "./httpError.js";

const REQUEST_CLOSED: ErrorStatusRule = [/^this definition request is no longer /, 409];
const NO_DECIDER: ErrorStatusRule = [/^(nobody decides in this project|you are who decides in this project)/, 409];
const ANSWER_NOT_DELIVERED_STATUS = 502;
const REQUEST_RULES = [NOT_FOUND, REQUEST_CLOSED, NO_DECIDER] as const;

function deliverAnswerAs(person: PublicUser): AnswerDelivery {
  return (cardId, message, origin) => sendToTerminal(cardId, message, {
    by: person.id, guardInteractiveMenu: true, requireAgent: true, readyWaitMs: SEND_READY_WAIT_MS, wake: true, viaNativeChat: true, origin,
  });
}

async function readCardOfRoute(cardId: string): Promise<Card> {
  const card = await getCard(cardId);
  if (!card) throw new Error("card not found");
  return card;
}

export async function definitionRequestRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/projects/:id/decider", { preHandler: requireOwner }, async (req, reply) => {
    try {
      return await reply.send(await definitionRequestService.readProjectDecider(req.params.id));
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.put<{ Params: { id: string }; Body: { userId?: unknown } }>("/api/projects/:id/decider", { preHandler: requireOwner }, async (req, reply) => {
    try {
      return await reply.send(await definitionRequestService.setProjectDecider(req.params.id, req.body?.userId));
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.get("/api/me/definition-requests/drafts", { preHandler: requireSession }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const cardIdsWithDraft = await definitionRequestService.listCardIdsWithDraft();
    const levels = await Promise.all(cardIdsWithDraft.map((cardId) => cardLevel(person, cardId)));
    return await reply.send({ cardIds: cardIdsWithDraft.filter((_cardId, position) => levels[position] === "work") });
  });

  app.get<{ Params: { id: string } }>("/api/cards/:id/definition-requests", { preHandler: requireCardAccess }, async (req, reply) => {
    if (requestCardLevel(req) !== "work") return await reply.send({ requests: [] });
    return await reply.send({ requests: await definitionRequestService.listRequestsOfCard(req.params.id) });
  });

  app.post<{ Params: { id: string; requestId: string } }>(
    "/api/cards/:id/definition-requests/:requestId/send",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const card = await readCardOfRoute(req.params.id);
        return await reply.send({ request: await definitionRequestService.sendDraft(card, req.params.requestId, person) });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );

  app.delete<{ Params: { id: string; requestId: string } }>(
    "/api/cards/:id/definition-requests/:requestId",
    { preHandler: requireCardWork },
    async (req, reply) => {
      try {
        await definitionRequestService.discardDraft(await readCardOfRoute(req.params.id), req.params.requestId);
        return await reply.send({ ok: true });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );

  app.post<{ Params: { id: string; requestId: string } }>(
    "/api/cards/:id/definition-requests/:requestId/deliver",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const delivery = await definitionRequestService.deliverAnswer(req.params.id, req.params.requestId, deliverAnswerAs(person));
        if (delivery.failure !== undefined) return await reply.code(ANSWER_NOT_DELIVERED_STATUS).send({ error: delivery.failure });
        return await reply.send({ request: delivery.request });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );

  app.get<{ Params: { id: string } }>("/api/projects/:id/definition-requests", { preHandler: requireProjectAccess }, async (req, reply) => {
    const person = (await requestUser(req))!;
    try {
      const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(req.params.id));
      const canAnswer = decider?.id === person.id;
      if (!canAnswer && person.role !== "owner") return await reply.send({ canAnswer, requests: [] });
      const requests = await definitionRequestService.listRequestsOfProject(req.params.id);
      const levels = await Promise.all(requests.map((request) => cardLevel(person, request.cardId)));
      return await reply.send({
        canAnswer,
        requests: requests.map((request, position) => ({ ...request, cardReachable: request.cardTitle !== undefined && levels[position] !== null })),
      });
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string; requestId: string }; Body: { answer?: unknown } }>(
    "/api/projects/:id/definition-requests/:requestId/answer",
    { preHandler: requireProjectAccess },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(req.params.id));
        if (decider?.id !== person.id) {
          if (person.role !== "owner") return await reply.code(404).send({ error: "definition request not found" });
          return await reply.code(403).send({ error: "only who decides in this project answers its definition requests" });
        }
        const request = await definitionRequestService.answerRequest(
          req.params.id, req.params.requestId, req.body?.answer, person, deliverAnswerAs(person),
        );
        return await reply.send({ request });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );
}
