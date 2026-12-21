import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { installStrictlyIncreasingClock } from "../testkit/clock.fixture.js";
import { fakeDriverChild } from "../testkit/fakeDriverChild.js";
import { mockHostExecutor, type FakeRunScript } from "../testkit/fakeHost.js";
import { sessionCookie } from "../testkit/sessionCookie.js";
import { buildReview } from "../testkit/review.fixture.js";
import type { WorkStep } from "../services/review/workStep.types.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const HELPER_AGENT_ID = "helper-abc123";
const TRANSCRIPT_DIR = "/root/.claude/projects/p";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const MOCKED_MODULES = ["../runtime/runner.js", "../services/board/workspace.js", "../runtime/host.js"];

async function bootServer(dataDir: string, runScript: FakeRunScript): Promise<FastifyInstance> {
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

async function createWorld() {
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-work-steps-"));
  const runScript = vi.fn<FakeRunScript>(async () => ({ stdout: "", stderr: "" }));
  const app = await bootServer(dataDir, runScript);
  onTestFinished(async () => {
    await app.close();
    for (const mod of MOCKED_MODULES) vi.doUnmock(mod);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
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
  const registry = await import("../services/board/registry.js");
  const createCard = async (title: string, server: { reviewOf?: string } = {}) => (await registry.createCard({ projectId, title }, {}, server)).id;
  const authorCardId = await createCard("Login");
  const reviewerCardId = await createCard("Revisão: Login", { reviewOf: authorCardId });
  const hubCardId = await createCard("Acompanha PRs");
  const analysisCardId = await createCard("Análise: PR 7");
  const shareCard = async (cardId: string, level: "work" | "view") => {
    const shared = await app.inject({
      method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie: owner }, payload: { userId: memberId, level },
    });
    expect(shared.statusCode).toBe(200);
  };
  const reviewStore = await import("../services/review/store.js");
  const review = buildReview({ id: "rev-steps", cardId: authorCardId, reviewerCardId, hubCardId, projectId });
  await reviewStore.insertReview(review);
  const { workStepStore } = await import("../services/review/workStep.store.js");
  const saveStep = async (step: Partial<WorkStep> & Pick<WorkStep, "cardId" | "kind" | "startedAt" | "flow">) => {
    const started = await workStepStore.startStep({ round: 1, ...step, endedAt: undefined, outcome: undefined });
    if (step.endedAt !== undefined) await workStepStore.endStep(started.id, { outcome: step.outcome ?? "done", endedAt: step.endedAt, ...(step.actions !== undefined ? { actions: step.actions } : {}) });
    return started;
  };
  const answerProbe = (answer: () => Promise<{ stdout: string; stderr: string }>) => {
    runScript.mockImplementation(async (script) => (script.includes(HELPER_AGENT_ID) ? await answer() : { stdout: "", stderr: "" }));
  };
  const read = (cookie: string, url: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const handFixesToAuthor = async () => {
    const fixing = await reviewStore.mutateReview(review.id, (stored) => {
      stored.phase = "fixing";
    });
    const { workStepTrackerService } = await import("../services/review/workStepTracker.service.js");
    await workStepTrackerService.setAuthorFixingRound(authorCardId, fixing);
  };
  const reviewerFlow = { kind: "review" as const, reviewId: review.id, side: "reviewer" as const };
  const authorFlow = { kind: "review" as const, reviewId: review.id, side: "author" as const };
  const readTranscriptDir = async (cardId: string) => {
    const card = (await registry.getCard(cardId))!;
    const project = (await registry.getProject(card.projectId))!;
    const { transcriptDirFor } = await import("../services/maestro/cardSession.js");
    return transcriptDirFor(project, card, registry.effectiveAccountSlug(card, project));
  };
  return {
    owner, member, authorCardId, readTranscriptDir, reviewerCardId, hubCardId, analysisCardId, runScript,
    shareCard, saveStep, answerProbe, read, handFixesToAuthor, reviewerFlow, authorFlow,
  };
}

type World = Awaited<ReturnType<typeof createWorld>>;

async function openDriverSession(cardId: string) {
  const manager = await import("../services/sdk/manager.js");
  const driver = fakeDriverChild();
  manager.setDriverSpawnerForTesting(() => driver as never);
  onTestFinished(() => {
    manager.resetSdkSessionsForTesting();
    manager.setDriverSpawnerForTesting(null);
  });
  manager.ensureDriverSession({ cardId, label: "card", command: { file: "docker", args: ["exec"] }, transcriptDir: TRANSCRIPT_DIR });
  const emit = (event: object) => driver.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  emit({ type: "session", sessionId: SESSION_ID });
  return { emit };
}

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
    const response = await world.read(await cookieFor(world, world.authorCardId, level), `/api/cards/${world.authorCardId}/review`);
    expect(response.statusCode).toBe(status);
    if (status === 200) expect(response.json().steps).toEqual([expect.objectContaining({ kind: "codeReview", status: "done", actions: 4 })]);
  });

  it("revisão sem etapas devolve a lista vazia", async () => {
    const world = await createWorld();
    expect((await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps).toEqual([]);
  });

  it("etapa aberta de card sem sessão volta interrompida", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10 });
    const [step] = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
    expect(step).toMatchObject({ kind: "codeReview", status: "interrupted" });
  });

  it("etapa aberta que o acompanhamento ao vivo perdeu (deploy) volta interrompida mesmo com sessão viva", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, timelineId: HELPER_AGENT_ID });
    await openDriverSession(world.reviewerCardId);
    const [step] = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
    expect(step).toMatchObject({ kind: "codeReview", status: "interrupted" });
  });

  it("etapa fechada pela seguinte, sem resultado, volta interrompida e a falha fica falha", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, outcome: "failed" });
    await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "fixes", startedAt: 30 });
    await world.saveStep({ cardId: world.authorCardId, flow: world.authorFlow, kind: "simplify", startedAt: 40, endedAt: 50 });
    const steps = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps as Array<{ kind: string; status: string }>;
    expect(steps.map(({ kind, status }) => [kind, status])).toEqual([["codeReview", "failed"], ["fixes", "interrupted"], ["simplify", "done"]]);
  });

  it("etapa codeReview em andamento leva as ações e a ação atual do ajudante vivo", async () => {
    const world = await createWorld();
    const session = await openDriverSession(world.reviewerCardId);
    const currentTool = { name: "Read", input: { file_path: "src/auth.ts" } };
    session.emit({ type: "command_agent", agentId: HELPER_AGENT_ID, status: "running", description: "/code-review", toolCount: 7, currentTool });
    await vi.waitFor(async () => {
      const [step] = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
      expect(step).toMatchObject({ kind: "codeReview", status: "running", actions: 7, currentTool });
    });
  });

  it("correções em andamento no fio principal levam as ações e a ação atual contadas ao vivo", async () => {
    const world = await createWorld();
    await world.handFixesToAuthor();
    const session = await openDriverSession(world.authorCardId);
    session.emit({ type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: "src/auth.ts" } });
    await vi.waitFor(async () => {
      const [step] = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps;
      expect(step).toMatchObject({ kind: "fixes", status: "running", actions: 1, currentTool: { name: "Edit", input: { file_path: "src/auth.ts" } } });
    });
  });

  it("a leitura do painel sem code review em andamento não marca nenhum card como visto", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20 });
    const { sdkManager } = await import("../services/sdk/manager.js");
    const markCardsViewed = vi.spyOn(sdkManager, "markCardsViewed");
    await world.read(world.owner, `/api/cards/${world.authorCardId}/review`);
    expect(markCardsViewed.mock.calls.flat(2)).toEqual([]);
  });

  it("a leitura do painel com code review em andamento marca como visto só o card do ajudante", async () => {
    const world = await createWorld();
    const session = await openDriverSession(world.reviewerCardId);
    session.emit({ type: "command_agent", agentId: HELPER_AGENT_ID, status: "running", description: "/code-review" });
    const { sdkManager } = await import("../services/sdk/manager.js");
    const markCardsViewed = vi.spyOn(sdkManager, "markCardsViewed");
    await vi.waitFor(async () => {
      await world.read(world.owner, `/api/cards/${world.authorCardId}/review`);
      expect(markCardsViewed).toHaveBeenLastCalledWith([world.reviewerCardId]);
    });
  });
});

describe("GET /api/cards/:id/analysis leva as etapas", () => {
  it.each(ACCESS_CASES)("$who recebe $status", async ({ level, status }) => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.analysisCardId, flow: { kind: "analysis" }, kind: "codeReview", startedAt: 10, endedAt: 20 });
    const response = await world.read(await cookieFor(world, world.analysisCardId, level), `/api/cards/${world.analysisCardId}/analysis`);
    expect(response.statusCode).toBe(status);
    if (status === 200) expect(response.json().steps).toEqual([expect.objectContaining({ kind: "codeReview", status: "done" })]);
  });

  it("a leitura do painel da análise sem code review em andamento não marca o card como visto", async () => {
    const world = await createWorld();
    await world.saveStep({ cardId: world.analysisCardId, flow: { kind: "analysis" }, kind: "fixes", startedAt: 10, endedAt: 20 });
    const { sdkManager } = await import("../services/sdk/manager.js");
    const markCardsViewed = vi.spyOn(sdkManager, "markCardsViewed");
    await world.read(world.owner, `/api/cards/${world.analysisCardId}/analysis`);
    expect(markCardsViewed.mock.calls.flat(2)).toEqual([]);
  });
});

describe("GET /api/cards/:id/work-steps/:stepId/timeline", () => {
  const timelineUrl = (cardId: string, stepId: string) => `/api/cards/${cardId}/work-steps/${stepId}/timeline`;
  const probeTimeline = { found: true, agentId: HELPER_AGENT_ID, items: [{ kind: "text", at: 15, text: "Achei o vazamento." }] };

  async function codeReviewWithLiveHelper(world: World) {
    const step = await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, timelineId: HELPER_AGENT_ID });
    await openDriverSession(world.reviewerCardId);
    world.answerProbe(async () => ({ stdout: `${JSON.stringify(probeTimeline)}\n`, stderr: "" }));
    return step;
  }

  it.each(ACCESS_CASES)("$who recebe $status", async ({ level, status }) => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const response = await world.read(await cookieFor(world, world.authorCardId, level), timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(status);
  });

  it("linha do tempo do code review lê o transcript do ajudante pelo agentId", async () => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const response = await world.read(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timeline: { found: true, agentId: HELPER_AGENT_ID, items: [{ kind: "text", at: 15, text: "Achei o vazamento." }] } });
    const probes = world.runScript.mock.calls.map(([script]) => script).filter((script) => script.includes(HELPER_AGENT_ID));
    expect(probes).toEqual([expect.stringContaining(`'${await world.readTranscriptDir(world.reviewerCardId)}' '${HELPER_AGENT_ID}'`)]);
  });

  it.each(["revisor", "hub"] as const)("o card %s da revisão também abre a linha do tempo", async (side) => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    const panelCardId = side === "revisor" ? world.reviewerCardId : world.hubCardId;
    expect((await world.read(world.owner, timelineUrl(panelCardId, step.id))).statusCode).toBe(200);
  });

  it("etapa de outra revisão ou da análise de outro card responde 404", async () => {
    const world = await createWorld();
    const reviewStep = await codeReviewWithLiveHelper(world);
    const analysisStep = await world.saveStep({ cardId: world.analysisCardId, flow: { kind: "analysis" }, kind: "simplify", startedAt: 10, endedAt: 20 });
    const strayReview = await world.read(world.owner, timelineUrl(world.analysisCardId, reviewStep.id));
    const strayAnalysis = await world.read(world.owner, timelineUrl(world.authorCardId, analysisStep.id));
    const unknown = await world.read(world.owner, timelineUrl(world.authorCardId, "etapa-que-nao-existe"));
    for (const response of [strayReview, strayAnalysis, unknown]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: expect.any(String) });
    }
  });

  const toolUse = (id: string, name: string, input: Record<string, string> = {}, parentToolUseId?: string) =>
    ({ type: "tool_use", id, name, input, ...(parentToolUseId ? { parentToolUseId } : {}) });
  const SIMPLIFY_CALL = toolUse("t-skill", "Skill", { skill: "simplify" });
  const RESPOND_CALL = toolUse("t-respond", "mcp__vibehub__vibehub_review_respond");
  const TURN_ENDED = { type: "result", isError: false };
  const toolIds = (response: { json: () => { items: Array<{ id: string }> } }) => response.json().items.map(({ id }) => id);

  async function driveAuthorTurn(world: World, events: object[], expectedKinds: string[], eventsAfterAcceptedRespond: object[] = []) {
    await world.handFixesToAuthor();
    const session = await openDriverSession(world.authorCardId);
    for (const event of events) session.emit(event);
    const { submitAuthorResponse } = await import("../services/review/orchestrator.js");
    await submitAuthorResponse(world.authorCardId, { round: 1, items: [], headSha: "c".repeat(40) });
    for (const event of eventsAfterAcceptedRespond) session.emit(event);
    const { historySettled } = await import("../services/sdk/history.js");
    return await vi.waitFor(async () => {
      await historySettled(world.authorCardId);
      const steps = (await world.read(world.owner, `/api/cards/${world.authorCardId}/review`)).json().steps as Array<WorkStep & { status: string }>;
      expect(steps.map(({ kind, status }) => [kind, status])).toEqual(expectedKinds.map((kind) => [kind, "done"]));
      return steps;
    });
  }

  const readToolIds = async (world: World, step: WorkStep) => toolIds(await world.read(world.owner, timelineUrl(world.authorCardId, step.id)));

  const FIXES_THEN_SIMPLIFY = [
    toolUse("t-edit", "Edit", { file_path: "a.ts" }), toolUse("t-sub", "Read", {}, "agent-1"), toolUse("t-bash", "Bash", { command: "npm test" }),
    SIMPLIFY_CALL, toolUse("t-read", "Read", { file_path: "a.ts" }), RESPOND_CALL,
  ];

  describe("etapa do fio principal, com o histórico e a etapa gravados pelo fluxo real do driver", () => {
    installStrictlyIncreasingClock();

    it("correções mostram a ação que abriu a etapa e param antes da ação que abriu a seguinte", async () => {
      const world = await createWorld();
      const [fixes] = await driveAuthorTurn(world, FIXES_THEN_SIMPLIFY, ["fixes", "simplify"]);
      expect(await readToolIds(world, fixes!)).toEqual(["t-edit", "t-bash"]);
    });

    it("simplify mostra a própria chamada da skill e as ações até a resposta ao revisor", async () => {
      const world = await createWorld();
      const [, simplify] = await driveAuthorTurn(world, FIXES_THEN_SIMPLIFY, ["fixes", "simplify"]);
      const response = await world.read(world.owner, timelineUrl(world.authorCardId, simplify!.id));
      expect(response.json()).toEqual({
        items: [
          { kind: "tool", at: expect.any(Number), id: "t-skill", name: "Skill", input: { skill: "simplify" } },
          { kind: "tool", at: expect.any(Number), id: "t-read", name: "Read", input: { file_path: "a.ts" } },
          { kind: "tool", at: expect.any(Number), id: "t-respond", name: "mcp__vibehub__vibehub_review_respond", input: {} },
        ],
      });
    });
  });

  describe("eventos do mesmo pedaço do stdout, no mesmo milissegundo, ficam na etapa da posição deles", () => {
    function freezeClock() {
      const frozenAt = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(frozenAt);
      onTestFinished(() => vi.mocked(Date.now).mockRestore());
    }

    it("a ação antes do simplify fica nas correções e a chamada do simplify fica no simplify", async () => {
      const world = await createWorld();
      freezeClock();
      const [fixes, simplify] = await driveAuthorTurn(world, FIXES_THEN_SIMPLIFY, ["fixes", "simplify"]);
      expect(await readToolIds(world, fixes!)).toEqual(["t-edit", "t-bash"]);
      expect(await readToolIds(world, simplify!)).toEqual(["t-skill", "t-read", "t-respond"]);
    });

    it("a resposta ao revisor fica nas correções que ela fecha, e a ação seguinte não entra nelas", async () => {
      const world = await createWorld();
      freezeClock();
      const [fixes] = await driveAuthorTurn(world, [toolUse("t-edit", "Edit"), RESPOND_CALL], ["fixes"], [toolUse("t-after", "Read"), TURN_ENDED]);
      expect(await readToolIds(world, fixes!)).toEqual(["t-edit", "t-respond"]);
    });
  });

  it.each([
    { opening: "sem ação de abertura, começo da janela", openedByToolUseId: undefined },
    { opening: "ação de abertura", openedByToolUseId: "t-compactada" },
  ])("janela já compactada ($opening fora do histórico) volta 409 timeline_unavailable", async ({ openedByToolUseId }) => {
    const world = await createWorld();
    const { appendHistory, historySettled } = await import("../services/sdk/history.js");
    void appendHistory(world.authorCardId, { type: "tool_use", id: "t-late", name: "Edit", input: {}, at: 15 });
    await historySettled(world.authorCardId);
    const step = await world.saveStep({
      cardId: world.authorCardId, flow: world.authorFlow, kind: "fixes", startedAt: 10, endedAt: 20, ...(openedByToolUseId ? { openedByToolUseId } : {}),
    });
    const response = await world.read(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "timeline_unavailable" });
  });

  it("etapa com transcript próprio em card sem sessão viva lê o transcript guardado do card", async () => {
    const world = await createWorld();
    const step = await world.saveStep({ cardId: world.reviewerCardId, flow: world.reviewerFlow, kind: "codeReview", startedAt: 10, endedAt: 20, timelineId: HELPER_AGENT_ID });
    world.answerProbe(async () => ({ stdout: `${JSON.stringify(probeTimeline)}\n`, stderr: "" }));
    const response = await world.read(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ timeline: probeTimeline });
    const probes = world.runScript.mock.calls.map(([script]) => script).filter((script) => script.includes(HELPER_AGENT_ID));
    expect(probes).toEqual([expect.stringContaining(`'${await world.readTranscriptDir(world.reviewerCardId)}' '${HELPER_AGENT_ID}'`)]);
  });

  it("sondagem que falha no runner responde 502", async () => {
    const world = await createWorld();
    const step = await codeReviewWithLiveHelper(world);
    world.answerProbe(async () => { throw new Error("container parado"); });
    const response = await world.read(world.owner, timelineUrl(world.authorCardId, step.id));
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: expect.any(String) });
  });
});
