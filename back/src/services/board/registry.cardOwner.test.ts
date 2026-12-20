import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-card-owner-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function loadRegistry(dataDir: string) {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return await import("./registry.js");
}

const PROJECT = { id: "project-1", name: "Shop", baseBranch: "main", createdAt: 1 };

function legacyCard(id: string, people: { actorUserId?: string; participantUserIds?: string[] }) {
  return {
    id, projectId: PROJECT.id, title: id, column: "backlog", position: 0, base: "main",
    tmuxSession: `vh-${id}`, worktreeSlug: id, status: null, createdAt: 1, updatedAt: 1, ...people,
  };
}

function writeLegacyBoard(dataDir: string, cards: ReturnType<typeof legacyCard>[]): void {
  writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [PROJECT], cards }));
}

function readPersistedCards(dataDir: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(join(dataDir, "board.json"), "utf8")).cards;
}

describe("dono dos cards anteriores ao campo", () => {
  it.each([
    {
      caso: "o primeiro participante vira o dono, mesmo com outro ator depois",
      people: { actorUserId: "user-last", participantUserIds: ["user-first", "user-last"] },
      ownerUserId: "user-first",
    },
    { caso: "sem participantes, quem deu a última ordem vira o dono", people: { actorUserId: "user-actor" }, ownerUserId: "user-actor" },
    { caso: "sem participantes e sem ator, o card fica sem dono", people: {}, ownerUserId: null },
  ])("$caso", async ({ people, ownerUserId }) => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard("card-1", people)]);
    const registry = await loadRegistry(dataDir);

    expect((await registry.getCard("card-1"))?.ownerUserId).toBe(ownerUserId);
  });

  it("o card que ficou sem dono continua sem dono depois que alguém dá uma ordem nele e o servidor reinicia", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard("card-orphan", {})]);
    const firstBoot = await loadRegistry(dataDir);
    await firstBoot.stampCardActor("card-orphan", "user-late");

    const secondBoot = await loadRegistry(dataDir);

    expect(await secondBoot.getCard("card-orphan")).toMatchObject({ ownerUserId: null, actorUserId: "user-late" });
  });

  it("o dono definido não muda quando outra pessoa passa a dar as ordens e o servidor reinicia", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard("card-1", { actorUserId: "user-actor" })]);
    const firstBoot = await loadRegistry(dataDir);
    await firstBoot.stampCardActor("card-1", "user-other");

    const secondBoot = await loadRegistry(dataDir);

    expect((await secondBoot.getCard("card-1"))?.ownerUserId).toBe("user-actor");
  });

  it("a migração grava só o dono: ator e participantes ficam como estavam", async () => {
    const dataDir = createDataDir();
    const people = { actorUserId: "user-last", participantUserIds: ["user-first", "user-last"] };
    writeLegacyBoard(dataDir, [legacyCard("card-1", people), legacyCard("card-2", {})]);
    const registry = await loadRegistry(dataDir);
    await registry.updateCard("card-2", { title: "renomeado" });

    const [migrated] = readPersistedCards(dataDir);

    expect(migrated).toMatchObject({ ...legacyCard("card-1", people), ownerUserId: "user-first", updatedAt: 1 });
  });
});

describe("dono do card novo", () => {
  it("o card nasce com o dono que o servidor informa", async () => {
    const registry = await loadRegistry(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-creator" });

    expect(card.ownerUserId).toBe("user-creator");
    expect(card.actorUserId).toBeUndefined();
  });

  it("o card criado sem pessoa por trás nasce sem dono", async () => {
    const registry = await loadRegistry(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" });

    expect(card.ownerUserId).toBeNull();
  });

  it("o card do revisor nasce com o dono do card revisado", async () => {
    const registry = await loadRegistry(createDataDir());
    const project = await registry.createProject({ name: "Shop" });
    const authorCard = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-creator" });

    const reviewerCard = await registry.createReviewerCard({
      authorCard, reviewerAccountSlug: undefined, prBranch: "card/tarefa", title: "Revisão",
    });

    expect(reviewerCard.ownerUserId).toBe("user-creator");
  });

  it("o card de análise de PR nasce com quem pediu a análise como dono", async () => {
    const registry = await loadRegistry(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const analysisCard = await registry.createAnalysisCard({
      projectId: project.id, accountSlug: undefined, prBranch: "feature/x", title: "Análise", ownerUserId: "user-requester",
    });

    expect(analysisCard.ownerUserId).toBe("user-requester");
  });
});
