import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { config, dataPath, type AnsweredNoticeConfig } from "../../config/env.js";
import { clipLine } from "../../utils/clipLine.js";
import { logger } from "../../utils/logger.js";
import { canWorkOnProject } from "../../auth/access.js";
import { findUser, listUsers, type PublicUser } from "../../auth/users.js";
import { cardRegistry, getCard, getProject, type Card, type Project } from "../board/registry.js";
import { purgeMarkService } from "../board/purgeMark.service.js";
import { originOfUser, type MessageOrigin } from "../chat/provenance.js";
import { sdkManager } from "../sdk/manager.js";
import { zapiClient } from "../zapi/zapi.client.js";
import { PANEL_CHANGED_FRAME, centralPanelService } from "./centralPanel.service.js";
import type { PendencyReplyInput } from "./centralPanel.types.js";
import {
  ANSWER_DELIVERY_CLAIM_TTL_MS, ANSWERED_NOTICE_QUESTION_MAX, ANSWERED_NOTICE_TIMEOUT_MS, DEFINITION_REQUESTS_CHANGED_FRAME, MAX_ANSWERED_DEFINITION_REQUESTS_PER_PROJECT,
  MAX_OPEN_DEFINITION_REQUESTS_PER_CARD,
  type DeciderRequestView, type DefinitionRequest, type DefinitionRequestInput, type DefinitionRequestView, type PersonName, type ProjectDecider,
} from "./definitionRequest.types.js";

interface StoredDefinitionRequest extends DefinitionRequest {
  delivering?: { claim: string; at: number };
}

interface DefinitionRequestDoc {
  requests: StoredDefinitionRequest[];
}

export type AnswerDelivery = (cardId: string, message: string, origin: MessageOrigin) => Promise<unknown>;

const NOBODY_DECIDES = "nobody decides in this project yet: the installation owner chooses who does in the project menu (\"Who decides\")";

const deliveriesRunningHere = new Set<string>();

const store = new JsonStore<DefinitionRequestDoc>(
  dataPath("definition-requests.json"),
  () => ({ requests: [] }),
  (raw) => {
    const doc = (raw ?? {}) as Partial<DefinitionRequestDoc>;
    return { requests: Array.isArray(doc.requests) ? doc.requests : [] };
  },
);

export const definitionRequestService = {
  isBeingDelivered(request: Pick<StoredDefinitionRequest, "id" | "delivering">, now: number): boolean {
    if (request.delivering === undefined) return false;
    return deliveriesRunningHere.has(request.id) || now - request.delivering.at < ANSWER_DELIVERY_CLAIM_TTL_MS;
  },

  toRequest({ delivering, ...request }: StoredDefinitionRequest): DefinitionRequest {
    const beingDelivered = definitionRequestService.isBeingDelivered({ id: request.id, delivering }, Date.now());
    return beingDelivered ? { ...request, deliveryInProgress: true } : request;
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
    const project = await definitionRequestService.requireProject(projectId);
    if (deciderUserId !== null) {
      if (typeof deciderUserId !== "string") throw new Error("userId is required: the id of who decides, or null for nobody");
      const candidates = await definitionRequestService.listDeciderCandidates(projectId);
      if (!candidates.some((candidate) => candidate.id === deciderUserId)) {
        throw new Error("this person does not work on this project: share the project with them to work on first");
      }
    }
    const previousDeciderId = project.deciderUserId;
    await cardRegistry.setProjectDecider(projectId, deciderUserId);
    if (previousDeciderId !== undefined && previousDeciderId !== deciderUserId) {
      await definitionRequestService.notifyPanelOf(projectId, previousDeciderId);
    }
    await definitionRequestService.notifyDeciderPanel(projectId);
    return await definitionRequestService.readProjectDecider(projectId);
  },

  async notifyPanelOf(projectId: string, personId: string): Promise<void> {
    const centralsOfPerson = await cardRegistry.listCentralsOf(personId);
    const centralOfProject = centralsOfPerson.find((central) => central.projectId === projectId);
    if (centralOfProject) sdkManager.notifyCardSockets(centralOfProject.id, PANEL_CHANGED_FRAME);
  },

  async notifyDeciderPanel(projectId: string): Promise<void> {
    const project = await getProject(projectId);
    if (project?.deciderUserId !== undefined) await definitionRequestService.notifyPanelOf(projectId, project.deciderUserId);
  },

  async notifyRequestChanged(request: Pick<DefinitionRequest, "cardId" | "projectId" | "state" | "sentByUserId">): Promise<void> {
    sdkManager.notifyCardSockets(request.cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
    if (request.state === "draft") return;
    await definitionRequestService.notifyDeciderPanel(request.projectId);
    if (request.sentByUserId !== undefined) await definitionRequestService.notifyPanelOf(request.projectId, request.sentByUserId);
  },

  async describeRequests(requests: readonly DefinitionRequest[]): Promise<DefinitionRequestView[]> {
    const peopleById = new Map((await listUsers()).map((person) => [person.id, definitionRequestService.toPersonName(person)]));
    const requestingCardIds = [...new Set(requests.map((request) => request.cardId))];
    const requestingCards = await Promise.all(requestingCardIds.map((cardId) => getCard(cardId)));
    const liveCards = requestingCards.filter((card) => card !== undefined);
    const cardTitleById = new Map(liveCards.map((card) => [card.id, card.title] as const));
    const centralIds = new Set(liveCards.filter(cardRegistry.isCentralCard).map((card) => card.id));
    return requests.map((request) => {
      const requestedBy = request.sentByUserId === undefined ? undefined : peopleById.get(request.sentByUserId);
      const answeredBy = request.answeredByUserId === undefined ? undefined : peopleById.get(request.answeredByUserId);
      const cardTitle = cardTitleById.get(request.cardId);
      return {
        ...request,
        ...(requestedBy ? { requestedBy } : {}),
        ...(answeredBy ? { answeredBy } : {}),
        ...(cardTitle === undefined ? {} : { cardTitle }),
        ...(centralIds.has(request.cardId) ? { fromCentral: true as const } : {}),
      };
    });
  },

  async createDraft(card: Card, input: DefinitionRequestInput): Promise<DefinitionRequest> {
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
    const requestsOfCard = doc.requests.filter((request) => request.cardId === cardId);
    return await definitionRequestService.describeRequests(requestsOfCard.map(definitionRequestService.toRequest));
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

  async listAwaitingAnswerOfProjects(projectIds: readonly string[]): Promise<DefinitionRequestView[]> {
    const doc = await store.load();
    const awaitingAnswer = doc.requests.filter((request) => request.state === "sent" && projectIds.includes(request.projectId));
    return await definitionRequestService.describeRequests(awaitingAnswer.map(definitionRequestService.toRequest));
  },

  async listRequestsSentBy(projectId: string, senderUserId: string): Promise<DefinitionRequestView[]> {
    const doc = await store.load();
    const sentBySender = doc.requests.filter(
      (request) => request.projectId === projectId && request.state !== "draft" && request.sentByUserId === senderUserId,
    );
    return await definitionRequestService.describeRequests(sentBySender.map(definitionRequestService.toRequest));
  },

  toDeciderView(
    { deliveryError, cardId, cardTitle, sentByUserId, requestedBy, ...request }: DefinitionRequestView, cardReachable: boolean,
  ): DeciderRequestView {
    const deliveryState = deliveryError === undefined ? {} : { deliveryFailed: true as const };
    const requester = { sentByUserId, requestedBy };
    if (request.fromCentral) return { ...request, cardReachable: false, ...requester, ...deliveryState };
    const origin = cardReachable ? { cardId, cardTitle, ...requester } : {};
    return { ...request, cardReachable, ...origin, ...deliveryState };
  },

  async countAwaitingAnswerOf(projectId: string, personId: string): Promise<number> {
    const project = await getProject(projectId);
    const decider = project ? await definitionRequestService.readDecider(project) : null;
    if (decider?.id !== personId) return 0;
    const doc = await store.load();
    return doc.requests.filter((request) => request.projectId === projectId && request.state === "sent").length;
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

  async answerRequest(
    origin: { projectId: string } | { card: Pick<Card, "id" | "ownerUserId"> },
    requestId: string, replyInput: PendencyReplyInput, answerer: PublicUser, deliver: AnswerDelivery,
  ): Promise<DefinitionRequest> {
    const answered = await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, "card" in origin ? { cardId: origin.card.id } : origin, requestId);
      const draftAnsweredOnCard = request.state === "draft" && "card" in origin ? origin.card : null;
      if (request.state === "draft" && !draftAnsweredOnCard) throw new Error("definition request not found");
      const reply = centralPanelService.normalizeReply(request, replyInput);
      if (request.state === "answered" && centralPanelService.isSameReply(request, reply)) {
        return { request: definitionRequestService.toRequest(request), changed: false };
      }
      if (request.state === "answered") throw new Error(`this definition request is no longer open (${request.state})`);
      const now = Date.now();
      if (draftAnsweredOnCard) {
        request.sentAt = now;
        if (typeof draftAnsweredOnCard.ownerUserId === "string") request.sentByUserId = draftAnsweredOnCard.ownerUserId;
      }
      request.state = "answered";
      Object.assign(request, reply);
      request.answeredByUserId = answerer.id;
      request.answeredAt = now;
      return { request: definitionRequestService.toRequest(request), changed: true };
    });
    if (!answered.changed) return answered.request;
    await definitionRequestService.notifyDeciderPanel(answered.request.projectId);
    definitionRequestService.startAnswerDelivery(answered.request.cardId, requestId, deliver);
    if (config.answeredNotice !== null) definitionRequestService.startAnsweredNotice(config.answeredNotice, answered.request, answerer);
    return answered.request;
  },

  composeAnsweredNotice(question: string, deciderName: string, projectName: string): string {
    return `Definição feita por ${deciderName}: "${clipLine(question, ANSWERED_NOTICE_QUESTION_MAX)}" (projeto ${projectName}). Veja no VibeHub.`;
  },

  async sendAnsweredNotice(notice: AnsweredNoticeConfig, request: Pick<DefinitionRequest, "projectId" | "question">, answerer: PublicUser): Promise<void> {
    const project = await definitionRequestService.requireProject(request.projectId);
    await zapiClient.sendText({
      instanceUrl: notice.zapiInstanceUrl, clientToken: notice.zapiClientToken, phone: notice.phone,
      message: definitionRequestService.composeAnsweredNotice(request.question, answerer.username, project.name),
      timeoutMs: ANSWERED_NOTICE_TIMEOUT_MS,
    });
  },

  startAnsweredNotice(notice: AnsweredNoticeConfig, request: Pick<DefinitionRequest, "id" | "projectId" | "question">, answerer: PublicUser): void {
    void definitionRequestService.sendAnsweredNotice(notice, request, answerer).catch((error: unknown) => {
      logger.warn({ definitionRequest: request.id, detail: (error as Error).message }, "answered definition request could not be announced to the notice group");
    });
  },

  startAnswerDelivery(cardId: string, requestId: string, deliver: AnswerDelivery): void {
    void definitionRequestService.deliverAnswer(cardId, requestId, deliver).catch((error: unknown) => {
      logger.error({ card: cardId, definitionRequest: requestId, detail: (error as Error).message }, "definition request answer could not start its delivery");
      sdkManager.notifyCardSockets(cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
    });
  },

  composeAnswerMessage(request: Pick<DefinitionRequest, "question" | "answer" | "instruction">, answerer: PublicUser | null): string {
    const quotedQuestion = centralPanelService.toQuotedLine(request.question);
    const replyLines = [request.answer, request.instruction].flatMap((part) => (part === undefined ? [] : part.split("\n")));
    if (replyLines.length === 0) throw new Error("this definition request has no answer to deliver");
    const speaker = answerer ? [`${answerer.username}:`] : [];
    if (replyLines.length === 1) return [quotedQuestion, [...speaker, replyLines[0]].join(" ")].join("\n");
    return [quotedQuestion, ...speaker, ...replyLines.map((line) => `> ${line}`.trimEnd())].join("\n");
  },

  async deliverAnswer(cardId: string, requestId: string, deliver: AnswerDelivery): Promise<{ request: DefinitionRequest; failure?: string }> {
    if (deliveriesRunningHere.has(requestId)) {
      const doc = await store.load();
      return { request: definitionRequestService.toRequest(definitionRequestService.findRequest(doc, { cardId }, requestId)) };
    }
    deliveriesRunningHere.add(requestId);
    try {
      return await definitionRequestService.deliverClaimedAnswer(cardId, requestId, deliver);
    } finally {
      deliveriesRunningHere.delete(requestId);
    }
  },

  async deliverClaimedAnswer(cardId: string, requestId: string, deliver: AnswerDelivery): Promise<{ request: DefinitionRequest; failure?: string }> {
    const claim = randomUUID();
    const claimed = await store.mutate((doc) => {
      const request = definitionRequestService.findRequest(doc, { cardId }, requestId);
      const now = Date.now();
      const claimedElsewhere = request.delivering !== undefined && now - request.delivering.at < ANSWER_DELIVERY_CLAIM_TTL_MS;
      if (!definitionRequestService.isAwaitingDelivery(request) || claimedElsewhere) return { request: definitionRequestService.toRequest(request), mine: false };
      request.delivering = { claim, at: now };
      return { request: definitionRequestService.toRequest(request), mine: true };
    });
    if (!claimed.mine) return { request: claimed.request };
    sdkManager.notifyCardSockets(cardId, DEFINITION_REQUESTS_CHANGED_FRAME);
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
    if (!purgeMarkService.isLiveCard(await getCard(cardId))) {
      const closed = await settleClaim({ cardGoneAt: Date.now() });
      await definitionRequestService.notifyDeciderPanel(closed.projectId);
      return { request: closed };
    }
    const answerer = claimed.request.answeredByUserId === undefined ? null : await findUser(claimed.request.answeredByUserId);
    const origin: MessageOrigin = answerer ? originOfUser(answerer) : { kind: "system", name: "" };
    try {
      await deliver(cardId, definitionRequestService.composeAnswerMessage(claimed.request, answerer), origin);
    } catch (error) {
      const failure = (error as Error).message;
      const undelivered = await settleClaim({ deliveryError: failure });
      await definitionRequestService.notifyRequestChanged(undelivered);
      return { request: undelivered, failure };
    }
    const delivered = await settleClaim({ deliveredAt: Date.now() });
    await definitionRequestService.notifyRequestChanged(delivered);
    return { request: delivered };
  },

  async deleteRequestsOfPurgedCard(card: Pick<Card, "id" | "projectId">): Promise<number> {
    const projectRemoved = (await getProject(card.projectId)) === undefined;
    const purged = await store.mutate((doc) => {
      const requestsBefore = doc.requests.length;
      doc.requests = doc.requests.filter(
        (request) => !(projectRemoved ? request.projectId === card.projectId : request.cardId === card.id && request.state === "draft"),
      );
      const answersLeftWaiting = doc.requests.filter((request) => request.cardId === card.id && definitionRequestService.isAwaitingDelivery(request));
      const closedAt = Date.now();
      for (const request of answersLeftWaiting) {
        request.cardGoneAt = closedAt;
        delete request.deliveryError;
        delete request.delivering;
      }
      return { deleted: requestsBefore - doc.requests.length, closed: answersLeftWaiting.length };
    });
    if (purged.closed > 0) await definitionRequestService.notifyDeciderPanel(card.projectId);
    return purged.deleted;
  },
};
