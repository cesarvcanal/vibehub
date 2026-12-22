import { expect, vi } from "vitest";
import { createCentralWorld,type CentralWorld } from "./centralWorld.fixture.js";
import { fakeDriverChild, type FakeDriverChild } from "./fakeDriverChild.js";

export const DEFINITION_QUESTION = "Should the report round totals up or down?";
export const DEFINITION_OPTIONS = ["Round down", "Round up"];
export const DEFINITION_BLOCKS = "The totals of the monthly report";

export interface StoredRequest {
  id: string;
  cardId: string;
  state: string;
  kind: string;
  question: string;
  options?: string[];
  blocks: string;
  blocksWorkNow: boolean;
  answer?: string;
  answeredAt?: number;
  deliveredAt?: number;
  cardGoneAt?: number;
  deliveryError?: string;
  deliveryFailed?: true;
  requestedBy?: { id: string; username: string };
  answeredBy?: { id: string; username: string };
  cardTitle?: string;
  cardReachable?: boolean;
}

export interface DefinitionWorld extends CentralWorld {
  ownerId: string;
  casey: { id: string; cookie: string };
  drew: { id: string; cookie: string };
  setDecider(userId: string | null): Promise<void>;
  startWorkChat(cardId?: string): Promise<FakeDriverChild>;
  pauseWorkCard(): Promise<void>;
  draftRequest(fields?: Record<string, unknown>): Promise<StoredRequest>;
  sendRequest(fields?: Record<string, unknown>): Promise<StoredRequest>;
  requestsOfCard(cookie: string, cardId?: string): Promise<StoredRequest[]>;
  requestsOfProject(cookie: string): Promise<{ canAnswer: boolean; requests: StoredRequest[] }>;
  postAnswer(cookie: string | undefined, requestId: string, answer: unknown): ReturnType<CentralWorld["app"]["inject"]>;
  answerRequest(cookie: string | undefined, requestId: string, answer: unknown): ReturnType<CentralWorld["app"]["inject"]>;
}

export async function createDefinitionWorld(): Promise<DefinitionWorld> {
  const world = await createCentralWorld();
  const registry = await import("../services/board/registry.js");
  const sdkManager = await import("../services/sdk/manager.js");
  const casey = await world.addMember("casey");
  const drew = await world.addMember("drew");
  await world.app.inject({
    method: "POST", url: `/api/cards/${world.workCardId}/shares`, headers: { cookie: world.ownerCookie }, payload: { userId: casey.id, level: "view" },
  });
  const setDecider = async (userId: string | null): Promise<void> => {
    await world.app.inject({
      method: "PUT", url: `/api/projects/${world.projectId}/decider`, headers: { cookie: world.ownerCookie }, payload: { userId },
    });
  };
  await setDecider(world.blake.id);
  const ownerSession = await world.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: world.ownerCookie } });
  const draftRequest = async (fields: Record<string, unknown> = {}): Promise<StoredRequest> => {
    const drafted = await world.callTool("vibehub_definition_request_create", {
      card: world.workCardId, kind: "definition", question: DEFINITION_QUESTION, options: DEFINITION_OPTIONS,
      blocks: DEFINITION_BLOCKS, blocksWorkNow: false, ...fields,
    });
    if (drafted.error) throw new Error(String(drafted.error));
    return drafted.request as StoredRequest;
  };
  const requestsOfProject = async (cookie: string): Promise<{ canAnswer: boolean; requests: StoredRequest[] }> => {
    const listed = await world.app.inject({ method: "GET", url: `/api/projects/${world.projectId}/definition-requests`, headers: { cookie } });
    return listed.json() as { canAnswer: boolean; requests: StoredRequest[] };
  };
  const postAnswer: DefinitionWorld["postAnswer"] = (cookie, requestId, answer) =>
    world.app.inject({
      method: "POST", url: `/api/projects/${world.projectId}/definition-requests/${requestId}/answer`,
      headers: cookie ? { cookie } : {}, payload: typeof answer === "object" && answer !== null ? answer : { answer },
    });
  return {
    ...world,
    ownerId: ownerSession.json().user.id as string,
    casey,
    drew,
    setDecider,
    draftRequest,
    async startWorkChat(cardId = world.workCardId) {
      const driver = fakeDriverChild();
      await registry.applyOpenTerminal(cardId);
      sdkManager.setDriverSpawnerForTesting(() => driver as never);
      sdkManager.ensureDriverSession({ cardId, label: "work", command: { file: "driver", args: [] } });
      return driver;
    },
    async pauseWorkCard() {
      await registry.applyOpenTerminal(world.workCardId);
      await registry.pauseCard(world.workCardId, { effective: true });
    },
    async sendRequest(fields = {}) {
      const draft = await draftRequest(fields);
      const sent = await world.app.inject({
        method: "POST", url: `/api/cards/${draft.cardId}/definition-requests/${draft.id}/send`, headers: { cookie: world.alex.cookie },
      });
      return sent.json().request as StoredRequest;
    },
    async requestsOfCard(cookie, cardId = world.workCardId) {
      const listed = await world.app.inject({ method: "GET", url: `/api/cards/${cardId}/definition-requests`, headers: { cookie } });
      return listed.json().requests as StoredRequest[];
    },
    postAnswer,
    requestsOfProject,
    async answerRequest(cookie, requestId, answer) {
      const answered = await postAnswer(cookie, requestId, answer);
      if (answered.statusCode !== 200) return answered;
      await vi.waitFor(async () => {
        const recorded = (await requestsOfProject(world.ownerCookie)).requests.find((request) => request.id === requestId);
        expect(recorded?.deliveredAt ?? recorded?.cardGoneAt ?? recorded?.deliveryFailed).toBeDefined();
      }, { timeout: 10_000 });
      return answered;
    },
  };
}
