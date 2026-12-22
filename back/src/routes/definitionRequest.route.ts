import type { FastifyInstance } from "fastify";
import { requestCardLevel, requireCardAccess, requireCardWork, requireProjectAccess } from "../auth/access.js";
import { requestUser, requireOwner, requireSession } from "../auth/session.js";
import type { PublicUser } from "../auth/users.js";
import { getCard, type Card } from "../services/board/registry.js";
import { ONLY_DECIDER_ANSWERS, awaitingAnswerService } from "../services/central/awaitingAnswer.service.js";
import type { PendencyReplyInput } from "../services/central/centralPanel.types.js";
import { definitionRequestService } from "../services/central/definitionRequest.service.js";
import { NOT_FOUND, sendError, type ErrorStatusRule } from "./httpError.js";

const REQUEST_CLOSED: ErrorStatusRule = [/^this definition request is no longer /, 409];
const NO_DECIDER: ErrorStatusRule = [/^(nobody decides in this project|you are who decides in this project)/, 409];
const NOT_THE_DECIDER: ErrorStatusRule = [/^only who decides in this project answers /, 403];
const ANSWER_NOT_DELIVERED_STATUS = 502;
const REQUEST_RULES = [NOT_FOUND, REQUEST_CLOSED, NO_DECIDER] as const;

async function readCardOfRoute(cardId: string): Promise<Card> {
  const card = await getCard(cardId);
  if (!card) throw new Error("card not found");
  return card;
}

async function decidesInProject(person: PublicUser, projectId: string): Promise<boolean> {
  const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(projectId));
  return decider?.id === person.id;
}

export async function definitionRequestRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/me/awaiting-answers", { preHandler: requireSession }, async (req, reply) => {
    const person = (await requestUser(req))!;
    return await reply.send({ projects: await awaitingAnswerService.listAwaitingAnswerOf(person) });
  });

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

  app.get<{ Params: { id: string } }>("/api/cards/:id/definition-requests", { preHandler: requireCardAccess }, async (req, reply) => {
    if (requestCardLevel(req) !== "work") return await reply.send({ canAnswer: false, requests: [] });
    try {
      const person = (await requestUser(req))!;
      const card = await readCardOfRoute(req.params.id);
      return await reply.send({
        canAnswer: await decidesInProject(person, card.projectId),
        requests: await definitionRequestService.listRequestsOfCard(card.id),
      });
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string; requestId: string }; Body: PendencyReplyInput }>(
    "/api/cards/:id/definition-requests/:requestId/answer",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const card = await readCardOfRoute(req.params.id);
        if (!(await decidesInProject(person, card.projectId))) return await reply.code(403).send({ error: ONLY_DECIDER_ANSWERS });
        const request = await definitionRequestService.answerRequest(
          { card }, req.params.requestId, { answer: req.body?.answer, instruction: req.body?.instruction }, person,
          awaitingAnswerService.deliverRequestAnswerAs(person),
        );
        return await reply.send({ request });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );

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
        const delivery = await definitionRequestService.deliverAnswer(
          req.params.id, req.params.requestId, awaitingAnswerService.deliverRequestAnswerAs(person),
        );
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
      return await reply.send({ canAnswer, requests: await awaitingAnswerService.hideUnreachableCards(person, requests) });
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/definition-requests/sent", { preHandler: requireProjectAccess }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const requests = await definitionRequestService.listRequestsSentBy(req.params.id, person.id);
    return await reply.send({ requests: await awaitingAnswerService.hideUnreachableCards(person, requests) });
  });

  app.post<{ Params: { id: string; requestId: string }; Body: PendencyReplyInput }>(
    "/api/projects/:id/definition-requests/:requestId/answer",
    { preHandler: requireProjectAccess },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const request = await awaitingAnswerService.answerRequestOfProjectAs(
          person, req.params.id, req.params.requestId, { answer: req.body?.answer, instruction: req.body?.instruction },
        );
        return await reply.send({ request });
      } catch (error) {
        return await sendError(reply, error, { rules: [...REQUEST_RULES, NOT_THE_DECIDER] });
      }
    },
  );
}
