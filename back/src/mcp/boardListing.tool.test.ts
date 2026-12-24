import { describe, it, expect, vi } from "vitest";
import { createExternalAssistantWorld, type ExternalAssistantWorld } from "../testkit/externalAssistant.fixture.js";
import { buildReview } from "../testkit/review.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const LIST_PROJECTS = "vibehub_list_projects";
const LIST_TERMINALS = "vibehub_list_terminals";

async function boardCardsByRoute(world: ExternalAssistantWorld, cookie: string): Promise<Record<string, unknown>[]> {
  return (await world.app.inject({ method: "GET", url: "/api/cards", headers: { cookie } })).json().cards as Record<string, unknown>[];
}

function titlesOf(listed: Record<string, unknown>[]): unknown[] {
  return listed.map((entry) => entry.title).sort();
}

describe("vibehub_list_terminals: o assistente vê os mesmos cards que a pessoa vê no board", () => {
  it("o dono recebe todos os cards e o membro só os compartilhados, cada um no nível do compartilhamento", async () => {
    const world = await createExternalAssistantWorld();

    const listedToOwner = await world.listAs(world.ownerId, LIST_TERMINALS);
    const listedToMember = await world.listAs(world.member.id, LIST_TERMINALS);

    expect(titlesOf(listedToOwner)).toEqual(titlesOf(await boardCardsByRoute(world, world.ownerCookie)));
    expect(titlesOf(listedToMember)).toEqual(titlesOf(await boardCardsByRoute(world, world.member.cookie)));
    expect(listedToMember.map((entry) => [entry.cardId, entry.access]).sort()).toEqual(
      [[world.viewCardId, "view"], [world.workCardId, "work"]].sort(),
    );
  });

  it("os campos que já existiam continuam, e chegam o modelo, o esforço e o dono do card", async () => {
    const world = await createExternalAssistantWorld();
    await world.app.inject({
      method: "PATCH", url: `/api/cards/${world.workCardId}`, headers: { cookie: world.ownerCookie }, payload: { model: "opus", effort: "high" },
    });

    const listedToMember = await world.listAs(world.member.id, LIST_TERMINALS, { text: "to work" });

    expect(listedToMember).toEqual([
      expect.objectContaining({
        cardId: world.workCardId, title: "shared to work", projectId: world.projectId, project: "shop", column: "backlog",
        situation: "no session", liveSession: false, declaredState: null, declaredSummary: null, humanActive: false, access: "work",
        model: "opus", effort: "high", owner: "owner", ownedByYou: false, review: null, reviews: [], waitingFor: null, waitTargetTitle: null,
      }),
    ]);
  });

  it("a descrição cita cada campo que a lista devolve", async () => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.ownerId);

    const description = (await client.listTools()).tools.find((tool) => tool.name === LIST_TERMINALS)?.description ?? "";
    const [listedCard] = await world.listAs(world.ownerId, LIST_TERMINALS);

    expect(Object.keys(listedCard!).filter((field) => !description.includes(`\`${field}\``))).toEqual([]);
  });

  it("o resumo da revisão do PR é o mesmo que a lista do board mostra, com o estado dos testes do merge", async () => {
    const world = await createExternalAssistantWorld();
    const reviewStore = await import("../services/review/store.js");
    await reviewStore.insertReview(buildReview({
      id: "review-ready", cardId: world.workCardId, projectId: world.projectId, prNumber: 12, phase: "ready", round: 2,
      reviewedSha: "abc1234", mergeGate: { sha: "abc1234", state: "running", at: 2_000 },
    }));

    const [listedToMember] = await world.listAs(world.member.id, LIST_TERMINALS, { text: "to work" });
    const cardOnBoard = (await boardCardsByRoute(world, world.member.cookie)).find((card) => card.id === world.workCardId);

    expect(listedToMember!.review).toEqual({ id: "review-ready", prNumber: 12, phase: "ready", round: 2, mergeGateState: "running" });
    expect(listedToMember!.review).toEqual(cardOnBoard!.review);
    expect(listedToMember!.reviews).toEqual([listedToMember!.review]);
  });

  it("o título do card esperado só aparece para quem alcança esse card", async () => {
    const world = await createExternalAssistantWorld();
    const registry = await import("../services/board/registry.js");
    await registry.setCardWait(world.workCardId, { cardId: world.privateCardId, instruction: "continue", createdAt: 1_000, createdBy: world.ownerId });

    const [listedToOwner] = await world.listAs(world.ownerId, LIST_TERMINALS, { text: "to work" });
    const [listedToMember] = await world.listAs(world.member.id, LIST_TERMINALS, { text: "to work" });

    expect(listedToOwner).toMatchObject({ waitingFor: world.privateCardId, waitTargetTitle: "private report" });
    expect(listedToMember).toMatchObject({ waitingFor: world.privateCardId, waitTargetTitle: null });
  });

  it.each([
    ["column", { column: "done" }, ["shared to read"]],
    ["situation", { situation: "done" }, ["shared to read"]],
    ["text, sem diferenciar maiúsculas", { text: "PRIVATE" }, ["private report"]],
    ["project por parte do nome", { project: "sho", column: "backlog" }, ["private report", "shared to work"]],
    ["project que não existe", { project: "no-such-project" }, []],
  ])("o filtro %s devolve só os cards que casam", async (_filter, filters, expectedTitles) => {
    const world = await createExternalAssistantWorld();
    await world.app.inject({ method: "PATCH", url: `/api/cards/${world.viewCardId}`, headers: { cookie: world.ownerCookie }, payload: { column: "done" } });

    expect(titlesOf(await world.listAs(world.ownerId, LIST_TERMINALS, filters))).toEqual(expectedTitles);
  });

  it("limit corta a lista depois de tirar o que a pessoa não alcança", async () => {
    const world = await createExternalAssistantWorld();

    const listedToOwner = await world.listAs(world.ownerId, LIST_TERMINALS, { limit: 2 });
    const listedToMember = await world.listAs(world.member.id, LIST_TERMINALS, { limit: 1 });

    expect(listedToOwner).toHaveLength(2);
    expect(listedToMember).toHaveLength(1);
    expect([world.viewCardId, world.workCardId]).toContain(listedToMember[0]!.cardId);
  });

  it.each([[{ limit: 0 }], [{ limit: 501 }], [{ column: "archived" }], [{ situation: "stopped" }]])(
    "o filtro inválido %j é recusado como erro da ferramenta",
    async (filters) => {
      const world = await createExternalAssistantWorld();
      const { client } = await world.connectAs(world.ownerId);

      const refused = await client.callTool({ name: LIST_TERMINALS, arguments: filters });

      expect(refused.isError).toBe(true);
    },
  );
});

describe("vibehub_list_projects: os projetos que a pessoa alcança, com o que ela pode fazer em cada um", () => {
  it("o dono recebe os campos que já existiam e os novos, sem nada de credencial", async () => {
    const world = await createExternalAssistantWorld();

    const listedToOwner = await world.callAs(world.ownerId, LIST_PROJECTS);

    expect(listedToOwner).toEqual({
      canCreateCards: true,
      projects: [{
        id: world.projectId, name: "shop", repo: null, baseBranch: "dev", canWork: true, decider: null, defaultAccountSlug: null,
        position: 0, createdAt: expect.any(Number),
      }],
    });
  });

  it("o membro que só recebeu cards vê o projeto, sem poder criar card nele", async () => {
    const world = await createExternalAssistantWorld();
    const projectHiddenFromMember = await world.createProject("ledger");

    const listedToMember = await world.callAs(world.member.id, LIST_PROJECTS);
    const projectsByRoute = (await world.app.inject({ method: "GET", url: "/api/projects", headers: { cookie: world.member.cookie } })).json().projects as { id: string }[];

    expect(listedToMember.canCreateCards).toBe(false);
    expect(listedToMember.projects).toEqual([expect.objectContaining({ id: world.projectId, canWork: false })]);
    expect((listedToMember.projects as { id: string }[]).map((project) => project.id)).toEqual(projectsByRoute.map((project) => project.id));
    expect(projectsByRoute.map((project) => project.id)).not.toContain(projectHiddenFromMember);
  });

  it("o membro com o projeto compartilhado para trabalhar pode criar card, e quem decide os pedidos aparece pelo nome", async () => {
    const world = await createExternalAssistantWorld();
    await world.shareProject(world.projectId, world.member.id, "work");
    await world.app.inject({
      method: "PUT", url: `/api/projects/${world.projectId}/decider`, headers: { cookie: world.ownerCookie }, payload: { userId: world.member.id },
    });

    const listedToMember = await world.callAs(world.member.id, LIST_PROJECTS);

    expect(listedToMember.canCreateCards).toBe(true);
    expect(listedToMember.projects).toEqual([expect.objectContaining({ id: world.projectId, canWork: true, decider: "blake" })]);
  });
});
