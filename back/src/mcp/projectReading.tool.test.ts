import { describe, it, expect, vi } from "vitest";
import { createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld } from "../testkit/definitionWorld.fixture.js";
import { connectMcpClient } from "../testkit/mcpClient.js";
import type { OpenPull } from "../services/github/client.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const PULLS = "vibehub_list_project_pulls";
const SENT = "vibehub_list_sent_requests";
const PANEL = "vibehub_read_central_panel";
const OPEN_PULL: OpenPull = {
  number: 21, title: "Monthly report totals", url: "https://github.com/acme/shop/pull/21", author: "blake-gh",
  branch: "feat/report-totals", base: "dev", fromFork: false, draft: false, updatedAt: "2026-11-16T12:00:00Z",
};

async function connectAs(userId: string) {
  const users = await import("../auth/users.js");
  const { createMcpServer } = await import("./server.js");
  return await connectMcpClient(createMcpServer("external", (await users.findUser(userId))!));
}

async function callAs(userId: string, tool: string, toolArguments: Record<string, unknown> = {}) {
  return await (await connectAs(userId)).call(tool, toolArguments);
}

async function createWorldWithGithub(openPulls: OpenPull[] | null = [OPEN_PULL]) {
  const listOpenPulls = vi.fn(async () => openPulls);
  vi.doMock("../services/github/client.js", async () => ({
    ...(await vi.importActual<typeof import("../services/github/client.js")>("../services/github/client.js")),
    listOpenPulls,
  }));
  const world = await createDefinitionWorld();
  const registry = await import("../services/board/registry.js");
  await registry.addGithubConnection({ login: "shop-bot" });
  const repositoryProjectId = (await world.app.inject({
    method: "POST", url: "/api/projects", headers: { cookie: world.ownerCookie },
    payload: { name: "storefront", repoFullName: "acme/shop", cloneUrl: "https://github.com/acme/shop.git", baseBranch: "dev" },
  })).json().project.id as string;
  return { world, repositoryProjectId, listOpenPulls };
}

describe.each([
  [PULLS],
  [PANEL],
  [SENT],
])("%s: o projeto que a pessoa não alcança não existe para ela", (tool) => {
  it("not found, marcado como erro da ferramenta", async () => {
    const { world, repositoryProjectId, listOpenPulls } = await createWorldWithGithub();
    const { client } = await connectAs(world.drew.id);

    const refused = await client.callTool({ name: tool, arguments: { projectId: repositoryProjectId } });

    expect(refused.isError).toBe(true);
    expect(JSON.parse((refused.content as { text: string }[])[0]!.text)).toEqual({ error: "project not found" });
    expect(listOpenPulls).not.toHaveBeenCalled();
  });
});

describe("vibehub_list_project_pulls: os PRs abertos do repositório do projeto", () => {
  it("quem alcança o projeto lê os PRs, os mesmos que a tela de PRs lista", async () => {
    const { world, repositoryProjectId } = await createWorldWithGithub();
    await world.shareProject(repositoryProjectId, world.casey.id, "view");

    const listed = await callAs(world.casey.id, PULLS, { projectId: repositoryProjectId });
    const onBoard = (await world.app.inject({ method: "GET", url: `/api/projects/${repositoryProjectId}/prs`, headers: { cookie: world.casey.cookie } })).json();

    expect(listed).toEqual({ total: 1, pulls: [OPEN_PULL] });
    expect(listed.pulls).toEqual(onBoard.pulls);
  });

  it("limit corta a lista e total diz quantos existem", async () => {
    const threePulls = [1, 2, 3].map((number) => ({ ...OPEN_PULL, number, url: `https://github.com/acme/shop/pull/${number}` }));
    const { world, repositoryProjectId } = await createWorldWithGithub(threePulls);

    const listed = await callAs(world.ownerId, PULLS, { projectId: repositoryProjectId, limit: 2 });

    expect(listed.total).toBe(3);
    expect((listed.pulls as OpenPull[]).map((pull) => pull.number)).toEqual([1, 2]);
  });

  it.each([
    ["projeto sem repositório", async (world: DefinitionWorld) => world.projectId, /^sem_repositorio/],
    ["conta GitHub que não vê o repositório", async (_world: DefinitionWorld, repositoryProjectId: string) => repositoryProjectId, /^sem_acesso_repo/],
  ])("%s volta como erro com o motivo", async (_case, pickProject, expectedError) => {
    const { world, repositoryProjectId } = await createWorldWithGithub(null);

    const refused = await callAs(world.ownerId, PULLS, { projectId: await pickProject(world, repositoryProjectId) });

    expect(String(refused.error)).toMatch(expectedError);
  });

  it("declara que só lê e que lê fora do board (o GitHub)", async () => {
    const { world } = await createWorldWithGithub();
    const { client } = await connectAs(world.ownerId);

    expect((await client.listTools()).tools.find((listed) => listed.name === PULLS)?.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });
});

describe("vibehub_list_sent_requests: os pedidos de definição que a pessoa enviou", () => {
  it("quem enviou lê o pedido e o estado dele, igual à lista de enviados da central", async () => {
    const world = await createDefinitionWorld();
    await world.startWorkChat();
    const sent = await world.sendRequest();
    await world.answerRequest(world.blake.cookie, sent.id, { answer: DEFINITION_OPTIONS[0] });

    const listed = await callAs(world.alex.id, SENT, { projectId: world.projectId });
    const onBoard = (await world.app.inject({
      method: "GET", url: `/api/projects/${world.projectId}/definition-requests/sent`, headers: { cookie: world.alex.cookie },
    })).json();

    expect(listed.total).toBe(1);
    expect(listed.requests).toEqual([
      expect.objectContaining({
        id: sent.id, projectId: world.projectId, projectName: "shop", question: DEFINITION_QUESTION, state: "answered",
        answer: DEFINITION_OPTIONS[0], answeredBy: { id: world.blake.id, username: "blake" }, deliveredAt: expect.any(Number),
        cardId: world.workCardId, cardTitle: "work",
      }),
    ]);
    expect(listed.requests).toEqual(onBoard.requests.map((request: Record<string, unknown>) => ({ ...request, projectName: "shop" })));
  });

  it("só quem enviou lê: quem decide, o dono da instalação e outro colega recebem a lista vazia", async () => {
    const world = await createDefinitionWorld();
    await world.sendRequest();

    expect((await callAs(world.alex.id, SENT)).total).toBe(1);
    expect(await callAs(world.blake.id, SENT)).toEqual({ total: 0, requests: [] });
    expect(await callAs(world.ownerId, SENT)).toEqual({ total: 0, requests: [] });
    expect(await callAs(world.casey.id, SENT, { projectId: world.projectId })).toEqual({ total: 0, requests: [] });
  });

  it("sem projectId junta os projetos que a pessoa alcança, do mais novo ao mais antigo, e limit corta", async () => {
    const world = await createDefinitionWorld();
    const firstSent = await world.sendRequest();
    const secondSent = await world.sendRequest({ question: "Which currency does the export use?" });

    const listed = await callAs(world.alex.id, SENT, { limit: 1 });

    expect(listed.total).toBe(2);
    expect((listed.requests as { id: string }[]).map((request) => request.id)).toEqual([secondSent.id]);
    expect(secondSent.id).not.toBe(firstSent.id);
  });

  it("o rascunho que ainda não foi enviado não aparece", async () => {
    const world = await createDefinitionWorld();
    await world.draftRequest();

    expect(await callAs(world.alex.id, SENT)).toEqual({ total: 0, requests: [] });
  });
});

describe("vibehub_read_central_panel: o painel da central da própria pessoa", () => {
  it("a pessoa lê as pendências abertas e as tarefas da central dela, iguais às do painel do board", async () => {
    const world = await createDefinitionWorld();
    await world.callTool("vibehub_central_pendency_create", {
      card: world.centralId, question: "Which store do I use for the test?", blocks: "The entry check task", options: ["Warehouse", "Downtown"],
    });
    await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "Entry check" });

    const read = await callAs(world.alex.id, PANEL, { projectId: world.projectId });
    const onBoard = (await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}/central/panel`, headers: { cookie: world.alex.cookie } })).json();

    expect(read).toEqual({ centralId: world.centralId, pendencies: onBoard.pendencies, tasksTotal: 1, tasks: onBoard.tasks });
    expect(read.pendencies).toEqual([expect.objectContaining({ question: "Which store do I use for the test?", state: "open" })]);
    expect(read.tasks).toEqual([expect.objectContaining({ title: "Entry check" })]);
  });

  it("a central é de uma pessoa só: o colega do projeto e o dono da instalação não leem a de outro por aqui", async () => {
    const world = await createDefinitionWorld();

    expect(await callAs(world.blake.id, PANEL, { projectId: world.projectId })).toEqual({ error: "project central not found" });
    expect(await callAs(world.ownerId, PANEL, { projectId: world.projectId })).toEqual({ error: "project central not found" });
  });

  it("quem perdeu o trabalho no projeto deixa de ler a própria central, como no board", async () => {
    const world = await createDefinitionWorld();
    await world.shareProject(world.projectId, world.alex.id, "view");

    const read = await callAs(world.alex.id, PANEL, { projectId: world.projectId });
    const onBoard = await world.app.inject({ method: "GET", url: `/api/cards/${world.centralId}/central/panel`, headers: { cookie: world.alex.cookie } });

    expect(read).toHaveProperty("error");
    expect(read).not.toHaveProperty("pendencies");
    expect(onBoard.statusCode).toBe(404);
  });

  it("limit corta as tarefas pelas mais recentes e tasksTotal diz quantas existem", async () => {
    const world = await createDefinitionWorld();
    await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "First task" });
    await world.callTool("vibehub_central_task_create", { card: world.centralId, title: "Second task" });

    const read = await callAs(world.alex.id, PANEL, { projectId: world.projectId, limit: 1 });

    expect(read.tasksTotal).toBe(2);
    expect(read.tasks).toHaveLength(1);
  });
});

describe("o que as leituras de projeto declaram ao aplicativo", () => {
  it.each([[SENT], [PANEL]])("%s declara que só lê", async (tool) => {
    const world = await createDefinitionWorld();
    const { client } = await connectAs(world.ownerId);

    expect((await client.listTools()).tools.find((listed) => listed.name === tool)?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
  });
});
