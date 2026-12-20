import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TURN_STARTED_AT = Date.UTC(2026, 0, 10, 12, 0, 0);
const ONE_MINUTE_MS = 60_000;

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-last-message-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

async function loadRegistry(dataDir: string) {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  return await import("./registry.js");
}

async function createOpenedCard() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(TURN_STARTED_AT - ONE_MINUTE_MS);
  const registry = await loadRegistry(createDataDir());
  const project = await registry.createProject({ name: "Shop" });
  const created = await registry.createCard({ projectId: project.id, title: "Checkout" });
  await registry.applyOpenTerminal(created.id);
  vi.setSystemTime(TURN_STARTED_AT);
  return { registry, cardId: created.id };
}

describe("última fala da conversa no card (lastMessageAt / lastMessageFrom)", () => {
  it("o card que nunca recebeu fala não tem última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    const card = await registry.getCard(cardId);
    expect(card?.lastMessageAt).toBeUndefined();
    expect(card?.lastMessageFrom).toBeUndefined();
  });

  it("o prompt enviado pelo usuário grava a fala do usuário", async () => {
    const { registry, cardId } = await createOpenedCard();
    const card = await registry.cardRegistry.saveUserMessage(cardId);
    expect(card).toMatchObject({ lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "user" });
  });

  it("o prompt enviado a um card que não existe não grava nada", async () => {
    const { registry } = await createOpenedCard();
    expect(await registry.cardRegistry.saveUserMessage("card-que-nao-existe")).toBeUndefined();
  });

  it("o prompt enviado não conta como edição do card", async () => {
    const { registry, cardId } = await createOpenedCard();
    const before = (await registry.getCard(cardId))?.updatedAt;
    const card = await registry.cardRegistry.saveUserMessage(cardId);
    expect(card?.updatedAt).toBe(before);
  });

  it("o card que passa a trabalhar sem prompt do usuário não ganha fala do usuário", async () => {
    const { registry, cardId } = await createOpenedCard();
    const card = await registry.applyCardStatus(cardId, "working");
    expect(card?.lastMessageAt).toBeUndefined();
    expect(card?.lastMessageFrom).toBeUndefined();
  });

  it("o turno que termina grava a fala do agente", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.cardRegistry.saveUserMessage(cardId);
    await registry.applyCardStatus(cardId, "working");
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const card = await registry.applyCardStatus(cardId, "waiting");
    expect(card).toMatchObject({ lastMessageAt: TURN_STARTED_AT + ONE_MINUTE_MS, lastMessageFrom: "agent" });
  });

  it("a retomada sozinha depois de um pedido de permissão mantém o autor e a hora da última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.applyCardStatus(cardId, "waiting");
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const card = await registry.applyCardStatus(cardId, "working");
    expect(card).toMatchObject({ status: "working", lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "agent" });
  });

  it("o card concluído que volta a trabalhar sem prompt mantém a última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.applyCardStatus(cardId, "waiting");
    await registry.updateCard(cardId, { column: "done" });
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const card = await registry.applyCardStatus(cardId, "working");
    expect(card).toMatchObject({ column: "working", lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "agent" });
  });

  it.each(["working", "waiting"] as const)(
    "o aviso repetido de %s no mesmo turno não move a última fala",
    async (repeatedStatus) => {
      const { registry, cardId } = await createOpenedCard();
      await registry.cardRegistry.saveUserMessage(cardId);
      await registry.applyCardStatus(cardId, "working");
      if (repeatedStatus === "waiting") await registry.applyCardStatus(cardId, "waiting");
      vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
      const card = await registry.applyCardStatus(cardId, repeatedStatus);
      expect(card?.lastMessageAt).toBe(TURN_STARTED_AT);
    },
  );

  it("o primeiro aviso de um card parado não conta como fala do agente", async () => {
    const { registry, cardId } = await createOpenedCard();
    const card = await registry.applyCardStatus(cardId, "waiting");
    expect(card?.lastMessageAt).toBeUndefined();
  });

  it("pausar o card apaga o instante do status, mas guarda a última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.applyCardStatus(cardId, "waiting");
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const paused = await registry.pauseCard(cardId);
    expect(paused.statusAt).toBeUndefined();
    expect(paused).toMatchObject({ lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "agent" });
  });

  it("hibernar o card apaga o instante do status, mas guarda a última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.applyCardStatus(cardId, "waiting");
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const hibernated = await registry.hibernateCard(cardId);
    expect(hibernated?.statusAt).toBeUndefined();
    expect(hibernated).toMatchObject({ lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "agent" });
  });

  it("a pausa pedida no meio do turno grava a fala do agente quando o turno termina", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.pauseCard(cardId);
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const card = await registry.applyCardStatus(cardId, "waiting");
    expect(card?.pausedAt).toBe(TURN_STARTED_AT + ONE_MINUTE_MS);
    expect(card).toMatchObject({ lastMessageAt: TURN_STARTED_AT + ONE_MINUTE_MS, lastMessageFrom: "agent" });
  });

  it("o card já pausado ignora o aviso atrasado e mantém a última fala", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.applyCardStatus(cardId, "working");
    await registry.applyCardStatus(cardId, "waiting");
    await registry.pauseCard(cardId);
    vi.setSystemTime(TURN_STARTED_AT + ONE_MINUTE_MS);
    const card = await registry.applyCardStatus(cardId, "waiting");
    expect(card).toMatchObject({ lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "agent" });
  });

  it("a última fala fica gravada no board.json e volta depois de reiniciar o servidor", async () => {
    const { registry, cardId } = await createOpenedCard();
    await registry.cardRegistry.saveUserMessage(cardId);
    const dataDir = (await import("../../config/env.js")).config.dataDir;
    const reloaded = await loadRegistry(dataDir);
    expect(await reloaded.getCard(cardId)).toMatchObject({ lastMessageAt: TURN_STARTED_AT, lastMessageFrom: "user" });
  });

  it("o card gravado antes de o campo existir é lido sem última fala", async () => {
    const dataDir = createDataDir();
    const registry = await loadRegistry(dataDir);
    const project = await registry.createProject({ name: "Shop" });
    const created = await registry.createCard({ projectId: project.id, title: "Antigo" });
    const legacyCard = { ...created, status: "waiting", statusAt: TURN_STARTED_AT, openedAt: TURN_STARTED_AT };
    writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [project], cards: [legacyCard] }));
    const reloaded = await loadRegistry(dataDir);
    const card = await reloaded.getCard(created.id);
    expect(card?.statusAt).toBe(TURN_STARTED_AT);
    expect(card?.lastMessageAt).toBeUndefined();
  });
});
