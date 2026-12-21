import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import { canWorkOnProject } from "../../auth/access.js";
import { findUser, listUsers, type PublicUser } from "../../auth/users.js";
import { cardRegistry, getCard, getProject, type Card, type Project } from "../board/registry.js";
import { purgeMarkService } from "../board/purgeMark.service.js";
import { originOfUser, type MessageOrigin } from "../chat/provenance.js";
import { sdkManager } from "../sdk/manager.js";
import { PANEL_CHANGED_FRAME, centralPanelService } from "./centralPanel.service.js";
import { PENDENCY_ANSWER_MAX } from "./centralPanel.types.js";
import {
  ANSWER_DELIVERY_CLAIM_TTL_MS, DEFINITION_REQUESTS_CHANGED_FRAME, MAX_ANSWERED_DEFINITION_REQUESTS_PER_PROJECT,
  MAX_OPEN_DEFINITION_REQUESTS_PER_CARD,
  type DefinitionRequest, type DefinitionRequestInput, type DefinitionRequestView, type PersonName, type ProjectDecider,
} from "./definitionRequest.types.js";

interface StoredDefinitionRequest extends DefinitionRequest {
  delivering?: { claim: string; at: number };
}

interface DefinitionRequestDoc {
  requests: StoredDefinitionRequest[];
}

export type AnswerDelivery = (cardId: string, message: string, origin: MessageOrigin) => Promise<unknown>;

const UNSAFE_ANSWER_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
const NOBODY_DECIDES = "nobody decides in this project yet: the installation owner chooses who does in the project menu (\"Who decides\")";

const store = new JsonStore<DefinitionRequestDoc>(
  dataPath("definition-requests.json"),
  () => ({ requests: [] }),
  (raw) => {
    const doc = (raw ?? {}) as Partial<DefinitionRequestDoc>;
    return { requests: Array.isArray(doc.requests) ? doc.requests : [] };
  },
);

export const definitionRequestService = {
  toRequest({ delivering: _delivering, ...request }: StoredDefinitionRequest): DefinitionRequest {
    return request;
  },

  toPersonName(person: PublicUser): PersonName {
    return { id: person.id, username: person.username };
  },

  isOpen(request: Pick<DefinitionRequest, "state">): boolean {
    return request.state === "draft" || request.state === "sent";
  },

  isAwaitingDelivery(request: DefinitionRequest): boolean {
    return request.state === "answered" && request.deliveredAt === undefined && request.cardGoneAt === undefined;
  },

  findRequest(doc: DefinitionRequestDoc, scope: { cardId: string } | { projectId: string }, requestId: string): StoredDefinitionRequest {
    const request = doc.requests.find(
      (candidate) =>
        candidate.id === requestId &&
        ("cardId" in scope ? candidate.cardId === scope.cardId : candidate.projectId === scope.projectId),
    );
    if (!request) throw new Error("definition request not found");
    return request;
  },

  async readDecider(project: Project): Promise<PublicUser | null> {
    if (project.deciderUserId === undefined) return null;
    const decider = await findUser(project.deciderUserId);
    return decider && (await canWorkOnProject(decider, project.id)) ? decider : null;
  },

  async requireProject(projectId: string): Promise<Project> {
    const project = await getProject(projectId);
    if (!project) throw new Error("project not found");
    return project;
  },

  async requireDecider(projectId: string): Promise<PublicUser> {
    const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(projectId));
    if (!decider) throw new Error(NOBODY_DECIDES);
    return decider;
  },

  async listDeciderCandidates(projectId: string): Promise<PublicUser[]> {
    const people = await listUsers();
    const worksOnProject = await Promise.all(people.map((person) => canWorkOnProject(person, projectId)));
    return people.filter((_person, position) => worksOnProject[position]);
  },

  async readProjectDecider(projectId: string): Promise<ProjectDecider> {
    const project = await definitionRequestService.requireProject(projectId);
    const decider = await definitionRequestService.readDecider(project);
    const candidates = await definitionRequestService.listDeciderCandidates(projectId);
    return {
      decider: decider ? definitionRequestService.toPersonName(decider) : null,
      candidates: candidates.map(definitionRequestService.toPersonName),
    };
  },

  async setProjectDecider(projectId: string, deciderUserId: unknown): Promise<ProjectDecider> {
    await definitionRequestService.requireProject(projectId);
    if (deciderUserId !== null) {
      if (typeof deciderUserId !== "string") throw new Error("userId is required: the id of who decides, or null for nobody");
      const candidates = await definitionRequestService.listDeciderCandidates(projectId);
      if (!candidates.some((candidate) => candidate.id === deciderUserId)) {
        throw new Error("this person does not work on this project: share the project with them to work on first");
      }
    }
    await cardRegistry.setProjectDecider(projectId, deciderUserId);
    await definitionRequestService.notifyDeciderPanel(projectId);
    return await definitionRequestService.readProjectDecider(projectId);
  },

  async notifyDeciderPanel(projectId: string): Promise<void> {
    const project = await getProject(projectId);
    if (project?.deciderUserId === undefined) return;
    const centralsOfDecider = await cardRegistry.listCentralsOf(project.deciderUserId);
    const centralOfProject = centralsOfDecider.find((central) => central.projectId === projectId);
    if (centralOfProject) sdkManager.notifyCardSockets(centralOfProject.id, PANEL_CHANGED_FRAME);
  },

  async notifyRequestChanged(request: Pick<DefinitionRequest, "cardId" | "projectId" | "state">): Promise<void> {
    sdkManager.notifyCardSockets(request.cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
    if (request.state !== "draft") await definitionRequestService.notifyDeciderPanel(request.projectId);
  },

  async describeRequests(requests: readonly DefinitionRequest[]): Promise<DefinitionRequestView[]> {
    const peopleById = new Map((await listUsers()).map((person) => [person.id, definitionRequestService.toPersonName(person)]));
    const requestingCardIds = [...new Set(requests.map((request) => request.cardId))];
    const requestingCards = await Promise.all(requestingCardIds.map((cardId) => getCard(cardId)));
    const cardTitleById = new Map(requestingCards.flatMap((card) => (card ? [[card.id, card.title] as const] : [])));
    return requests.map((request) => {
      const requestedBy = request.sentByUserId === undefined ? undefined : peopleById.get(request.sentByUserId);
      const answeredBy = request.answeredByUserId === undefined ? undefined : peopleById.get(request.answeredByUserId);
      const cardTitle = cardTitleById.get(request.cardId);
      return {
        ...request,
        ...(requestedBy ? { requestedBy } : {}),
        ...(answeredBy ? { answeredBy } : {}),
        ...(cardTitle === undefined ? {} : { cardTitle }),
      };
    });
  },

  async createDraft(card: Card, input: DefinitionRequestInput): Promise<DefinitionRequest> {
    if (cardRegistry.isCentralCard(card)) {
      throw new Error("the project central asks its own person through vibehub_central_pendency_create, not through a definition request");
    }
    if (input.kind === "validation" && input.options === undefined) {
      throw new Error("a validation needs options: the decision reached first, the alternative after it");
    }
    if (input.recommendFirstOption && input.options === undefined) {
      throw new Error("recommendFirstOption needs options: an open question has nothing to recommend");
    }
    const recommendedOption = input.kind === "validation" || input.recommendFirstOption ? input.options?.[0] : undefined;
    const decider = await definitionRequestService.requireDecider(card.projectId);
    if (decider.id === card.ownerUserId) {
      throw new Error("the person of this card is who decides in this project: ask them in this conversation instead");
    }
    const drafted = await store.mutate((doc) => {
      const openOfCard = doc.requests.filter((request) => request.cardId === card.id && definitionRequestService.isOpen(request));
      const sameQuestion = openOfCard.find((request) => request.question === input.question);
      if (sameQuestion) return { request: definitionRequestService.toRequest(sameQuestion), created: false };
      if (openOfCard.length >= MAX_OPEN_DEFINITION_REQUESTS_PER_CARD) {
        throw new Error(
          `this card already has ${MAX_OPEN_DEFINITION_REQUESTS_PER_CARD} definition requests open: ` +
          "wait for an answer, or ask the person to discard a draft in this conversation",
        );
      }
      const request: StoredDefinitionRequest = {
        id: randomUUID(), projectId: card.projectId, cardId: card.id, kind: input.kind, question: input.question,
        ...(input.options ? { options: input.options } : {}),
        ...(recommendedOption === undefined ? {} : { recommendedOption }),
        blocks: input.blocks, blocksWorkNow: input.blocksWorkNow, state: "draft", createdAt: Date.now(),
      };
      doc.requests.push(request);
      return { request: definitionRequestService.toRequest(request), created: true };
    });
    if (drafted.created) await definitionRequestService.notifyRequestChanged(drafted.request);
    return drafted.request;
  },

  async listRequestsOfCard(cardId: string): Promise<DefinitionRequestView[]> {
    const doc = await store.load();
    const shownOnCard = doc.requests.filter(
      (request) => request.cardId === cardId && (definitionRequestService.isOpen(request) || definitionRequestService.isAwaitingDelivery(request)),
    );
    return await definitionRequestService.describeRequests(shownOnCard.map(definitionRequestService.toRequest));
  },

  async listCardIdsWithDraft(): Promise<string[]> {
    const doc = await store.load();
    return [...new Set(doc.requests.filter((request) => request.state === "draft").map((request) => request.cardId))];
  },

  async sendDraft(card: Card, requestId: string, sender: PublicUser): Promise<DefinitionRequest> {
    const decider = await definitionRequestService.requireDecider(card.projectId);
    if (decider.id === sender.id) {
      throw new Error("you are who decides in this project: answer in this conversation and discard the draft");
    }
    const sent = await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, { cardId: card.id }, requestId);
      if (request.state === "sent" && request.sentByUserId === sender.id) return { request: definitionRequestService.toRequest(request), changed: false };
      if (request.state !== "draft") throw new Error(`this definition request is no longer a draft (${request.state})`);
      request.state = "sent";
      request.sentByUserId = sender.id;
      request.sentAt = Date.now();
      return { request: definitionRequestService.toRequest(request), changed: true };
    });
    if (sent.changed) await definitionRequestService.notifyRequestChanged(sent.request);
    return sent.request;
  },

  async discardDraft(card: Card, requestId: string): Promise<void> {
    await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, { cardId: card.id }, requestId);
      if (request.state !== "draft") throw new Error(`this definition request is no longer a draft (${request.state})`);
      doc.requests = doc.requests.filter((candidate) => candidate.id !== requestId);
    });
    sdkManager.notifyCardSockets(card.id, DEFINITION_REQUESTS_CHANGED_FRAME);
  },

  async listRequestsOfProject(projectId: string): Promise<DefinitionRequestView[]> {
    const doc = await store.load();
    const seenByDecider = doc.requests.filter((request) => request.projectId === projectId && request.state !== "draft");
    return await definitionRequestService.describeRequests(seenByDecider.map(definitionRequestService.toRequest));
  },

  async countAwaitingAnswerOf(projectId: string, personId: string): Promise<number> {
    const project = await getProject(projectId);
    if (project?.deciderUserId !== personId) return 0;
    const doc = await store.load();
    return doc.requests.filter((request) => request.projectId === projectId && request.state === "sent").length;
  },

  normalizeAnswer(request: Pick<DefinitionRequest, "options">, answer: unknown): string {
    const text = typeof answer === "string" ? answer.trim() : "";
    if (!text) throw new Error("answer is required: one of the options, or the text of an open question");
    if (text.length > PENDENCY_ANSWER_MAX) throw new Error(`answer is too long (at most ${PENDENCY_ANSWER_MAX} characters)`);
    if (UNSAFE_ANSWER_CHARACTER.test(text)) throw new Error("answer is not plain text: remove the control characters");
    if (request.options && !request.options.includes(text)) {
      throw new Error(`answer is not one of the options (${request.options.join(", ")})`);
    }
    return text;
  },

  keepNewestAnswered(requests: StoredDefinitionRequest[], projectId: string): StoredDefinitionRequest[] {
    const closedOfProject = requests.filter(
      (request) => request.projectId === projectId && request.state === "answered" && !definitionRequestService.isAwaitingDelivery(request),
    );
    const excess = closedOfProject.length - MAX_ANSWERED_DEFINITION_REQUESTS_PER_PROJECT;
    if (excess <= 0) return requests;
    const oldestFirst = [...closedOfProject].sort((left, right) => left.answeredAt! - right.answeredAt!);
    const droppedIds = new Set(oldestFirst.slice(0, excess).map((request) => request.id));
    return requests.filter((request) => !droppedIds.has(request.id));
  },

  async answerRequest(projectId: string, requestId: string, answer: unknown, answerer: PublicUser, deliver: AnswerDelivery): Promise<DefinitionRequest> {
    const answered = await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, { projectId }, requestId);
      if (request.state === "draft") throw new Error("definition request not found");
      const text = definitionRequestService.normalizeAnswer(request, answer);
      if (request.state === "answered" && request.answer === text) return { request: definitionRequestService.toRequest(request), changed: false };
      if (request.state !== "sent") throw new Error(`this definition request is no longer open (${request.state})`);
      request.state = "answered";
      request.answer = text;
      request.answeredByUserId = answerer.id;
      request.answeredAt = Date.now();
      return { request: definitionRequestService.toRequest(request), changed: true };
    });
    if (!answered.changed) return answered.request;
    await definitionRequestService.notifyDeciderPanel(projectId);
    return (await definitionRequestService.deliverAnswer(answered.request.cardId, requestId, deliver)).request;
  },

  composeAnswerMessage(request: DefinitionRequest, answerer: PublicUser | null): string {
    const quotedQuestion = centralPanelService.toQuotedLine(request.question);
    return answerer ? `${quotedQuestion}\n${answerer.username}: ${request.answer}` : `${quotedQuestion}\n${request.answer}`;
  },

  async deliverAnswer(cardId: string, requestId: string, deliver: AnswerDelivery): Promise<{ request: DefinitionRequest; failure?: string }> {
    const claim = randomUUID();
    const claimed = await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, { cardId }, requestId);
      const now = Date.now();
      const beingDelivered = request.delivering !== undefined && now - request.delivering.at < ANSWER_DELIVERY_CLAIM_TTL_MS;
      if (!definitionRequestService.isAwaitingDelivery(request) || beingDelivered) return { request: definitionRequestService.toRequest(request), mine: false };
      request.delivering = { claim, at: now };
      return { request: definitionRequestService.toRequest(request), mine: true };
    });
    if (!claimed.mine) return { request: claimed.request };
    const settleClaim = (outcome: { deliveredAt: number } | { cardGoneAt: number } | { deliveryError: string }): Promise<DefinitionRequest> =>
      store.mutate((doc) => {
        const request = definitionRequestService.findRequest(doc, { cardId }, requestId);
        if (request.delivering?.claim !== claim) return definitionRequestService.toRequest(request);
        delete request.delivering;
        delete request.deliveryError;
        Object.assign(request, outcome);
        doc.requests = definitionRequestService.keepNewestAnswered(doc.requests, request.projectId);
        return definitionRequestService.toRequest(request);
      });
    if (!purgeMarkService.isLiveCard(await getCard(cardId))) return { request: await settleClaim({ cardGoneAt: Date.now() }) };
    const answerer = claimed.request.answeredByUserId === undefined ? null : await findUser(claimed.request.answeredByUserId);
    const origin: MessageOrigin = answerer ? originOfUser(answerer) : { kind: "system", name: "" };
    try {
      await deliver(cardId, definitionRequestService.composeAnswerMessage(claimed.request, answerer), origin);
    } catch (error) {
      const failure = (error as Error).message;
      const undelivered = await settleClaim({ deliveryError: failure });
      sdkManager.notifyCardSockets(cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
      return { request: undelivered, failure };
    }
    const delivered = await settleClaim({ deliveredAt: Date.now() });
    sdkManager.notifyCardSockets(cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
    return { request: delivered };
  },

  async deleteRequestsOfPurgedCard(card: Pick<Card, "id" | "projectId">): Promise<number> {
    const projectRemoved = (await getProject(card.projectId)) === undefined;
    return await store.mutate((doc) => {
      const requestsBefore = doc.requests.length;
      doc.requests = doc.requests.filter(
        (request) => !(projectRemoved ? request.projectId === card.projectId : request.cardId === card.id && request.state === "draft"),
      );
      return requestsBefore - doc.requests.length;
    });
  },
};
