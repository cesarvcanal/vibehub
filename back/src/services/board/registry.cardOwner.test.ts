import { describe, it, expect, onTestFinished, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-card-owner-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function loadModules(dataDir: string) {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return {
    registry: await import("./registry.js"), users: await import("../../auth/users.js"), access: await import("../../auth/access.js"),
  };
}

async function bootBackend(dataDir: string) {
  const modules = await loadModules(dataDir);
  const migration = await modules.registry.cardRegistry.migrateLegacyCardOwners();
  return { ...modules, migration };
}

async function createPeople(dataDir: string, usernames: string[], role: "owner" | "member" = "owner"): Promise<Record<string, string>> {
  const { users } = await loadModules(dataDir);
  const created = [];
  for (const username of usernames) created.push([username, (await users.createUser(username, "supersecret1", role)).id] as const);
  return Object.fromEntries(created);
}

const PROJECT = { id: "project-1", name: "Shop", baseBranch: "main", createdAt: 1 };
const CARD_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_CARD_ID = "22222222-2222-4222-8222-222222222222";
const REVIEWER_CARD_ID = "33333333-3333-4333-8333-333333333333";
const MIGRATION_MARK_FILE = "card-owner-migration.json";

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

function reviewOf(phase: string, roles: { reviewerUserId: string; authorUserId: string; mergerUserId: string; coauthorUserId?: string }) {
  return { id: `review-${phase}`, cardId: CARD_ID, reviewerCardId: REVIEWER_CARD_ID, projectId: PROJECT.id, phase, createdAt: 1, ...roles };
}

function writeFirstMessages(dataDir: string, cardId: string, senders: { kind: string; name: string; at: number }[]): void {
  mkdirSync(join(dataDir, "provenance"), { recursive: true });
  const lines = senders.map((sender) => JSON.stringify({ at: sender.at, key: "faça a tarefa", origin: { kind: sender.kind, name: sender.name } }));
  writeFileSync(join(dataDir, "provenance", `${cardId}.ndjson`), `${lines.join("\n")}\n`);
}

function readPersistedBoard(dataDir: string): { cards: Record<string, unknown>[]; shares: Record<string, unknown>[] } {
  return JSON.parse(readFileSync(join(dataDir, "board.json"), "utf8"));
}

async function cardSharesOf(registry: Awaited<ReturnType<typeof loadModules>>["registry"], cardIds: string[]) {
  const sharesByCard = await Promise.all(cardIds.map(async (cardId) => await registry.sharesForTarget("card", cardId)));
  return sharesByCard.flat().map(({ targetId, userId, level }) => ({ targetId, userId, level }));
}

const FAR_FUTURE = Date.now() + 86_400_000;

describe("dono dos cards anteriores ao campo", () => {
  it("o primeiro participante vira o dono, mesmo com outro ator depois", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["first", "last"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.last, participantUserIds: [people.first!, people.last!] })]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.first);
  });

  it("sem participantes, quem deu a última ordem vira o dono", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("sem participantes e sem ator, o card fica sem dono", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);

    const { registry } = await bootBackend(dataDir);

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

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.creator);
  });

  it("a primeira mensagem de um nome que hoje é de uma conta criada depois dela não dá o card a essa conta", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["recycled", "helper"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { participantUserIds: [people.helper!] })]);
    writeFirstMessages(dataDir, CARD_ID, [{ kind: "user", name: "recycled", at: 1 }]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.helper);
  });

  it("participante que não é mais usuário é pulado: o dono é o próximo que ainda existe", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["second"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: "user-removed", participantUserIds: ["user-removed", people.second!] })]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.second);
  });

  it("card em que só quem não é mais usuário deu ordem fica sem dono", async () => {
    const dataDir = createDataDir();
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: "user-removed", participantUserIds: ["user-removed"] })]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
  });

  it("o dono definido não muda quando outra pessoa passa a dar as ordens e o servidor reinicia", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor", "other"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    const firstBoot = await bootBackend(dataDir);
    await firstBoot.registry.stampCardActor(CARD_ID, people.other!);

    const secondBoot = await bootBackend(dataDir);

    expect((await secondBoot.registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("a migração grava só o dono no card: ator e participantes ficam como estavam", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["first", "last"]);
    const cardPeople = { actorUserId: people.last, participantUserIds: [people.first!, people.last!] };
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, cardPeople)]);

    await bootBackend(dataDir);

    expect(readPersistedBoard(dataDir).cards).toMatchObject([{ ...legacyCard(CARD_ID, cardPeople), ownerUserId: people.first }]);
  });
});

describe("membro nunca vira dono pela migração", () => {
  it("quem mandou a primeira mensagem é membro: o dono é o primeiro dono da instalação entre os candidatos", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["starter"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss, participantUserIds: [members.starter!, owners.boss!] })],
      [shareOf("card", CARD_ID, members.starter!, "work")],
    );
    writeFirstMessages(dataDir, CARD_ID, [{ kind: "user", name: "starter", at: FAR_FUTURE }, { kind: "owner", name: "boss", at: FAR_FUTURE + 1 }]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(owners.boss);
  });

  it("card em que só membros deram ordem fica sem dono, mesmo com o card compartilhado para trabalhar", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["worker"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: members.worker })], [shareOf("card", CARD_ID, members.worker!, "work")]);

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([{ targetId: CARD_ID, userId: members.worker, level: "work" }]);
  });

  it("o membro que trabalhava no card pelo projeto compartilhado continua trabalhando nele: ganha o card compartilhado", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["worker"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: members.worker })], [shareOf("project", PROJECT.id, members.worker!, "work")]);

    const { registry, users, access } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([{ targetId: CARD_ID, userId: members.worker, level: "work" }]);
    expect(await access.cardLevel((await users.findUser(members.worker!))!, CARD_ID)).toBe("work");
  });

  it("o membro que não trabalhava no card não ganha nada: projeto só para ler, sem compartilhamento, ou card em que nunca deu ordem", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["reader", "former", "bystander"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { participantUserIds: [members.reader!, members.former!] })],
      [shareOf("project", PROJECT.id, members.reader!, "view"), shareOf("project", PROJECT.id, members.bystander!, "work")],
    );

    const { registry } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([]);
  });

  it("o compartilhamento que o card já tinha não é trocado: quem só lia o card continua só lendo", async () => {
    const dataDir = createDataDir();
    const members = await createPeople(dataDir, ["reader"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: members.reader })],
      [shareOf("project", PROJECT.id, members.reader!, "work"), shareOf("card", CARD_ID, members.reader!, "view")],
    );

    const { registry } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([{ targetId: CARD_ID, userId: members.reader, level: "view" }]);
  });
});

describe("revisões em andamento na migração", () => {
  it("autor, coautor e quem mergeia, que trabalhavam no card pelo projeto compartilhado, ficam com o card compartilhado para trabalhar; o revisor, com o card dele", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author", "coauthor", "merger", "reviewer"], "member");
    const projectShares = Object.values(members).map((userId) => shareOf("project", PROJECT.id, userId, "work"));
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss }), legacyCard(REVIEWER_CARD_ID, { actorUserId: owners.boss })], projectShares);
    writeReviews(dataDir, [reviewOf("fixing", {
      reviewerUserId: members.reviewer!, authorUserId: members.author!, coauthorUserId: members.coauthor, mergerUserId: members.merger!,
    })]);

    const { registry } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID, REVIEWER_CARD_ID])).toEqual([
      { targetId: CARD_ID, userId: members.author, level: "work" },
      { targetId: CARD_ID, userId: members.coauthor, level: "work" },
      { targetId: CARD_ID, userId: members.merger, level: "work" },
      { targetId: REVIEWER_CARD_ID, userId: members.reviewer, level: "work" },
    ]);
  });

  it("quem não trabalhava no card não ganha nada: projeto só para ler, ou sem compartilhamento", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["reader", "outsider"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.reader!, "view")]);
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.reader!, mergerUserId: members.outsider! })]);

    const { registry } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([]);
  });

  it("revisão encerrada não gera compartilhamento", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.author!, "work")]);
    const closedRoles = { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! };
    writeReviews(dataDir, [reviewOf("merged", closedRoles), reviewOf("cancelled", closedRoles)]);

    const { registry } = await bootBackend(dataDir);

    expect(await cardSharesOf(registry, [CARD_ID])).toEqual([]);
  });
});

describe("a migração roda uma vez só", () => {
  it("a primeira subida migra e grava a marca; a seguinte não faz nada", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);

    const firstBoot = await bootBackend(dataDir);
    const secondBoot = await bootBackend(dataDir);

    expect([firstBoot.migration, secondBoot.migration]).toEqual(["migrated", "already-migrated"]);
    expect(existsSync(join(dataDir, MIGRATION_MARK_FILE))).toBe(true);
  });

  it("o card importado depois da migração fica sem dono: o membro que o recebe e dá ordem nele não vira dono no reinício", async () => {
    const dataDir = createDataDir();
    await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["member"], "member");
    const firstBoot = await bootBackend(dataDir);
    const project = await firstBoot.registry.createProject({ name: "Shop" });
    const imported = await firstBoot.registry.createCard({ projectId: project.id, title: "Importado" }, { column: "backlog" });
    await firstBoot.registry.shareWith({ kind: "card", targetId: imported.id, userId: members.member!, level: "work" });
    await firstBoot.registry.stampCardActor(imported.id, members.member!);

    const secondBoot = await bootBackend(dataDir);

    expect(imported.ownerUserId).toBeNull();
    expect((await secondBoot.registry.getCard(imported.id))?.ownerUserId).toBeNull();
  });

  it("o card gravado sem o campo por um servidor da versão anterior, depois da migração, fica sem dono em vez de passar pela regra", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    await bootBackend(dataDir);
    const cardOfPreviousVersion = { ...legacyCard(OTHER_CARD_ID, { actorUserId: people.actor }), createdAt: FAR_FUTURE };
    const boardFromPreviousVersion = { projects: [PROJECT], cards: [...readPersistedBoard(dataDir).cards, cardOfPreviousVersion] };
    writeFileSync(join(dataDir, "board.json"), JSON.stringify(boardFromPreviousVersion));

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(OTHER_CARD_ID))?.ownerUserId).toBeNull();
    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });

  it("o compartilhamento tirado ou rebaixado depois da migração não volta no reinício, mesmo com um card sem o campo no board", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["merger", "author"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss }), legacyCard(REVIEWER_CARD_ID, { actorUserId: owners.boss })],
      [shareOf("project", PROJECT.id, members.merger!, "work"), shareOf("project", PROJECT.id, members.author!, "work")],
    );
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: members.merger! })]);
    const firstBoot = await bootBackend(dataDir);
    await firstBoot.registry.unshare("card", CARD_ID, members.merger!);
    await firstBoot.registry.shareWith({ kind: "card", targetId: CARD_ID, userId: members.author!, level: "view" });
    const persisted = readPersistedBoard(dataDir);
    writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [PROJECT], ...persisted, cards: [...persisted.cards, legacyCard(OTHER_CARD_ID, {})] }));

    const secondBoot = await bootBackend(dataDir);

    expect(await cardSharesOf(secondBoot.registry, [CARD_ID])).toEqual([{ targetId: CARD_ID, userId: members.author, level: "view" }]);
  });

  it("revisão aberta depois da migração não gera compartilhamento ao reiniciar", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })], [shareOf("project", PROJECT.id, members.author!, "work")]);
    await bootBackend(dataDir);
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! })]);

    const secondBoot = await bootBackend(dataDir);

    expect(await cardSharesOf(secondBoot.registry, [CARD_ID])).toEqual([]);
  });

  it("registro de mensagens ilegível: o board continua abrindo, a migração fica pendente sem marca e roda na subida seguinte", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    const unreadableLog = join(dataDir, "provenance", `${CARD_ID}.ndjson`);
    mkdirSync(unreadableLog, { recursive: true });

    const failedBoot = await bootBackend(dataDir);
    const cardWhilePending = await failedBoot.registry.getCard(CARD_ID);
    rmSync(unreadableLog, { recursive: true });
    const nextBoot = await bootBackend(dataDir);

    expect(failedBoot.migration).toBe("failed");
    expect(cardWhilePending).toMatchObject({ id: CARD_ID, actorUserId: people.actor });
    expect(cardWhilePending).not.toHaveProperty("ownerUserId");
    expect(nextBoot.migration).toBe("migrated");
    expect((await nextBoot.registry.getCard(CARD_ID))?.ownerUserId).toBe(people.actor);
  });
});

describe("card sem dono", () => {
  it("passa a ser do dono da instalação que der a primeira ordem nele", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["late"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);
    const { registry } = await bootBackend(dataDir);

    await registry.stampCardActor(CARD_ID, people.late!);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(people.late);
  });

  it("não passa a ser do membro que dá uma ordem nele", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["member"], "member");
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, {})]);
    const { registry } = await bootBackend(dataDir);
    await registry.shareWith({ kind: "card", targetId: CARD_ID, userId: people.member!, level: "work" });

    await registry.stampCardActor(CARD_ID, people.member!);

    expect(await registry.getCard(CARD_ID)).toMatchObject({ actorUserId: people.member, ownerUserId: null });
  });
});

describe("board de antes da migração de volta no disco, com a marca presente", () => {
  it("os cards antigos passam de novo pela regra: o dono da instalação herda o dele e o membro continua trabalhando no que trabalhava", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["member"], "member");
    const boardBeforeMigration = [
      legacyCard(CARD_ID, { actorUserId: members.member, participantUserIds: [members.member!] }),
      legacyCard(OTHER_CARD_ID, { actorUserId: owners.boss }),
    ];
    const sharesBeforeMigration = [shareOf("project", PROJECT.id, members.member!, "work")];
    writeLegacyBoard(dataDir, boardBeforeMigration, sharesBeforeMigration);
    await bootBackend(dataDir);
    writeLegacyBoard(dataDir, boardBeforeMigration, sharesBeforeMigration);

    const { registry, access, users, migration } = await bootBackend(dataDir);

    expect(migration).toBe("migrated");
    expect((await registry.getCard(OTHER_CARD_ID))?.ownerUserId).toBe(owners.boss);
    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBeNull();
    expect(await access.cardLevel(await users.findUser(members.member!), CARD_ID)).toBe("work");
  });

  it("fica registrado no log de auditoria quantos cards antigos voltaram", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })]);
    await bootBackend(dataDir);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })]);
    const { registry } = await loadModules(dataDir);
    const { logger } = await import("../../utils/logger.js");
    const warn = vi.spyOn(logger, "warn");

    await registry.cardRegistry.migrateLegacyCardOwners();

    expect(warn).toHaveBeenCalledWith(
      { audit: true, action: "board.card_owner_migration_of_restored_board", cards: 1, shares: 0 },
      expect.stringContaining("cards from before the owner field were back in board.json"),
    );
  });

  it("o card sem o campo criado depois da marca fica sem dono, ao lado do antigo que passa pela regra", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss })]);
    await bootBackend(dataDir);
    const cardOfPreviousVersion = { ...legacyCard(OTHER_CARD_ID, { actorUserId: owners.boss }), createdAt: FAR_FUTURE };
    writeFileSync(
      join(dataDir, "board.json"),
      JSON.stringify({ projects: [PROJECT], cards: [legacyCard(CARD_ID, { actorUserId: owners.boss }), cardOfPreviousVersion] }),
    );

    const { registry } = await bootBackend(dataDir);

    expect((await registry.getCard(CARD_ID))?.ownerUserId).toBe(owners.boss);
    expect((await registry.getCard(OTHER_CARD_ID))?.ownerUserId).toBeNull();
  });
});

describe("migração pendente", () => {
  it("a ordem do dono da instalação num card ainda sem o campo não resolve o dono: fica para a migração, que mantém o membro trabalhando", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["member"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: members.member, participantUserIds: [members.member!] })],
      [shareOf("project", PROJECT.id, members.member!, "work")],
    );
    const unreadableLog = join(dataDir, "provenance", `${CARD_ID}.ndjson`);
    mkdirSync(unreadableLog, { recursive: true });
    const failedBoot = await bootBackend(dataDir);

    await failedBoot.registry.stampCardActor(CARD_ID, owners.boss!);
    const cardWhilePending = await failedBoot.registry.getCard(CARD_ID);
    rmSync(unreadableLog, { recursive: true });
    const nextBoot = await bootBackend(dataDir);

    expect(cardWhilePending).toMatchObject({ actorUserId: owners.boss });
    expect(cardWhilePending).not.toHaveProperty("ownerUserId");
    expect((await nextBoot.registry.getCard(CARD_ID))?.ownerUserId).toBe(owners.boss);
    expect(await cardSharesOf(nextBoot.registry, [CARD_ID])).toEqual([{ targetId: CARD_ID, userId: members.member, level: "work" }]);
  });
});

describe("marca da migração", () => {
  it("ilegível: a subida falha com uma mensagem que aponta o arquivo e diz o que fazer", async () => {
    const dataDir = createDataDir();
    const people = await createPeople(dataDir, ["actor"]);
    writeLegacyBoard(dataDir, [legacyCard(CARD_ID, { actorUserId: people.actor })]);
    writeFileSync(join(dataDir, MIGRATION_MARK_FILE), "{ not json");
    const { registry } = await loadModules(dataDir);

    const startup = registry.cardRegistry.migrateLegacyCardOwners();

    await expect(startup).rejects.toThrow(
      `the card owner migration mark is unreadable (${join(dataDir, MIGRATION_MARK_FILE)}): restore it from a backup, or delete it and start again ` +
        "(the migration then runs once more and only resolves cards that have no owner field)",
    );
  });

  it("apagada com o board já migrado: o compartilhamento de revisão tirado depois não volta na subida seguinte", async () => {
    const dataDir = createDataDir();
    const owners = await createPeople(dataDir, ["boss"]);
    const members = await createPeople(dataDir, ["author"], "member");
    writeLegacyBoard(
      dataDir, [legacyCard(CARD_ID, { actorUserId: owners.boss }), legacyCard(REVIEWER_CARD_ID, { actorUserId: owners.boss })],
      [shareOf("project", PROJECT.id, members.author!, "work")],
    );
    writeReviews(dataDir, [reviewOf("fixing", { reviewerUserId: owners.boss!, authorUserId: members.author!, mergerUserId: owners.boss! })]);
    const firstBoot = await bootBackend(dataDir);
    const sharesAfterMigration = await cardSharesOf(firstBoot.registry, [CARD_ID]);
    await firstBoot.registry.unshare("card", CARD_ID, members.author!);
    rmSync(join(dataDir, MIGRATION_MARK_FILE));

    const secondBoot = await bootBackend(dataDir);

    expect(sharesAfterMigration).toEqual([{ targetId: CARD_ID, userId: members.author, level: "work" }]);
    expect(await cardSharesOf(secondBoot.registry, [CARD_ID])).toEqual([]);
  });
});

describe("dono do card novo", () => {
  it("o card nasce com o dono que o servidor informa", async () => {
    const { registry } = await loadModules(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-creator" });

    expect(card.ownerUserId).toBe("user-creator");
    expect(card.actorUserId).toBeUndefined();
  });

  it.each([
    ["sem pessoa por trás", undefined],
    ["a partir de um card sem dono", { ownerUserId: null }],
  ])("o card criado %s nasce gravado como sem dono", async (_origin, server) => {
    const dataDir = createDataDir();
    const { registry } = await loadModules(dataDir);
    const project = await registry.createProject({ name: "Shop" });

    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, server);

    expect(card.ownerUserId).toBeNull();
    expect(readPersistedBoard(dataDir).cards).toEqual([expect.objectContaining({ id: card.id, ownerUserId: null })]);
  });

  it("o card do revisor nasce com o revisor como dono, não com o dono do card revisado", async () => {
    const { registry } = await loadModules(createDataDir());
    const project = await registry.createProject({ name: "Shop" });
    const authorCard = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: "user-author" });

    const reviewerCard = await registry.createReviewerCard({
      authorCard, reviewerUserId: "user-reviewer", reviewerAccountSlug: undefined, prBranch: "card/tarefa", title: "Revisão",
    });

    expect(reviewerCard.ownerUserId).toBe("user-reviewer");
  });

  it("o card de análise de PR nasce com quem pediu a análise como dono", async () => {
    const { registry } = await loadModules(createDataDir());
    const project = await registry.createProject({ name: "Shop" });

    const analysisCard = await registry.createAnalysisCard({
      projectId: project.id, accountSlug: undefined, prBranch: "feature/x", title: "Análise", ownerUserId: "user-requester",
    });

    expect(analysisCard.ownerUserId).toBe("user-requester");
  });
});
