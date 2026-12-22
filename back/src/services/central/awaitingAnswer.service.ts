import { cardLevel, isCentralOutOfReach } from "../../auth/access.js";
import type { PublicUser } from "../../auth/users.js";
import { cardRegistry, listProjects, type Card } from "../board/registry.js";
import { sendToCardAs } from "../maestro/asUser.js";
import { SEND_READY_WAIT_MS, sendToTerminal } from "../maestro/maestro.js";
import { centralPanelService } from "./centralPanel.service.js";
import type { CentralPendency, PendencyReplyInput } from "./centralPanel.types.js";
import { definitionRequestService, type AnswerDelivery } from "./definitionRequest.service.js";
import type { DeciderRequestView, DefinitionRequest, DefinitionRequestView } from "./definitionRequest.types.js";

export const ONLY_DECIDER_ANSWERS = "only who decides in this project answers its definition requests";

export interface ProjectAwaitingAnswer {
  projectId: string;
  projectName: string;
  centralId?: string;
  pendencies: CentralPendency[];
  requests: DeciderRequestView[];
}

export const awaitingAnswerService = {
  async hideUnreachableCards(person: PublicUser, requests: readonly DefinitionRequestView[]): Promise<DeciderRequestView[]> {
    const levels = await Promise.all(requests.map((request) => cardLevel(person, request.cardId)));
    return requests.map((request, position) =>
      definitionRequestService.toDeciderView(request, request.cardTitle !== undefined && levels[position] !== null),
    );
  },

  async listAwaitingAnswerOf(person: PublicUser): Promise<ProjectAwaitingAnswer[]> {
    const projects = await listProjects();
    const deciders = await Promise.all(projects.map((project) => definitionRequestService.readDecider(project)));
    const decidedProjectIds = projects.filter((_project, position) => deciders[position]?.id === person.id).map((project) => project.id);
    const ownCentrals = await cardRegistry.listCentralsOf(person.id);
    const centralsOutOfReach = await Promise.all(ownCentrals.map((central) => isCentralOutOfReach(central)));
    const reachableCentrals = ownCentrals.filter((_central, position) => !centralsOutOfReach[position]);
    const pendencies = await centralPanelService.listOpenPendenciesOfCentrals(reachableCentrals.map((central) => central.id));
    const requests = await definitionRequestService.listAwaitingAnswerOfProjects(decidedProjectIds);
    const requestsSeenByDecider = await awaitingAnswerService.hideUnreachableCards(person, requests);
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
    return awaitingByProject
      .filter((project) => project.pendencies.length + project.requests.length > 0)
      .sort((first, second) => first.projectName.localeCompare(second.projectName));
  },

  deliverRequestAnswerAs(person: PublicUser): AnswerDelivery {
    return (cardId, message, origin) => sendToTerminal(cardId, message, {
      by: person.id, guardInteractiveMenu: true, requireAgent: true, readyWaitMs: SEND_READY_WAIT_MS, wake: true, viaNativeChat: true, origin,
    });
  },

  async answerRequestOfProjectAs(person: PublicUser, projectId: string, requestId: string, reply: PendencyReplyInput): Promise<DefinitionRequest> {
    const decider = await definitionRequestService.readDecider(await definitionRequestService.requireProject(projectId));
    if (decider?.id !== person.id) throw new Error(person.role === "owner" ? ONLY_DECIDER_ANSWERS : "definition request not found");
    return await definitionRequestService.answerRequest({ projectId }, requestId, reply, person, awaitingAnswerService.deliverRequestAnswerAs(person));
  },

  async answerPendencyAs(person: PublicUser, central: Card, pendencyId: string, reply: PendencyReplyInput): Promise<CentralPendency> {
    return await centralPanelService.answerPendency(central, pendencyId, reply, (message) => sendToCardAs(person, { cardId: central.id, text: message }));
  },
};
