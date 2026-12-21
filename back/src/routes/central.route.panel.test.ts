import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { createCentralWorld, type CentralWorld } from "../testkit/centralWorld.fixture.js";
import { FakeSocket } from "../testkit/fakeSocket.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const QUESTION = "Which store do I use for the test with real data?";
const OPTIONS = ["Warehouse", "Downtown"];

interface PanelBody {
  pendencies: Array<{ id: string; question: string; state: string; answer?: string; answeredAt?: number; options?: string[] }>;
  tasks: Array<{ id: string; title: string; state: string }>;
}

async function createPendency(world: CentralWorld, fields: Record<string, unknown> = { options: OPTIONS }): Promise<string> {
  const created = await world.callTool("vibehub_central_pendency_create", {
    card: world.centralId, question: QUESTION, blocks: "The entry check task", ...fields,
  });
  return (created.pendency as { id: string }).id;
}

function readPanel(world: CentralWorld, cookie: string | undefined, cardId: string = world.centralId) {
  return world.app.inject({ method: "GET", url: `/api/cards/${cardId}/central/panel`, headers: cookie ? { cookie } : {} });
}

function sendAnswer(world: CentralWorld, cookie: string | undefined, pendencyId: string, payload: Record<string, unknown>, cardId: string = world.centralId) {
  return world.app.inject({
    method: "POST", url: `/api/cards/${cardId}/central/pendencies/${pendencyId}/answer`, headers: cookie ? { cookie } : {}, payload,
  });
}

function answerPendency(world: CentralWorld, cookie: string | undefined, pendencyId: string, answer: unknown, cardId: string = world.centralId) {
  return sendAnswer(world, cookie, pendencyId, { answer }, cardId);
}

async function pendencyOf(world: CentralWorld, pendencyId: string) {
  const panel = (await world.callTool("vibehub_central_panel_read", { card: world.centralId })) as unknown as PanelBody;
  return panel.pendencies.find((pendency) => pendency.id === pendencyId)!;
}

function turnsCarrying(driver: { stdin: { written: string[] } }, text: string): number {
  return driver.stdin.written.filter((line) => line.includes(text)).length;
}

describe("GET /api/cards/:id/central/panel", () => {
  it("a pessoa da central lê as pendências e as tarefas que o coordenador registrou", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "Entry check" });

    const read = await readPanel(world, world.alex.cookie);

    expect(read.statusCode).toBe(200);
    const panel = read.json() as PanelBody;
    expect(panel.pendencies).toEqual([expect.objectContaining({ id: pendencyId, question: QUESTION, options: OPTIONS, state: "open" })]);
    expect(panel.tasks).toEqual([expect.objectContaining({ title: "Entry check", state: "queued" })]);
  });

  it("o dono da instalação lê o painel da central de outra pessoa, mas não responde por ela", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();

    expect((await readPanel(world, world.ownerCookie)).statusCode).toBe(200);
    const refused = await answerPendency(world, world.ownerCookie, pendencyId, OPTIONS[0]);

    expect(refused.statusCode).toBe(403);
    expect((await pendencyOf(world, pendencyId)).state).toBe("open");
    expect(turnsCarrying(driver, OPTIONS[0]!)).toBe(0);
  });

  it("outro membro do projeto recebe 404 ao ler e ao responder, como se a central não existisse", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);

    expect((await readPanel(world, world.blake.cookie)).statusCode).toBe(404);
    expect((await answerPendency(world, world.blake.cookie, pendencyId, OPTIONS[0])).statusCode).toBe(404);
    expect((await pendencyOf(world, pendencyId)).state).toBe("open");
  });

  it("sem sessão responde 401 ao ler e ao responder", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);

    expect((await readPanel(world, undefined)).statusCode).toBe(401);
    expect((await answerPendency(world, undefined, pendencyId, OPTIONS[0])).statusCode).toBe(401);
  });

  it("um card de trabalho não tem painel: a leitura responde 404", async () => {
    const world = await createCentralWorld();

    const read = await readPanel(world, world.alex.cookie, world.workCardId);

    expect(read.statusCode).toBe(404);
    expect(read.json().error).toBe("project central not found");
  });

  it("a pendência de uma central não aparece nem se responde pela central de outra pessoa", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const centralOfBlakeId = await world.ensureCentralOf(world.blake.cookie);

    const panelOfBlake = (await readPanel(world, world.blake.cookie, centralOfBlakeId)).json() as PanelBody;
    const answeredThroughOwnCentral = await answerPendency(world, world.blake.cookie, pendencyId, OPTIONS[0], centralOfBlakeId);

    expect(panelOfBlake).toEqual({ pendencies: [], tasks: [] });
    expect(answeredThroughOwnCentral.statusCode).toBe(404);
    expect((await pendencyOf(world, pendencyId)).state).toBe("open");
  });
});

describe("POST /api/cards/:id/central/pendencies/:pendencyId/answer", () => {
  it("a opção escolhida fica gravada e chega à conversa da central como uma mensagem da pessoa", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();
    const askedAt = Date.now();

    const answered = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().pendency).toMatchObject({ id: pendencyId, state: "answered", answer: OPTIONS[0] });
    expect(answered.json().pendency.answeredAt).toBeGreaterThanOrEqual(askedAt);
    expect(await pendencyOf(world, pendencyId)).toMatchObject({ state: "answered", answer: OPTIONS[0] });
    const deliveredTurns = driver.stdin.written.filter((line) => line.includes(OPTIONS[0]!));
    expect(deliveredTurns).toHaveLength(1);
    expect(deliveredTurns[0]).toContain(QUESTION);
    const history = await import("../services/sdk/history.js");
    await vi.waitFor(async () => expect(await history.readHistory(world.centralId)).toEqual([
      expect.objectContaining({ type: "user", text: expect.stringContaining(OPTIONS[0]!), from: { kind: "user", name: "alex" } }),
    ]));
  });

  it("responder duas vezes com a mesma opção entrega uma mensagem só e devolve a mesma resposta", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();

    const first = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);
    const second = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    expect(second.statusCode).toBe(200);
    expect(second.json().pendency).toEqual(first.json().pendency);
    expect(turnsCarrying(driver, OPTIONS[0]!)).toBe(1);
  });

  it("duas respostas ao mesmo tempo entregam uma mensagem só: a outra é recusada com 409", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();

    const answers = await Promise.all([
      answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]),
      answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[1]),
    ]);

    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    expect(turnsCarrying(driver, QUESTION)).toBe(1);
  });

  it("outra resposta depois de respondida é recusada com 409 e não chega à conversa", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();
    await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    const changed = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[1]);

    expect(changed.statusCode).toBe(409);
    expect((await pendencyOf(world, pendencyId)).answer).toBe(OPTIONS[0]);
    expect(turnsCarrying(driver, OPTIONS[1]!)).toBe(0);
  });

  it.each([
    ["fora das opções oferecidas", { options: OPTIONS }, "Uptown"],
    ["vazia numa pergunta aberta", {}, "   "],
    ["que não é texto", {}, { picked: 1 }],
    ["com caractere de controle", {}, "Use the downtown store\u0007"],
  ])("resposta %s é recusada com 400, a pendência continua aberta e nada chega à conversa", async (_case, fields, answer) => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world, fields);
    const driver = await world.startCentralChat();

    const refused = await answerPendency(world, world.alex.cookie, pendencyId, answer);

    expect(refused.statusCode).toBe(400);
    expect((await pendencyOf(world, pendencyId)).state).toBe("open");
    expect(turnsCarrying(driver, QUESTION)).toBe(0);
  });

  it("pergunta aberta aceita o texto que a pessoa escreveu", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world, {});
    const driver = await world.startCentralChat();

    const answered = await answerPendency(world, world.alex.cookie, pendencyId, "  Use the downtown store, on Monday  ");

    expect(answered.json().pendency).toMatchObject({ state: "answered", answer: "Use the downtown store, on Monday" });
    expect(turnsCarrying(driver, "Use the downtown store, on Monday")).toBe(1);
  });

  it("pendência cancelada pelo coordenador não aceita resposta", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();
    await world.callTool("vibehub_central_pendency_cancel", { card: world.centralId, pendency: pendencyId });

    const refused = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    expect(refused.statusCode).toBe(409);
    expect(turnsCarrying(driver, QUESTION)).toBe(0);
  });

  it("pendência que não existe responde 404", async () => {
    const world = await createCentralWorld();

    expect((await answerPendency(world, world.alex.cookie, "missing-pendency", OPTIONS[0])).statusCode).toBe(404);
  });

  it("a resposta que não chegou à conversa não fica gravada: a pendência continua aberta e aceita nova tentativa", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();
    driver.stdin.writable = false;

    const failed = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    expect(failed.statusCode).toBe(502);
    expect(await pendencyOf(world, pendencyId)).toMatchObject({ state: "open" });
    driver.stdin.writable = true;
    const retried = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);
    expect(retried.statusCode).toBe(200);
    expect(turnsCarrying(driver, OPTIONS[0]!)).toBe(1);
  });

  it("a reserva deixada por um servidor que caiu no meio da entrega trava a pendência só até o prazo", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const { dataPath } = await import("../config/env.js");
    const panelFile = dataPath("central-panel.json");
    const stored = JSON.parse(readFileSync(panelFile, "utf8")) as { pendencies: Array<{ id: string; answering?: { at: number } }> };
    const interruptedAt = Date.now();
    stored.pendencies.find((pendency) => pendency.id === pendencyId)!.answering = { at: interruptedAt };
    writeFileSync(`${panelFile}.other-backend`, JSON.stringify(stored, null, 2));
    renameSync(`${panelFile}.other-backend`, panelFile);
    const driver = await world.startCentralChat();
    expect((await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0])).statusCode).toBe(409);
    const { ANSWER_CLAIM_TTL_MS } = await import("../services/central/centralPanel.service.js");
    const clock = vi.spyOn(Date, "now").mockReturnValue(interruptedAt + ANSWER_CLAIM_TTL_MS + 1);

    const retried = await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    clock.mockRestore();
    expect(retried.statusCode).toBe(200);
    expect(turnsCarrying(driver, OPTIONS[0]!)).toBe(1);
  });

  it("o painel que a tela lê traz só as pendências abertas; as respondidas e as canceladas ficam fora", async () => {
    const world = await createCentralWorld();
    const answeredId = await createPendency(world);
    const cancelledId = await createPendency(world);
    const openId = await createPendency(world);
    await world.startCentralChat();
    await answerPendency(world, world.alex.cookie, answeredId, OPTIONS[0]);
    await world.callTool("vibehub_central_pendency_cancel", { card: world.centralId, pendency: cancelledId });

    const panel = (await readPanel(world, world.alex.cookie)).json() as PanelBody;

    expect(panel.pendencies.map((pendency) => pendency.id)).toEqual([openId]);
  });
});

describe("a resposta de uma pendência com opções pode levar uma instrução", () => {
  const INSTRUCTION = "Only after the stock count closes";

  it("a opção e a instrução ficam gravadas em campos próprios", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    await world.startCentralChat();

    const answered = await sendAnswer(world, world.alex.cookie, pendencyId, { answer: OPTIONS[1], instruction: `  ${INSTRUCTION}  ` });

    expect(answered.statusCode).toBe(200);
    expect(answered.json().pendency).toMatchObject({ state: "answered", answer: OPTIONS[1], instruction: INSTRUCTION });
    expect(await pendencyOf(world, pendencyId)).toMatchObject({ state: "answered", answer: OPTIONS[1], instruction: INSTRUCTION });
  });

  it("só o texto da pessoa, sem opção escolhida, responde a pendência: a instrução fica gravada e a opção fica ausente", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();

    const answered = await sendAnswer(world, world.alex.cookie, pendencyId, { instruction: INSTRUCTION });

    expect(answered.statusCode).toBe(200);
    expect(answered.json().pendency).toMatchObject({ state: "answered", instruction: INSTRUCTION });
    expect(answered.json().pendency).not.toHaveProperty("answer");
    expect(await pendencyOf(world, pendencyId)).not.toHaveProperty("answer");
    expect(turnsCarrying(driver, INSTRUCTION)).toBe(1);
  });

  it.each([["vazia", "   "], ["ausente", undefined]])("instrução %s junto da opção grava só a opção, como antes", async (_case, instruction) => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    await world.startCentralChat();

    const answered = await sendAnswer(world, world.alex.cookie, pendencyId, { answer: OPTIONS[0], instruction });

    expect(answered.json().pendency).toMatchObject({ state: "answered", answer: OPTIONS[0] });
    expect(answered.json().pendency).not.toHaveProperty("instruction");
  });

  it.each([
    ["sem opção e sem instrução", { options: OPTIONS }, {}],
    ["com a instrução só de espaços e sem opção", { options: OPTIONS }, { instruction: "  " }],
    ["com a instrução maior que o limite da resposta aberta", { options: OPTIONS }, { answer: OPTIONS[0], instruction: "x".repeat(2001) }],
    ["com a instrução que não é texto", { options: OPTIONS }, { answer: OPTIONS[0], instruction: { text: "x" } }],
    ["com a opção fora das oferecidas, mesmo com instrução", { options: OPTIONS }, { answer: "Uptown", instruction: INSTRUCTION }],
    ["com instrução numa pergunta aberta, que já é texto livre", {}, { answer: "Monday", instruction: INSTRUCTION }],
  ])("resposta %s é recusada com 400 e a pendência continua aberta", async (_case, fields, payload) => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world, fields);
    const driver = await world.startCentralChat();

    const refused = await sendAnswer(world, world.alex.cookie, pendencyId, payload);

    expect(refused.statusCode).toBe(400);
    expect((await pendencyOf(world, pendencyId)).state).toBe("open");
    expect(turnsCarrying(driver, QUESTION)).toBe(0);
  });

  it("repetir a mesma opção com a mesma instrução entrega uma mensagem só; com outra instrução é recusado com 409", async () => {
    const world = await createCentralWorld();
    const pendencyId = await createPendency(world);
    const driver = await world.startCentralChat();
    await sendAnswer(world, world.alex.cookie, pendencyId, { answer: OPTIONS[0], instruction: INSTRUCTION });

    const repeated = await sendAnswer(world, world.alex.cookie, pendencyId, { answer: OPTIONS[0], instruction: INSTRUCTION });
    const changed = await sendAnswer(world, world.alex.cookie, pendencyId, { answer: OPTIONS[0], instruction: "Right now" });

    expect(repeated.statusCode).toBe(200);
    expect(changed.statusCode).toBe(409);
    expect(turnsCarrying(driver, QUESTION)).toBe(1);
    expect(turnsCarrying(driver, "Right now")).toBe(0);
  });
});

describe("GET /api/projects/:id/central/summary", () => {
  it("conta as pendências abertas da central de quem está na sessão, sem contar as respondidas nem as de outra pessoa", async () => {
    const world = await createCentralWorld();
    const answeredId = await createPendency(world);
    await createPendency(world, {});
    await createPendency(world, {});
    await world.startCentralChat();
    await answerPendency(world, world.alex.cookie, answeredId, OPTIONS[0]);
    await world.ensureCentralOf(world.blake.cookie);
    const summaryOf = async (cookie: string) =>
      (await world.app.inject({ method: "GET", url: `/api/projects/${world.projectId}/central/summary`, headers: { cookie } })).json();

    expect(await summaryOf(world.alex.cookie)).toEqual({ openPendencies: 2 });
    expect(await summaryOf(world.blake.cookie)).toEqual({ openPendencies: 0 });
    expect(await summaryOf(world.ownerCookie)).toEqual({ openPendencies: 0 });
  });

  it("quem ainda não abriu a central recebe zero, e a consulta não cria a central", async () => {
    const world = await createCentralWorld();
    const registry = await import("../services/board/registry.js");

    const summary = await world.app.inject({
      method: "GET", url: `/api/projects/${world.projectId}/central/summary`, headers: { cookie: world.blake.cookie },
    });

    expect(summary.json()).toEqual({ openPendencies: 0 });
    expect(await registry.cardRegistry.listCentralsOf(world.blake.id)).toEqual([]);
  });

  it("projeto fora do alcance responde 404 e sem sessão responde 401", async () => {
    const world = await createCentralWorld();
    const outsider = await world.addMember("drew");
    const url = `/api/projects/${world.projectId}/central/summary`;

    expect((await world.app.inject({ method: "GET", url, headers: { cookie: outsider.cookie } })).statusCode).toBe(404);
    expect((await world.app.inject({ method: "GET", url })).statusCode).toBe(401);
  });
});

describe("apagar a central apaga o painel dela", () => {
  it.each([
    ["a pessoa perde o projeto", (world: CentralWorld) => ({ method: "DELETE" as const, url: `/api/projects/${world.projectId}/shares/${world.alex.id}` })],
    ["o projeto é excluído", (world: CentralWorld) => ({ method: "DELETE" as const, url: `/api/projects/${world.projectId}` })],
  ])("quando %s, as pendências e as tarefas da central somem do registro", async (_case, removalOf) => {
    const world = await createCentralWorld();
    await createPendency(world);
    await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "Entry check" });
    const otherProjectId = await world.createProject("blog");
    const centralOfOwnerId = await world.ensureCentralOf(world.ownerCookie, otherProjectId);
    await world.callTool("vibehub_central_task_create", { card: centralOfOwnerId, title: "Kept task" });
    const panel = await import("../services/central/centralPanel.service.js");

    const removed = await world.app.inject({ ...removalOf(world), headers: { cookie: world.ownerCookie } });

    expect(removed.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await panel.centralPanelService.readPanel(world.centralId)).toEqual({ pendencies: [], tasks: [] }));
    expect((await panel.centralPanelService.readPanel(centralOfOwnerId)).tasks).toHaveLength(1);
  });
});

describe("o painel avisa a conversa da central quando muda", () => {
  it("cada mudança avisa só as telas ligadas à conversa da central, sem levar o conteúdo, e nunca as de outro card", async () => {
    const world = await createCentralWorld();
    await world.startCentralChat();
    const sdkManager = await import("../services/sdk/manager.js");
    const registry = await import("../services/board/registry.js");
    const centralScreen = new FakeSocket();
    const workCardScreen = new FakeSocket();
    sdkManager.attachSocket(sdkManager.liveDriverSession(world.centralId)!, centralScreen as never);
    await registry.applyOpenTerminal(world.workCardId);
    const workSession = sdkManager.ensureDriverSession({ cardId: world.workCardId, label: "work", command: { file: "driver", args: [] } });
    sdkManager.attachSocket(workSession, workCardScreen as never);
    const panelNotices = (screen: FakeSocket) => screen.sent.filter((frame) => frame.includes("central_panel_changed"));

    const pendencyId = await createPendency(world);
    const created = await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "Entry check" });
    await world.callTool("vibehub_central_task_update", { card: world.centralId, task: (created.task as { id: string }).id, state: "working" });
    await answerPendency(world, world.alex.cookie, pendencyId, OPTIONS[0]);

    expect(panelNotices(centralScreen)).toEqual(Array.from({ length: 4 }, () => JSON.stringify({ type: "central_panel_changed" })));
    expect(panelNotices(workCardScreen)).toEqual([]);
    expect(workCardScreen.sent.join("")).not.toContain(QUESTION);
  });
});
