import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PERSON_ID = "person-1";
const OTHER_PERSON_ID = "person-2";

async function createBoard() {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-central-registry-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  const registry = await import("./registry.js");
  const project = await registry.createProject({ name: "shop" });
  const readPersistedCards = () =>
    (JSON.parse(readFileSync(join(dataDir, "board.json"), "utf8")) as { cards: Array<{ id: string; central?: boolean }> }).cards;
  return { registry, project, readPersistedCards };
}

async function createBoardWithCentral() {
  const board = await createBoard();
  const { card: central } = await board.registry.cardRegistry.ensureCentralCard({ projectId: board.project.id, userId: PERSON_ID });
  return { ...board, central };
}

describe("a central do projeto no registro de cards", () => {
  it("duas chamadas em paralelo para a mesma pessoa e o mesmo projeto criam uma central só", async () => {
    const { registry, project, readPersistedCards } = await createBoard();
    const ensured = await Promise.all([
      registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: PERSON_ID }),
      registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: PERSON_ID }),
    ]);
    expect(ensured[0].card.id).toBe(ensured[1].card.id);
    expect(ensured.map((outcome) => outcome.created).sort()).toEqual([false, true]);
    expect(readPersistedCards().filter((card) => card.central === true)).toHaveLength(1);
  });

  it("a central nasce da pessoa, marcada como central, e uma chamada depois devolve a mesma", async () => {
    const { registry, project, central } = await createBoardWithCentral();
    expect(central).toMatchObject({ central: true, ownerUserId: PERSON_ID, projectId: project.id });
    expect(registry.cardRegistry.isCentralCard(central)).toBe(true);
    const again = await registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: PERSON_ID });
    expect(again).toMatchObject({ created: false, card: { id: central.id } });
  });

  it("cada pessoa tem a sua central no projeto, e cada projeto tem a sua central da pessoa", async () => {
    const { registry, project, central } = await createBoardWithCentral();
    const otherProject = await registry.createProject({ name: "warehouse" });
    const ofOtherPerson = await registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: OTHER_PERSON_ID });
    const inOtherProject = await registry.cardRegistry.ensureCentralCard({ projectId: otherProject.id, userId: PERSON_ID });
    expect(new Set([central.id, ofOtherPerson.card.id, inOtherProject.card.id]).size).toBe(3);
    expect(ofOtherPerson.card.ownerUserId).toBe(OTHER_PERSON_ID);
  });

  it("recusa central sem pessoa e em projeto que não existe", async () => {
    const { registry, project } = await createBoard();
    await expect(registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: "" })).rejects.toThrow(/user is required/);
    await expect(registry.cardRegistry.ensureCentralCard({ projectId: "missing", userId: PERSON_ID })).rejects.toThrow(/project not found/);
  });

  it("um card comum não é central, e nenhuma edição o transforma em central", async () => {
    const { registry, project } = await createBoard();
    const workCard = await registry.createCard({ projectId: project.id, title: "work" });
    const edited = await registry.updateCard(workCard.id, { central: true } as never);
    expect(registry.cardRegistry.isCentralCard(edited)).toBe(false);
  });

  it.each([
    ["mudar de coluna", { column: "done" as const }],
    ["mudar de posição", { position: 0 }],
  ])("recusa %s na central e deixa a coluna como estava", async (_change, patch) => {
    const { registry, central } = await createBoardWithCentral();
    await expect(registry.updateCard(central.id, patch)).rejects.toThrow(/project central cannot be moved/);
    expect((await registry.getCard(central.id))?.column).toBe("backlog");
  });

  it("a central aceita renomear e trocar de modelo, que não mexem na coluna", async () => {
    const { registry, central } = await createBoardWithCentral();
    const edited = await registry.updateCard(central.id, { title: "Coordination", model: "sonnet" });
    expect(edited).toMatchObject({ title: "Coordination", model: "sonnet", central: true });
  });

  it("recusa pausar a central, mesmo com sessão aberta", async () => {
    const { registry, central } = await createBoardWithCentral();
    await registry.applyOpenTerminal(central.id);
    await expect(registry.pauseCard(central.id)).rejects.toThrow(/project central cannot be paused/);
    expect((await registry.getCard(central.id))?.pausedAt).toBeFalsy();
  });

  it("recusa hibernar a central, mesmo com sessão aberta e ociosa", async () => {
    const { registry, central } = await createBoardWithCentral();
    await registry.applyOpenTerminal(central.id);
    await expect(registry.hibernateCard(central.id)).rejects.toThrow(/project central cannot be hibernated/);
    expect((await registry.getCard(central.id))?.hibernatedAt).toBeFalsy();
  });

  it("recusa compartilhar a central e não grava o compartilhamento", async () => {
    const { registry, central } = await createBoardWithCentral();
    await expect(registry.shareWith({ kind: "card", targetId: central.id, userId: OTHER_PERSON_ID })).rejects.toThrow(
      /project central cannot be shared/,
    );
    expect(await registry.sharesForTarget("card", central.id)).toEqual([]);
  });

  it.each([0, 1, 2])(
    "soltar um card na posição %i da coluna põe o card nessa posição entre os que a lista mostra, com a central na mesma coluna",
    async (droppedAt) => {
      const { registry, project } = await createBoard();
      const first = await registry.createCard({ projectId: project.id, title: "first" });
      const second = await registry.createCard({ projectId: project.id, title: "second" });
      const moved = await registry.createCard({ projectId: project.id, title: "moved" });
      const listedTitles = async () =>
        (await registry.listCards(project.id))
          .filter((card) => !registry.cardRegistry.isCentralCard(card) && card.column === "backlog")
          .sort((earlier, later) => earlier.position - later.position)
          .map((card) => card.title);
      await registry.updateCard(first.id, { column: "backlog", position: 0 });
      await registry.updateCard(second.id, { column: "backlog", position: 1 });
      await registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: PERSON_ID });
      const othersInOrder = ["first", "second"];

      await registry.updateCard(moved.id, { column: "backlog", position: droppedAt });

      expect(await listedTitles()).toEqual([...othersInOrder.slice(0, droppedAt), "moved", ...othersInOrder.slice(droppedAt)]);
    },
  );

  it("os cards que a lista mostra ficam numerados de 0 em diante, sem buraco no lugar da central", async () => {
    const { registry, project } = await createBoard();
    await registry.createCard({ projectId: project.id, title: "first" });
    await registry.createCard({ projectId: project.id, title: "second" });
    const { card: central } = await registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: PERSON_ID });
    const workCardPositionsBeside = async () =>
      (await registry.listCards(project.id))
        .filter((card) => !registry.cardRegistry.isCentralCard(card))
        .map((card) => `${card.column}:${card.position}`)
        .sort();
    expect(await workCardPositionsBeside()).toEqual(["backlog:0", "backlog:1"]);
    await registry.applyOpenTerminal(central.id);
    const workCardPositionsByColumn = (await registry.listCards(project.id))
      .filter((card) => !registry.cardRegistry.isCentralCard(card))
      .map((card) => `${card.column}:${card.position}`)
      .sort();
    expect(workCardPositionsByColumn).toEqual(["backlog:0", "backlog:1"]);
  });

  it("excluir o projeto leva a central junto, na lista dos cards a purgar", async () => {
    const { registry, project, central, readPersistedCards } = await createBoardWithCentral();
    const removed = await registry.removeProject(project.id);
    expect(removed.cards.map((card) => card.id)).toEqual([central.id]);
    expect(readPersistedCards()).toEqual([]);
  });
});
