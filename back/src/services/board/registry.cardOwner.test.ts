import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-card-owner-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function loadBackend(dataDir: string) {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return { registry: await import("./registry.js"), users: await import("../../auth/users.js") };
}

async function createPeople(dataDir: string, usernames: string[]): Promise<Record<string, string>> {
  const { users } = await loadBackend(dataDir);
  const created = [];
  for (const username of usernames) created.push([username, (await users.createUser(username, "supersecret1", "member")).id] as const);
  return Object.fromEntries(created);
}

const PROJECT = { id: "project-1", name: "Shop", baseBranch: "main", createdAt: 1 };
const CARD_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_CARD_ID = "22222222-2222-4222-8222-222222222222";

function legacyCard(id: string, people: { actorUserId?: string; participantUserIds?: string[] }) {
  return {
    id, projectId: PROJECT.id, title: id, column: "backlog", position: 0, base: "main",
    tmuxSession: `vh-${id}`, worktreeSlug: id, status: null, createdAt: 1, updatedAt: 1, ...people,
  };
}

function writeLegacyBoard(dataDir: string, cards: ReturnType<typeof legacyCard>[]): void {
  writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [PROJECT], cards }));
}

function writeFirstMessages(dataDir: string, cardId: string, senders: { kind: string; name: string; at: number }[]): void {
  mkdirSync(join(dataDir, "provenance"), { recursive: true });
  const lines = senders.map((sender) => JSON.stringify({ at: sender.at, key: "faça a tarefa", origin: { kind: sender.kind, name: sender.name } }));
  writeFileSync(join(dataDir, "provenance", `${cardId}.ndjson`), `${lines.join("\n")}\n`);
}

function readPersistedCards(dataDir: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(join(dataDir, "board.json"), "utf8")).cards;
}

const FAR_FUTURE = Date.now() + 86_400_000;

describe("dono dos cards anteriores ao campo", () => {
  it("o primeiro participante vira o dono, mesmo com outro ator depois", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["first", "last"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.last, participantUserIds: [people.first!, people.last!] })]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.first);
  });

  it("sem participantes, quem deu a última ordem vira o dono", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("sem participantes e sem ator, o card fica sem dono", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);

    const { registry } = await loadBackend(dataDir);

    expect(await registry.getCard(CARD_ID)).not.toHaveProperty("ownerUserId");
  });

  it("quem mandou a primeira mensagem ao card vale mais que a lista de participantes, que começou depois", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["creator", "helper"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.helper, participantUserIds: [people.helper!] })]);
    writeFirstMessages(dataDir, CARD_ID, [
      { kind: "agent", name: "outro card", at: FAR_FUTURE },
      { kind: "user", name: "creator", at: FAR_FUTURE + 1 },
      { kind: "user", name: "helper", at: FAR_FUTURE + 2 },
    ]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.creator);
  });

  it("a primeira mensagem de um nome que hoje é de uma conta criada depois dela não dá o card a essa conta", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["recycled", "helper"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { participantUserIds: [people.helper!] })]);
    writeFirstMessages(dataDir, CARD_ID, [{ kind: "user", name: "recycled", at: 1 }]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.helper);
  });

  it("participante que não é mais usuário é pulado: o dono é o próximo que ainda existe", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["second"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: "user-removed", participantUserIds: ["user-removed", people.second!] })]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.second);
  });

  it("card em que só quem não é mais usuário deu ordem fica sem dono", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: "user-removed", participantUserIds: ["user-removed"] })]);

    const { registry } = await loadBackend(dataDir);

    expect(await registry.getCard(CARD_ID)).not.toHaveProperty("ownerUserId");
  });

  it("o card sem dono passa a ser de quem der a primeira ordem nele", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["late"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);
    const { registry } = await loadBackend(dataDir);

    await registry.stampCardActor(CARD_ID, people.late!);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.late);
  });

  it("o dono definido não muda quando outra pessoa passa a dar as ordens e o servidor reinicia", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor", "other"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    const firstBoot = await loadBackend(dataDir);
    await firstBoot.registry.stampCardActor(CARD_ID, people.other!);

    const secondBoot = await loadBackend(dataDir);

    expect((await secondBoot.registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("card gravado sem o campo por um servidor da versão anterior, depois da migração, ganha o dono pela mesma regra", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    const { registry } = await loadBackend(dataDir);
    await registry.updateCard(CARD_ID, { title: "migrado" });
    const boardFromPreviousVersion = { projects: [PROJECT], cards: [...readPersistedCards(dataDir), legacyCard(OTHER_CARD_ID, { actorUserId: people.actor })] };
    writeFileSync(join(dataDir, "board.json"), JSON.stringify(boardFromPreviousVersion));

    await registry.updateCard(CARD_ID, { title: "depois do outro servidor" });

    expect((await registry.getCard(OTHER_CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("a migração grava só o dono: ator e participantes ficam como estavam", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["first", "last"]);
    const cardPeople = { actorUserId: people.last, participantUserIds: [people.first!, people.last!] };
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, cardPeople), legacyCard(OTHER_CARD_ID, {})]);
    const { registry } = await loadBackend(dataDir);
    await registry.updateCard(OTHER_CARD_ID, { title: "renomeado" });

    const [migrated] = readPersistedCards(dataDir);

    expect(migrated).toMatchObject({ ...legacyCard(CARD_ID, cardPeople), ownerUserId: people.first, updatedAt: 1 });
  });
});

describe("dono do card novo", () => {
  it("o card nasce com o dono que o servidor informa", async () => {
    const { registry } = await loadBackend(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-creator" });

    expect(card.ownerUserId).toBe("user-creator");
    expect(card.actorUserId).toBeUndefined();
  });

  it("o card criado sem pessoa por trás nasce sem dono", async () => {
    const { registry } = await loadBackend(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" });

    expect(card).not.toHaveProperty("ownerUserId");
  });

  it("o card do revisor nasce com o revisor como dono, não com o dono do card revisado", async () => {
    const { registry } = await loadBackend(createDataDir());
    const project = await registry.createProject({ name: "Shop" });
    const authorCard = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-author" });

    const reviewerCard = await registry.createReviewerCard({
      authorCard, reviewerUserId: "user-reviewer", reviewerAccountSlug: undefined, prBranch: "card/tarefa", title: "Revisão",
    });

    expect(reviewerCard.ownerUserId).toBe("user-reviewer");
  });

  it("o card de análise de PR nasce com quem pediu a análise como dono", async () => {
    const { registry } = await loadBackend(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const analysisCard = await registry.createAnalysisCard({
      projectId: project.id, accountSlug: undefined, prBranch: "feature/x", title: "Análise", ownerUserId: "user-requester",
    });

    expect(analysisCard.ownerUserId).toBe("user-requester");
  });
});
