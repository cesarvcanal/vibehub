import type { FastifyInstance } from "fastify";
import { cardLevel, isCentralOutOfReach, requestCardLevel, requireCardAccess, requireCardWork, requireProjectAccess } from "../auth/access.js";
import { requestUser, requireOwner, requireSession } from "../auth/session.js";
import type { PublicUser } from "../auth/users.js";
import { cardRegistry, getCard, listProjects, type Card } from "../services/board/registry.js";
import { centralPanelService } from "../services/central/centralPanel.service.js";
import type { PendencyReplyInput } from "../services/central/centralPanel.types.js";
import { definitionRequestService, type AnswerDelivery } from "../services/central/definitionRequest.service.js";
import type { DeciderRequestView, DefinitionRequestView } from "../services/central/definitionRequest.types.js";
import { SEND_READY_WAIT_MS, sendToTerminal } from "../services/maestro/maestro.js";
import { NOT_FOUND, sendError, type ErrorStatusRule } from "./httpError.js";

const REQUEST_CLOSED: ErrorStatusRule = [/^this definition request is no longer /, 409];
const NO_DECIDER: ErrorStatusRule = [/^(nobody decides in this project|you are who decides in this project)/, 409];
const ANSWER_NOT_DELIVERED_STATUS = 502;
const REQUEST_RULES = [NOT_FOUND, REQUEST_CLOSED, NO_DECIDER] as const;
const ONLY_DECIDER_ANSWERS = "only who decides in this project answers its definition requests";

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

async function decidesInProject(person: PublicUser, projectId: string): Promise<boolean> {
  const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(projectId));
  return decider?.id === person.id;
}

async function hideUnreachableCards(person: PublicUser, requests: readonly DefinitionRequestView[]): Promise<DeciderRequestView[]> {
  const levels = await Promise.all(requests.map((request) => cardLevel(person, request.cardId)));
  return requests.map((request, position) =>
    definitionRequestService.toDeciderView(request, request.cardTitle !== undefined && levels[position] !== null),
  );
}

export async function definitionRequestRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/me/awaiting-answers", { preHandler: requireSession }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const projects = await listProjects();
    const deciders = await Promise.all(projects.map((project) => definitionRequestService.readDecider(project)));
    const decidedProjectIds = projects.filter((_project, position) => deciders[position]?.id === person.id).map((project) => project.id);
    const ownCentrals = await cardRegistry.listCentralsOf(person.id);
    const centralsOutOfReach = await Promise.all(ownCentrals.map((central) => isCentralOutOfReach(central)));
    const reachableCentrals = ownCentrals.filter((_central, position) => !centralsOutOfReach[position]);
    const pendencies = await centralPanelService.listOpenPendenciesOfCentrals(reachableCentrals.map((central) => central.id));
    const requests = await definitionRequestService.listAwaitingAnswerOfProjects(decidedProjectIds);
    const requestsSeenByDecider = await hideUnreachableCards(person, requests);
    const awaitingByProject = projects.map((project) => {
      const central = reachableCentrals.find((candidate) => candidate.projectId === project.id);
      return {
        projectId: project.id,
        projectName: project.name,
        ...(central ? { centralId: central.id } : {}),
        pendencies: central ? pendencies.filter((pendency) => pendency.centralId === central.id) : [],
        requests: requestsSeenByDecider.filter((request) => request.projectId === project.id),
      };
    });
    const projectsAwaitingAnswer = awaitingByProject
      .filter((project) => project.pendencies.length + project.requests.length > 0)
      .sort((first, second) => first.projectName.localeCompare(second.projectName));
    return await reply.send({ projects: projectsAwaitingAnswer });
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
          { card }, req.params.requestId, { answer: req.body?.answer, instruction: req.body?.instruction }, person, deliverAnswerAs(person),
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
      return await reply.send({ canAnswer, requests: await hideUnreachableCards(person, requests) });
    } catch (error) {
      return await sendError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/definition-requests/sent", { preHandler: requireProjectAccess }, async (req, reply) => {
    const person = (await requestUser(req))!;
    const requests = await definitionRequestService.listRequestsSentBy(req.params.id, person.id);
    return await reply.send({ requests: await hideUnreachableCards(person, requests) });
  });

  app.post<{ Params: { id: string; requestId: string }; Body: PendencyReplyInput }>(
    "/api/projects/:id/definition-requests/:requestId/answer",
    { preHandler: requireProjectAccess },
    async (req, reply) => {
      const person = (await requestUser(req))!;
      try {
        const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(req.params.id));
        if (decider?.id !== person.id) {
          if (person.role !== "owner") return await reply.code(404).send({ error: "definition request not found" });
          return await reply.code(403).send({ error: ONLY_DECIDER_ANSWERS });
        }
        const request = await definitionRequestService.answerRequest(
          { projectId: req.params.id }, req.params.requestId, { answer: req.body?.answer, instruction: req.body?.instruction }, person, deliverAnswerAs(person),
        );
        return await reply.send({ request });
      } catch (error) {
        return await sendError(reply, error, { rules: REQUEST_RULES });
      }
    },
  );
}
