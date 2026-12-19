import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { mockHostExecutor } from "../testkit/fakeHost.js";
import { sessionCookie } from "../testkit/sessionCookie.js";
import { buildReview } from "../testkit/review.fixture.js";
import type { WorkStep } from "../services/review/workStep.types.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const HELPER_AGENT_ID = "helper-abc123";
const TRANSCRIPT_DIR = "/root/.claude/projects/p";
const probeAnswer = { answer: async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: "", stderr: "" }) };
const runScript = vi.fn(async (script: string) => (script.includes(HELPER_AGENT_ID) ? await probeAnswer.answer() : { stdout: "", stderr: "" }));

async function bootServer(dataDir: string): Promise<FastifyInstance> {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "";
  env.config.sessionSecret = "";
  env.config.insecureCookies = true;
  vi.doMock("../runtime/runner.js", () => ({
    provisionRunner: vi.fn(async () => undefined),
    startRunner: vi.fn(async () => undefined),
    runnerToken: vi.fn(async () => "runner-token"),
    runnerStatus: vi.fn(async () => ({
      running: true, exists: true, claudeInstalled: true, dockerReachable: true, container: "vibehub-runner", host: "this machine",
    })),
  }));
  vi.doMock("../services/board/workspace.js", async () => ({
    ...(await vi.importActual<typeof import("../services/board/workspace.js")>("../services/board/workspace.js")),
    prepareCard: vi.fn(async () => undefined),
    openCard: vi.fn(async () => undefined),
  }));
  mockHostExecutor(runScript);
  const { buildServer } = await import("../server.js");
  const server = await buildServer();
  await server.ready();
  return server;
}

const state = { dir: "", app: undefined as unknown as FastifyInstance };

async function createWorld() {
  const { app } = state;
  const owner = sessionCookie(await app.inject({
    method: "POST", url: "/api/setup/owner", payload: { username: "owner", password: "supersecret" },
  }));
  const memberId = (await app.inject({
    method: "POST", url: "/api/users", headers: { cookie: owner },
    payload: { username: "mussa", password: "supersecret", role: "member" },
  })).json().user.id as string;
  const member = sessionCookie(await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "mussa", password: "supersecret" },
  }));
  const projectId = (await app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: owner }, payload: { name: "widgets" },
  })).json().project.id as string;
  const createCard = async (title: string) => (await app.inject({
    method: "POST", url: "/api/cards", headers: { cookie: owner }, payload: { projectId, title },
  })).json().card.id as string;
  const authorCardId = await createCard("Login");
  const reviewerCardId = await createCard("Revisão: Login");
  const hubCardId = await createCard("Acompanha PRs");
  const analysisCardId = await createCard("Análise: PR 7");
  const shareCard = async (cardId: string, level: "work" | "view") => {
    const shared = await app.inject({
      method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie: owner }, payload: { userId: memberId, level },
    });
    expect(shared.statusCode).toBe(200);
  };
  const { insertReview } = await import("../services/review/store.js");
  const review = buildReview({ id: "rev-steps", cardId: authorCardId, reviewerCardId, hubCardId, projectId });
  await insertReview(review);
  const { workStepStore } = await import("../services/review/workStep.store.js");
  const saveStep = async (step: Partial<WorkStep> & Pick<WorkStep, "cardId" | "kind" | "startedAt" | "flow">) => {
    const started = await workStepStore.startStep({ round: 1, ...step, endedAt: undefined, outcome: undefined });
    if (step.endedAt !== undefined) await workStepStore.endStep(started.id, { outcome: step.outcome ?? "done", endedAt: step.endedAt, ...(step.actions !== undefined ? { actions: step.actions } : {}) });
    return started;
  };
  const reviewerFlow = { kind: "review" as const, reviewId: review.id, side: "reviewer" as const };
  const authorFlow = { kind: "review" as const, reviewId: review.id, side: "author" as const };
  return { owner, member, authorCardId, reviewerCardId, hubCardId, analysisCardId, shareCard, saveStep, reviewerFlow, authorFlow };
}

type World = Awaited<ReturnType<typeof createWorld>>;

async function openDriverSession(cardId: string) {
  const manager = await import("../services/sdk/manager.js");
  const driver = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, kill: () => undefined,
    stdin: Object.assign(new EventEmitter(), { writable: true, write: () => true, end: () => undefined }),
  });
  manager.setDriverSpawnerForTesting(() => driver as never);
  onTestFinished(() => {
    manager.resetSdkSessionsForTesting();
    manager.setDriverSpawnerForTesting(null);
  });
  manager.ensureDriverSession({ cardId, label: "card", command: { file: "docker", args: ["exec"] }, transcriptDir: TRANSCRIPT_DIR });
  const emit = (event: object) => driver.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  emit({ type: "session", sessionId: "11111111-2222-4333-8444-555555555555" });
  return { emit };
}

const readAs = (cookie: string, url: string) => state.app.inject({ method: "GET", url, headers: { cookie } });

beforeEach(async () => {
  state.dir = await mkdtemp(join(tmpdir(), "vibehub-work-steps-"));
  runScript.mockClear();
  probeAnswer.answer = async () => ({ stdout: "", stderr: "" });
  state.app = await bootServer(state.dir);
});
afterEach(async () => {
  await state.app.close();
  for (const mod of ["../runtime/runner.js", "../services/board/workspace.js", "../runtime/host.js"]) vi.doUnmock(mod);
  await rm(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

const ACCESS_CASES = [
  { who: "dono", level: "owner", status: 200 },
  { who: "quem tem work", level: "work", status: 200 },
  { who: "quem só vê", level: "view", status: 200 },
  { who: "quem não alcança o card", level: "none", status: 404 },
] as const;

async function cookieFor(world: World, cardId: string, level: (typeof ACCESS_CASES)[number]["level"]): Promise<string> {
  if (level === "owner") return world.owner;
  if (level !== "none") await world.shareCard(cardId, level);
  return world.member;
}

describe("GET /api/cards/:id/review leva as etapas", () => {
  it.each(ACCESS_CASES)("$who recebe $status", async ({ level, status }) => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, actions: 4 });
    const response = await readAs(await cookieFor(world, world.authorCardId, level), `/api/cards/${world.authorCardId}/review`);
    expect(response.statusCode).toBe(status);
    if (status === 200) expect(response.json().steps).toEqual([expect.objectContaining({ kind: "codeReview", status: "done", actions: 4 })]);
  });

  it("revisão sem etapas devolve a lista vazia", async () => {
    const world = await createWorld();
    expect((await readAs(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps).toEqual([]);
  });

  it("etapa aberta de card sem sessão volta interrompida", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10 });
    const [step] = (await readAs(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
    expect(step).toMatchObject({ kind: "codeReview", status: "interrupted" });
  });

  it("etapa fechada pela seguinte, sem resultado, volta interrompida e a falha fica falha", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, outcome: "failed" });
    await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "fixes", startedAt: 30 });
    await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "simplify", startedAt: 40, endedAt: 50 });
    const steps = (await readAs(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps as Array<{ kind: string; status: string }>;
    expect(steps.map(({ kind, status }) => [kind, status])).toEqual([["codeReview", "failed"], ["fixes", "interrupted"], ["simplify", "done"]]);
  });

  it("etapa codeReview em andamento leva as ações e a ação atual do ajudante vivo", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, timelineId: HELPER_AGENT_ID });
    const session = await openDriverSession(world.reviewerCardId);
    const currentTool = { name: "Read", input: { file_path: "src/auth.ts" } };
    session.emit({ type: "command_agent", agentId: HELPER_AGENT_ID, status: "running", description: "/code-review", toolCount: 7, currentTool });
    await vi.waitFor(async () => {
      const [step] = (await readAs(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
      expect(step).toMatchObject({ kind: "codeReview", status: "running", actions: 7, currentTool });
    });
  });

  it("correções em andamento no fio principal levam as ações e a ação atual contadas ao vivo", async () => {
    const world = await createWorld();
    await (await import("../services/review/store.js")).mutateReview("rev-steps", (stored) => {
      stored.phase = "fixing";
    });
    const session = await openDriverSession(world.authorCardId);
    session.emit({ type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: "src/auth.ts" } });
    await vi.waitFor(async () => {
      const [step] = (await readAs(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
      expect(step).toMatchObject({ kind: "fixes", status: "running", actions: 1, currentTool: { name: "Edit", input: { file_path: "src/auth.ts" } } });
    });
  });

  it("a leitura do painel marca os cards da revisão como vistos", async () => {
    const world = await createWorld();
    await readAs(world.owner, `/api/cards/${world.authorCardId}/review`);
    const { workStepTracker } = await import("../services/review/workStepTracker.service.js");
    expect(workStepTracker.lastViewedAt(world.authorCardId)).toEqual(expect.any(Number));
    expect(workStepTracker.lastViewedAt(world.reviewerCardId)).toEqual(expect.any(Number));
  });
});

describe("GET /api/cards/:id/analysis leva as etapas", () => {
  it.each(ACCESS_CASES)("$who recebe $status", async ({ level, status }) => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.analysisCardId, flow: { kind: "analysis" }, kind: "codeReview", startedAt: 10, endedAt: 20 });
    const response = await readAs(await cookieFor(world, world.analysisCardId, level), `/api/cards/${world.analysisCardId}/analysis`);
    expect(response.statusCode).toBe(status);
    if (status === 200) expect(response.json().steps).toEqual([expect.objectContaining({ kind: "codeReview", status: "done" })]);
  });

  it("a leitura do painel marca o card da análise como visto", async () => {
    const world = await createWorld();
    await readAs(world.owner, `/api/cards/${world.analysisCardId}/analysis`);
    const { workStepTracker } = await import("../services/review/workStepTracker.service.js");
    expect(workStepTracker.lastViewedAt(world.analysisCardId)).toEqual(expect.any(Number));
  });
});

describe("GET /api/cards/:id/work-steps/:stepId/timeline", () => {
  const timelineUrl = (cardId: string, stepId: string) => `/api/cards/${cardId}/work-steps/${stepId}/timeline`;
  const probeTimeline = { found: true, agentId: HELPER_AGENT_ID, items: [{ kind: "text", at: 15, text: "Achei o vazamento." }] };

  async function codeReviewWithLiveHelper(world: World) {
    const step = await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, timelineId: HELPER_AGENT_ID });
    await openDriverSession(world.reviewerCardId);
    probeAnswer.answer = async () => ({ stdout: `${JSON.stringify(probeTimeline)}\n`, stderr: "" });
    return step;
  }

  it.each(ACCESS_CASES)("$who recebe $status", async ({ level, status }) => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const response = await readAs(await cookieFor(world, world.authorCardId, level), timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(status);
  });

  it("linha do tempo do code review lê o transcript do ajudante pelo agentId", async () => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const response = await readAs(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timeline: { found: true, agentId: HELPER_AGENT_ID, items: [{ kind: "text", at: 15, text: "Achei o vazamento." }] } });
    const probes = runScript.mock.calls.map(([script]) => script).filter((script) => script.includes(HELPER_AGENT_ID));
    expect(probes).toEqual([expect.stringContaining(`'${TRANSCRIPT_DIR}' '${HELPER_AGENT_ID}'`)]);
  });

  it.each(["revisor", "hub"] as const)("o card %s da revisão também abre a linha do tempo", async (side) => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const panelCardId = side === "revisor" ? world.reviewerCardId : world.hubCardId;
    expect((await readAs(world.owner, timelineUrl(panelCardId, step.id))).statusCode).toBe(200);
  });

  it("etapa de outra revisão ou da análise de outro card responde 404", async () => {
    const world = await createWorld();
    const reviewStep = await codeReviewWithLiveHelper(world);
    const analysisStep = await world.saveStep({ cardId: world.analysisCardId, flow: { kind: "analysis" }, kind: "simplify", startedAt: 10, endedAt: 20 });
    const strayReview = await readAs(world.owner, timelineUrl(world.analysisCardId, reviewStep.id));
    const strayAnalysis = await readAs(world.owner, timelineUrl(world.authorCardId, analysisStep.id));
    const unknown = await readAs(world.owner, timelineUrl(world.authorCardId, "etapa-que-nao-existe"));
    for (const response of [strayReview, strayAnalysis, unknown]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: expect.any(String) });
    }
  });

  it("etapa do fio principal devolve as ações do histórico dentro da janela dela", async () => {
    const world = await createWorld();
    const { appendHistory, historySettled } = await import("../services/sdk/history.js");
    const events = [
      { type: "user", text: "corrija", at: 5 },
      { type: "tool_use", id: "t-before", name: "Read", input: {}, at: 8 },
      { type: "tool_use", id: "t-skill", name: "Skill", input: { skill: "simplify" }, at: 10 },
      { type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: "a.ts" }, at: 12 },
      { type: "tool_use", id: "t-sub", name: "Read", input: {}, at: 13, parentToolUseId: "agent-1" },
      { type: "tool_use", id: "t-after", name: "Bash", input: {}, at: 30 },
    ] as const;
    for (const event of events) void appendHistory(world.authorCardId, event);
    await historySettled(world.authorCardId);
    const step = await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "simplify", startedAt: 10, endedAt: 20 });
    const response = await readAs(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { kind: "tool", at: 10, id: "t-skill", name: "Skill", input: { skill: "simplify" } },
        { kind: "tool", at: 12, id: "t-edit", name: "Edit", input: { file_path: "a.ts" } },
      ],
    });
  });

  it("janela já compactada volta 409 timeline_unavailable", async () => {
    const world = await createWorld();
    const { appendHistory, historySettled } = await import("../services/sdk/history.js");
    void appendHistory(world.authorCardId, { type: "tool_use", id: "t-late", name: "Edit", input: {}, at: 15 });
    await historySettled(world.authorCardId);
    const step = await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "fixes", startedAt: 10, endedAt: 20 });
    const response = await readAs(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "timeline_unavailable" });
  });

  it("etapa com transcript próprio em card sem sessão volta 409 timeline_unavailable", async () => {
    const world = await createWorld();
    const step = await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, timelineId: HELPER_AGENT_ID });
    const response = await readAs(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "timeline_unavailable" });
    expect(runScript.mock.calls.filter(([script]) => script.includes(HELPER_AGENT_ID))).toEqual([]);
  });

  it("sondagem que falha no runner responde 502", async () => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    probeAnswer.answer = async () => { throw new Error("container parado"); };
    const response = await readAs(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: expect.any(String) });
  });
});
