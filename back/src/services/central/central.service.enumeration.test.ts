import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bootBoardServer } from "../../testkit/boardServer.fixture.js";
import type { Card } from "../board/registry.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DAY_MS = 24 * 60 * 60_000;
const LONG_AGO = 1_000;
const A_YEAR_LATER = LONG_AGO + 365 * DAY_MS;
const SILENT_SINCE_LONG_AGO = {
  createdAt: LONG_AGO, updatedAt: LONG_AGO, openedAt: LONG_AGO, statusAt: LONG_AGO, humanActiveAt: LONG_AGO, activityAt: LONG_AGO,
};

async function createBoardWithCentralAndWorkCard() {
  const server = await bootBoardServer();
  const registry = await import("../board/registry.js");
  const users = await import("../../auth/users.js");
  const projectId = await server.createProject("shop");
  const alex = await server.addMember("alex");
  await server.shareProject(projectId, alex.id, "work");
  const { card: central } = await registry.cardRegistry.ensureCentralCard({ projectId, userId: alex.id });
  const workCard = await registry.createCard({ projectId, title: "work" }, {}, { ownerUserId: alex.id });
  const personById = async (userId: string) => (await users.findUser(userId))!;
  const bothAs = (state: Partial<Card>): Card[] => [{ ...central, ...state }, { ...workCard, ...state }];
  return { server, registry, projectId, alex, central, workCard, personById, bothAs };
}

const idsOf = (cards: ReadonlyArray<{ id: string }>) => cards.map((card) => card.id);

describe("as rotinas que escolhem cards para limpar: a central e um card de trabalho no mesmo estado, só o card é escolhido", () => {
  it("a hibernação por ociosidade (cardsToHibernate) deixa a central acordada", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { cardsToHibernate } = await import("../board/workspace.js");
    const openAndSilent = board.bothAs({ ...SILENT_SINCE_LONG_AGO, status: "waiting", hibernatedAt: undefined, pausedAt: undefined });
    expect(idsOf(cardsToHibernate(openAndSilent, A_YEAR_LATER, 60_000))).toEqual([board.workCard.id]);
  });

  it("a hibernação de card concluído (cardsToHibernate, coluna done) deixa a central acordada", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { cardsToHibernate } = await import("../board/workspace.js");
    const concludedAndSilent = board.bothAs({ ...SILENT_SINCE_LONG_AGO, column: "done" });
    expect(idsOf(cardsToHibernate(concludedAndSilent, A_YEAR_LATER, 0))).toEqual([board.workCard.id]);
  });

  it("a limpeza de pasta de card parado (selectIdleCards) não escolhe a central", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { idleCleanupService } = await import("../board/idleCleanup.service.js");
    const sleepingAndSilent = board.bothAs({ ...SILENT_SINCE_LONG_AGO, column: "waiting", hibernatedAt: LONG_AGO });
    expect(idsOf(idleCleanupService.selectIdleCards(sleepingAndSilent, A_YEAR_LATER))).toEqual([board.workCard.id]);
  });

  it("a exclusão de card concluído há muito tempo (expiredDoneCards) não escolhe a central", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { expiredDoneCards } = await import("../board/retention.js");
    const concludedLongAgo = board.bothAs({ ...SILENT_SINCE_LONG_AGO, column: "done", doneAt: LONG_AGO });
    expect(idsOf(expiredDoneCards(concludedLongAgo, { now: A_YEAR_LATER, retentionDays: 1 }))).toEqual([board.workCard.id]);
  });

  it("a varredura de arquivos sem dono (liveCardArtifacts) conta a pasta da central como viva", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { liveCardArtifacts } = await import("../board/purge.js");
    const live = await liveCardArtifacts();
    expect([...live.ids].sort()).toEqual([board.central.id, board.workCard.id].sort());
    expect(live.slugs.has(board.central.worktreeSlug)).toBe(true);
  });
});

describe("as rotinas que listam cards: a central fica fora, o card de trabalho aparece", () => {
  it.each([
    ["a lista de conversas do projeto, para a pessoa da central", "/api/projects/:project/cards", "alex"],
    ["a lista de conversas do projeto, para o dono da instalação", "/api/projects/:project/cards", "owner"],
    ["a lista de todos os cards, para a pessoa da central", "/api/cards", "alex"],
    ["a lista de todos os cards, para o dono da instalação", "/api/cards", "owner"],
  ] as const)("%s", async (_listing, urlPattern, reader) => {
    const board = await createBoardWithCentralAndWorkCard();
    const listing = await board.server.app.inject({
      method: "GET", url: urlPattern.replace(":project", board.projectId),
      headers: { cookie: reader === "owner" ? board.server.ownerCookie : board.alex.cookie },
    });
    expect(idsOf(listing.json().cards as Card[])).toEqual([board.workCard.id]);
  });

  it("os terminais que um card enxerga dos outros (listTerminals)", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const { listTerminals } = await import("../maestro/maestro.js");
    expect((await listTerminals(board.projectId)).map((terminal) => terminal.cardId)).toEqual([board.workCard.id]);
    expect((await listTerminals()).map((terminal) => terminal.cardId)).toEqual([board.workCard.id]);
  });

  it("os projetos que um membro alcança (visibleProjects): o card dele mantém o projeto à vista, a central de um projeto que ele perdeu não", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const access = await import("../../auth/access.js");
    const lostProjectId = await board.server.createProject("blog");
    await board.registry.cardRegistry.ensureCentralCard({ projectId: lostProjectId, userId: board.alex.id });
    await board.registry.unshare("project", board.projectId, board.alex.id);
    const alex = await board.personById(board.alex.id);
    expect(idsOf(await access.visibleProjects(alex, await board.registry.listProjects()))).toEqual([board.projectId]);
  });
});

describe("as rotinas do cadastro que contam ou levam cards", () => {
  it("remover uma conta Claude (removeAccount): o card de trabalho nela impede, a central nela não", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const account = await board.registry.createAccount({ name: "spare" });
    await board.registry.cardRegistry.ensureCentralCard({ projectId: board.projectId, userId: board.alex.id, accountSlug: account.slug });
    await board.registry.updateCard(board.workCard.id, { accountSlug: account.slug });
    await expect(board.registry.removeAccount(account.slug)).rejects.toThrow(/in use by 1 card\(s\)/);

    await board.registry.updateCard(board.workCard.id, { accountSlug: null });
    await board.registry.removeAccount(account.slug);

    expect((await board.registry.getCard(board.central.id))?.accountSlug).toBeUndefined();
    expect((await board.registry.listAccounts()).map((listed) => listed.slug)).not.toContain(account.slug);
  });

  it("excluir o projeto (removeProject) leva a central junto com o card de trabalho", async () => {
    const board = await createBoardWithCentralAndWorkCard();
    const removed = await board.registry.removeProject(board.projectId);
    expect(idsOf(removed.cards).sort()).toEqual([board.central.id, board.workCard.id].sort());
    expect(await board.registry.listAllCards()).toEqual([]);
  });
});

const BACK_SOURCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CARD_ENUMERATION = /\b(?:listAllCards|listCards)\(|\bdoc\.cards\.(?:filter|flatMap|some|every|map)\(|\bof doc\.cards\b/g;
const ENUMERATION_DEFINITION = /^export async function (?:listAllCards|listCards)\(/gm;

const ENUMERATIONS_SEEN_WHEN_THIS_TEST_WAS_WRITTEN: Record<string, number> = {
  "auth/access.ts": 1,
  "mcp/tools.ts": 1,
  "routes/board.ts": 3,
  "routes/preview.ts": 1,
  "services/accounts/accountLogin.service.ts": 1,
  "services/board/idleCleanup.service.ts": 1,
  "services/board/purge.ts": 1,
  "services/board/registry.ts": 10,
  "services/board/retention.ts": 1,
  "services/board/status.ts": 1,
  "services/board/workspace.ts": 6,
  "services/events/cardEvents.ts": 1,
  "services/import/import.ts": 1,
  "services/maestro/deliver.ts": 1,
  "services/maestro/maestro.ts": 1,
  "services/platformFailures/investigation.ts": 1,
  "services/review/analysis.ts": 2,
  "services/review/orchestrator.ts": 2,
  "services/sdk/pendingQuestion.ts": 1,
  "services/waits/waits.ts": 2,
};

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testkit" ? [] : listSourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function countCardEnumerations(source: string): number {
  return (source.match(CARD_ENUMERATION)?.length ?? 0) - (source.match(ENUMERATION_DEFINITION)?.length ?? 0);
}

describe("aviso de ponto novo: este teste não prova nada sobre a central, só pede um caso de comportamento acima", () => {
  it("nenhum arquivo do back passou a enumerar cards, ou ganhou uma enumeração a mais, desde que os casos acima foram escritos", () => {
    const enumerationsNow = Object.fromEntries(
      listSourceFiles(BACK_SOURCE_DIR)
        .map((path) => [relative(BACK_SOURCE_DIR, path).split(sep).join("/"), countCardEnumerations(readFileSync(path, "utf8"))] as const)
        .filter(([, enumerations]) => enumerations > 0),
    );
    expect(
      enumerationsNow,
      "enumeração nova de cards: escreva acima o caso que mostra o que ela faz com a central e só então atualize a contagem",
    ).toEqual(ENUMERATIONS_SEEN_WHEN_THIS_TEST_WAS_WRITTEN);
  });
});
