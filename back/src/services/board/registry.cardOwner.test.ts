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

async function createPeople(dataDir: string, usernames: string[], role: "owner" | "member" = "owner"): Promise<Record<string, string>> {
  const { users } = await loadBackend(dataDir);
  const created = [];
  for (const username of usernames) created.push([username, (await users.createUser(username, "supersecret1", role)).id] as const);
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

interface LegacyShare {
  kind: "card" | "project";
  targetId: string;
  userId: string;
  level: "work" | "view";
  createdAt: number;
}

function writeLegacyBoard(dataDir: string, cards: ReturnType<typeof legacyCard>[], shares: LegacyShare[] = []): void {
  writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [PROJECT], cards, shares }));
}

function shareOf(kind: "card" | "project", targetId: string, userId: string, level: "work" | "view"): LegacyShare {
  return { kind, targetId, userId, level, createdAt: 1 };
}

function writeReviews(dataDir: string, reviews: Record<string, unknown>[]): void {
  writeFileSync(join(dataDir, "reviews.json"), JSON.stringify({ reviews }));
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

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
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

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
  });

  it("o card sem dono passa a ser do dono da instalação que der a primeira ordem nele", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["late"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);
    const { registry } = await loadBackend(dataDir);

    await registry.stampCardActor(CARD_ID, people.late!);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.late);
  });

  it("o card sem dono não passa a ser do membro que dá uma ordem nele", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["member"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);
    const { registry } = await loadBackend(dataDir);
    await registry.shareWith({ kind: "card", targetId: CARD_ID, userId: people.member!, level: "work" });

    await registry.stampCardActor(CARD_ID, people.member!);

    expect(await registry.getCard(CARD_ID)).toMatchObject({ actorUserId: people.member, ownerUserId: null });
  });

  it("o card que ficou sem dono na migração não ganha dono depois, quando um membro que deu ordem nele recebe o card", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["member"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.member })]);
    const firstBoot = await loadBackend(dataDir);
    await firstBoot.registry.shareWith({ kind: "card", targetId: CARD_ID, userId: people.member!, level: "work" });

    const secondBoot = await loadBackend(dataDir);

    expect((await secondBoot.registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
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

describe("membro como candidato a dono do card antigo", () => {
  it("quem mandou a primeira mensagem e não tem mais o card compartilhado não vira dono: vale o próximo candidato", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["former"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss, participantUserIds: [members.former!, owners.boss!] })]);
    writeFirstMessages(dataDir, CARD_ID, [{ kind: "user", name: "former", at: FAR_FUTURE }, { kind: "owner", name: "boss", at: FAR_FUTURE + 1 }]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(owners.boss);
  });

  it("com o card compartilhado só para ler não vira dono, e sem outro candidato o card fica sem dono", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["reader"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: members.reader, participantUserIds: [members.reader!] })],
      [shareOf("card", CARD_ID, members.reader!, "view"), shareOf("project", PROJECT.id, members.reader!, "view")],
    );

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
  });

  it("com o card de outro projeto ou outro card compartilhado para trabalhar não vira dono deste", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["elsewhere"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: members.elsewhere }), legacyCard(OTHER_CARD_ID, {})],
      [shareOf("card", OTHER_CARD_ID, members.elsewhere!, "work"), shareOf("project", "project-2", members.elsewhere!, "work")],
    );

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
  });

  it("com o card compartilhado para trabalhar vira dono", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["worker"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: members.worker })], [shareOf("card", CARD_ID, members.worker!, "work")]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(members.worker);
  });

  it("com o projeto do card compartilhado para trabalhar vira dono do card em que deu a ordem", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["worker"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: members.worker })], [shareOf("project", PROJECT.id, members.worker!, "work")]);

    const { registry } = await loadBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(members.worker);
  });
});

describe("revisões em andamento na migração", () => {
  const REVIEWER_CARD_ID = "33333333-3333-4333-8333-333333333333";

  function reviewOf(phase: string, roles: { reviewerUserId: string; authorUserId: string; mergerUserId: string; coauthorUserId?: string }) {
    return { id: `review-${phase}`, cardId: CARD_ID, reviewerCardId: REVIEWER_CARD_ID, projectId: PROJECT.id, phase, createdAt: 1, ...roles };
  }

  async function sharesAfterMigration(dataDir: string) {
    const { registry } = await loadBackend(dataDir);
    const shares = [...(await registry.sharesForTarget("project", PROJECT.id)), ...(await registry.sharesForTarget("card", CARD_ID)), ...(await registry.sharesForTarget("card", REVIEWER_CARD_ID))];
    return shares.map(({ kind, targetId, userId, level }) => ({ kind, targetId, userId, level }));
  }

  it("autor, coautor e quem mergeia, que trabalhavam no card pelo projeto compartilhado, ficam com o card compartilhado para trabalhar; o revisor, com o card dele", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author", "coauthor", "merger", "reviewer"], "member");
    const projectShares = Object.values(members).map((userId) => shareOf("project", PROJECT.id, userId, "work"));
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss }), legacyCard(REVIEWER_CARD_ID, { actorUserId: owners.boss })], projectShares);
    writeReviews(dataDir, [reviewOf("fixing", {
      reviewerUserId: members.reviewer!, authorUserId: members.author!, coauthorUserId: members.coauthor, mergerUserId: members.merger!,
    })]);

    const cardShares = (await sharesAfterMigration(dataDir)).filter((share) => share.kind === "card");

    expect(cardShares).toEqual([
      { kind: "card", targetId: CARD_ID, userId: members.author, level: "work" },
      { kind: "card", targetId: CARD_ID, userId: members.coauthor, level: "work" },
      { kind: "card", targetId: CARD_ID, userId: members.merger, level: "work" },
      { kind: "card", targetId: REVIEWER_CARD_ID, userId: members.reviewer, level: "work" },
    ]);
  });

  it("quem tinha o card só para ler, com o projeto para trabalhar, passa a ter o card para trabalhar, sem compartilhamento repetido", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })],
      [shareOf("project", PROJECT.id, members.author!, "work"), shareOf("card", CARD_ID, members.author!, "view")],
    );
    writeReviews(dataDir, [reviewOf("reviewing", { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! })]);

    const cardShares = (await sharesAfterMigration(dataDir)).filter((share) => share.kind === "card");

    expect(cardShares).toEqual([{ kind: "card", targetId: CARD_ID, userId: members.author, level: "work" }]);
  });

  it("quem não trabalhava no card não ganha nada: projeto só para ler, ou sem compartilhamento", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["reader", "outsider"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.reader!, "view")]);
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.reader!, mergerUserId: members.outsider! })]);

    expect((await sharesAfterMigration(dataDir)).filter((share) => share.kind === "card")).toEqual([]);
  });

  it("revisão encerrada não gera compartilhamento", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.author!, "work")]);
    const closedRoles = { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! };
    writeReviews(dataDir, [reviewOf("merged", closedRoles), reviewOf("cancelled", closedRoles)]);

    expect((await sharesAfterMigration(dataDir)).filter((share) => share.kind === "card")).toEqual([]);
  });

  it("depois da migração, uma revisão nova não gera compartilhamento ao reiniciar o servidor", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.author!, "work")]);
    const firstBoot = await loadBackend(dataDir);
    await firstBoot.registry.updateCard(CARD_ID, { title: "migrado" });
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! })]);

    expect((await sharesAfterMigration(dataDir)).filter((share) => share.kind === "card")).toEqual([]);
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
