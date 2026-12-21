import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card } from "./registry.js";

vi.mock("../../runtime/host.js", async (orig) => ({
  ...(await orig<typeof import("../../runtime/host.js")>()),
  hostExecutor: vi.fn(),
}));
vi.mock("../github/client.js", () => ({ gitAuthHeaderFor: vi.fn(), tokenFor: vi.fn() }));

const DAY = 24 * 60 * 60_000;
const NOW = 1_800_000_000_000;

function idleCard(over: Partial<Card> = {}): Card {
  return {
    id: "card-0001-aaaa",
    projectId: "p1",
    title: "Parado",
    column: "waiting",
    position: 0,
    base: "dev",
    tmuxSession: "card-abc",
    worktreeSlug: "parado-abcd",
    createdAt: NOW - 30 * DAY,
    updatedAt: NOW - 30 * DAY,
    openedAt: NOW - 30 * DAY,
    hibernatedAt: NOW - 29 * DAY,
    ...over,
  } as Card;
}

async function createBoard(runnerOutput: (script: string) => Promise<string> = () => Promise.resolve("")) {
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-idle-cleanup-"));
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "test-key";
  env.config.runner.container = "vibehub-runner";
  const host = await import("../../runtime/host.js");
  const runScript = vi.fn(async (script: string) => ({ stdout: await runnerOutput(script), stderr: "" }));
  vi.mocked(host.hostExecutor).mockReturnValue({ runScript } as unknown as ReturnType<typeof host.hostExecutor>);
  const registry = await import("./registry.js");
  const events = await import("../events/cardEvents.js");
  const { logger } = await import("../../utils/logger.js");
  const { idleCleanupService, IDLE_CLEANUP_DAYS, IDLE_CLEANUP_MAX_CARDS, IDLE_CLEANUP_FAILURES_BEFORE_ALERT } = await import("./idleCleanup.service.js");
  onTestFinished(async () => {
    await events.cardEventsSettled();
    vi.restoreAllMocks();
    await rm(dataDir, { recursive: true, force: true });
  });
  const project = await registry.createProject({ name: "erp-aux", repoFullName: "acme/erp-aux", cloneUrl: "https://github.com/acme/erp-aux.git" });
  const createHibernatedCard = async (title: string): Promise<Card> => {
    const card = await registry.createCard({ projectId: project.id, title });
    await registry.applyOpenTerminal(card.id);
    return (await registry.hibernateCard(card.id))!;
  };
  return { registry, runScript, logger, idleCleanupService, createHibernatedCard, IDLE_CLEANUP_DAYS, IDLE_CLEANUP_MAX_CARDS, IDLE_CLEANUP_FAILURES_BEFORE_ALERT };
}

function cleanedLine(cardId: string, dependenciesRemoved: boolean, freedKilobytes = 0): string {
  return `VIBEHUB_IDLE_CLEANUP_RESULT\t${cardId}\tcleaned\t${dependenciesRemoved ? 1 : 0}\t${freedKilobytes}`;
}

const inDays = (days: number): number => Date.now() + days * DAY;

describe("idleCleanupService.selectIdleCards", () => {
  it("escolhe o card sem sessão e sem sinal de vida há 3 dias, o mais antigo primeiro", async () => {
    const { idleCleanupService } = await createBoard();
    const cards = [
      idleCard({ id: "silent-4-days", humanActiveAt: NOW - 4 * DAY }),
      idleCard({ id: "silent-9-days", humanActiveAt: NOW - 9 * DAY }),
    ];
    expect(idleCleanupService.selectIdleCards(cards, NOW).map((card) => card.id)).toEqual(["silent-9-days", "silent-4-days"]);
  });

  it.each<{ label: string; over: Partial<Card> }>([
    { label: "com sessão viva, por mais antigo que seja", over: { hibernatedAt: null } },
    { label: "em Concluído, que a retenção de um dia já apaga inteiro", over: { column: "done" } },
    { label: "nunca aberto, que não tem o que limpar", over: { openedAt: undefined, hibernatedAt: null } },
    { label: "que já perdeu as dependências e ninguém usou desde então", over: { idleCleanup: "dependencies_removed" } },
    { label: "que já perdeu os temporários e ninguém usou desde então", over: { idleCleanup: "cleaned" } },
    { label: "em que alguém digitou há 2 dias", over: { humanActiveAt: NOW - 2 * DAY } },
    { label: "que recebeu instrução de outro agente há 2 dias", over: { activityAt: NOW - 2 * DAY } },
    { label: "que é a central do projeto, por mais tempo que esteja em silêncio", over: { central: true } },
  ])("deixa de fora o card $label", async ({ over }) => {
    const { idleCleanupService } = await createBoard();
    expect(idleCleanupService.selectIdleCards([idleCard(over)], NOW)).toEqual([]);
  });

  it("card que uma passada interrompida deixou marcado como em limpeza entra de novo", async () => {
    const { idleCleanupService } = await createBoard();
    const interrupted = idleCard({ idleCleanup: "running" });
    expect(idleCleanupService.selectIdleCards([interrupted], NOW)).toEqual([interrupted]);
  });

  it("card pausado também é limpo: pausa e hibernação deixam o mesmo lixo no runner", async () => {
    const { idleCleanupService } = await createBoard();
    const paused = idleCard({ column: "paused", hibernatedAt: null, pausedAt: NOW - 10 * DAY });
    expect(idleCleanupService.selectIdleCards([paused], NOW)).toEqual([paused]);
  });

  it("renomear ou arrastar o card não adia a limpeza: mexer no quadro não é usar o terminal", async () => {
    const { idleCleanupService } = await createBoard();
    const renamed = idleCard({ updatedAt: NOW });
    expect(idleCleanupService.selectIdleCards([renamed], NOW)).toEqual([renamed]);
  });
});

describe("idleCleanupService.cleanIdleCards", () => {
  it("limpa no runner o card parado, grava no card o que saiu e registra na auditoria", async () => {
    const board = await createBoard((script) => Promise.resolve(cleanedLine(script.match(/clean_idle_card '([^']+)'/)![1]!, true, 2048)));
    const card = await board.createHibernatedCard("Parado");
    const infoSpy = vi.spyOn(board.logger, "info").mockImplementation(() => undefined);
    board.runScript.mockClear();
    const now = inDays(board.IDLE_CLEANUP_DAYS + 1);

    const summary = await board.idleCleanupService.cleanIdleCards(now);

    expect(board.runScript).toHaveBeenCalledTimes(1);
    expect(String(board.runScript.mock.calls[0]![0])).toContain(
      `clean_idle_card '${card.id}' '/work/acme--erp-aux-worktrees/${card.worktreeSlug}' '/tmp/vibehub/${card.id}'`,
    );
    expect(summary).toEqual({ idleCards: 1, cleanedCards: 1, cardsInUse: 0, noticeFailures: 0, dependenciesRemoved: 1, freedBytes: 2048 * 1024 });
    expect((await board.registry.getCard(card.id))!.idleCleanup).toBe("dependencies_removed");
    expect(infoSpy.mock.calls.map((call) => call[0])).toContainEqual(
      expect.objectContaining({ audit: true, action: "card.idle_cleanup", cleanedCards: 1, freedBytes: 2048 * 1024 }),
    );
  });

  it("sem card parado há 3 dias nem chega a chamar o runner", async () => {
    const board = await createBoard();
    await board.createHibernatedCard("Recente");
    board.runScript.mockClear();

    const summary = await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS - 1));

    expect(board.runScript).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ idleCards: 0, cleanedCards: 0 });
  });

  it("card cujo aviso não pôde ser gravado fica sem marca, entra na passada seguinte e aparece no resumo", async () => {
    const board = await createBoard((script) =>
      Promise.resolve(`VIBEHUB_IDLE_CLEANUP_RESULT\t${script.match(/clean_idle_card '([^']+)'/)![1]}\tnotice_failed\t0\t512`),
    );
    const card = await board.createHibernatedCard("Disco cheio na hora do aviso");
    board.runScript.mockClear();
    const now = inDays(board.IDLE_CLEANUP_DAYS + 1);

    const summary = await board.idleCleanupService.cleanIdleCards(now);
    await board.idleCleanupService.cleanIdleCards(now);

    expect(summary).toMatchObject({ cleanedCards: 0, cardsInUse: 0, noticeFailures: 1, dependenciesRemoved: 0, freedBytes: 512 * 1024 });
    expect((await board.registry.getCard(card.id))!.idleCleanup).toBeUndefined();
    expect(board.runScript).toHaveBeenCalledTimes(2);
  });

  it("card que o runner diz estar em uso fica sem marca e entra de novo na passada seguinte", async () => {
    const board = await createBoard((script) =>
      Promise.resolve(`VIBEHUB_IDLE_CLEANUP_RESULT\t${script.match(/clean_idle_card '([^']+)'/)![1]}\tin_use\t0\t0`),
    );
    const card = await board.createHibernatedCard("Com servidor de pé");
    board.runScript.mockClear();
    const now = inDays(board.IDLE_CLEANUP_DAYS + 1);

    const summary = await board.idleCleanupService.cleanIdleCards(now);
    await board.idleCleanupService.cleanIdleCards(now);

    expect(summary).toMatchObject({ cleanedCards: 0, cardsInUse: 1 });
    expect((await board.registry.getCard(card.id))!.idleCleanup).toBeUndefined();
    expect(board.runScript).toHaveBeenCalledTimes(2);
  });

  it("card já limpo não volta ao runner enquanto ninguém o reabrir", async () => {
    const board = await createBoard((script) => Promise.resolve(cleanedLine(script.match(/clean_idle_card '([^']+)'/)![1]!, false)));
    await board.createHibernatedCard("Parado");
    board.runScript.mockClear();
    const now = inDays(board.IDLE_CLEANUP_DAYS + 1);

    await board.idleCleanupService.cleanIdleCards(now);
    await board.idleCleanupService.cleanIdleCards(now + DAY);

    expect(board.runScript).toHaveBeenCalledTimes(1);
  });

  it("abrir o card só para olhar mantém o aviso: quem apaga a marca é o primeiro turno do agente", async () => {
    const board = await createBoard((script) => Promise.resolve(cleanedLine(script.match(/clean_idle_card '([^']+)'/)![1]!, true)));
    const card = await board.createHibernatedCard("Parado");
    await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));

    const stateAfterReopen = (await board.registry.applyOpenTerminal(card.id))!.idleCleanup;
    const stateAfterFirstTurn = (await board.registry.applyCardStatus(card.id, "working"))!.idleCleanup;

    expect(stateAfterReopen).toBe("dependencies_removed");
    expect(stateAfterFirstTurn).toBeUndefined();
  });

  it("card usado de novo volta a ser limpo depois de parar por mais 3 dias", async () => {
    const board = await createBoard((script) => Promise.resolve(cleanedLine(script.match(/clean_idle_card '([^']+)'/)![1]!, true)));
    const card = await board.createHibernatedCard("Parado");
    await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));
    await board.registry.applyOpenTerminal(card.id);
    await board.registry.applyCardStatus(card.id, "working");
    await board.registry.applyCardStatus(card.id, "waiting");
    await board.registry.hibernateCard(card.id);
    board.runScript.mockClear();

    await board.idleCleanupService.cleanIdleCards(inDays(2 * board.IDLE_CLEANUP_DAYS + 2));

    expect(board.runScript).toHaveBeenCalledTimes(1);
  });

  it("card reaberto enquanto a limpeza rodava fica com o aviso: as dependências saíram debaixo da sessão nova", async () => {
    const board = await createBoard(async (script) => {
      const cardId = script.match(/clean_idle_card '([^']+)'/)![1]!;
      await board.registry.applyOpenTerminal(cardId);
      return cleanedLine(cardId, true);
    });
    const card = await board.createHibernatedCard("Reaberto no meio");

    await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));

    expect((await board.registry.getCard(card.id))!.idleCleanup).toBe("dependencies_removed");
  });

  it("todos os cards parados vão ao runner numa execução só, com o teto de 10 limpezas por passada", async () => {
    const board = await createBoard((script) =>
      Promise.resolve(
        [...script.matchAll(/clean_idle_card '([^']+)'/g)]
          .slice(0, board.IDLE_CLEANUP_MAX_CARDS)
          .map((call) => cleanedLine(call[1]!, false))
          .join("\n"),
      ),
    );
    for (const index of Array.from({ length: board.IDLE_CLEANUP_MAX_CARDS + 2 }, (unused, position) => position)) {
      await board.createHibernatedCard(`Parado ${index}`);
    }
    board.runScript.mockClear();

    const summary = await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));

    const script = String(board.runScript.mock.calls[0]![0]);
    const cardsLeftForNextPass = (await board.registry.listAllCards()).filter((card) => card.idleCleanup === undefined);
    expect(board.runScript).toHaveBeenCalledTimes(1);
    expect(script.match(/clean_idle_card '/g)).toHaveLength(board.IDLE_CLEANUP_MAX_CARDS + 2);
    expect(script).toContain(`[ "$CLEANED_CARDS" -ge ${board.IDLE_CLEANUP_MAX_CARDS} ] || clean_idle_card '`);
    expect(summary).toMatchObject({ idleCards: board.IDLE_CLEANUP_MAX_CARDS + 2, cleanedCards: board.IDLE_CLEANUP_MAX_CARDS });
    expect(cardsLeftForNextPass).toHaveLength(2);
  });

  it("dez cards em uso na frente da fila não impedem a limpeza do décimo primeiro", async () => {
    const board = await createBoard((script) => {
      const cardIds = [...script.matchAll(/clean_idle_card '([^']+)'/g)].map((call) => call[1]!);
      const busyLines = cardIds.slice(0, -1).map((cardId) => `VIBEHUB_IDLE_CLEANUP_RESULT\t${cardId}\tin_use\t0\t0`);
      return Promise.resolve([...busyLines, cleanedLine(cardIds.at(-1)!, true)].join("\n"));
    });
    for (const index of Array.from({ length: board.IDLE_CLEANUP_MAX_CARDS + 1 }, (unused, position) => position)) {
      await board.createHibernatedCard(`Parado ${index}`);
    }

    const summary = await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));

    expect(summary).toMatchObject({ cleanedCards: 1, cardsInUse: board.IDLE_CLEANUP_MAX_CARDS, dependenciesRemoved: 1 });
  });

  it("passada que morre no meio deixa o card marcado, e a seguinte assume que as dependências saíram", async () => {
    const runnerAnswers = [() => Promise.reject(new Error("runner down")), (cardId: string) => Promise.resolve(cleanedLine(cardId, false))];
    const board = await createBoard((script) => runnerAnswers.shift()!(script.match(/clean_idle_card '([^']+)'/)![1]!));
    const card = await board.createHibernatedCard("Parado");
    const now = inDays(board.IDLE_CLEANUP_DAYS + 1);

    await expect(board.idleCleanupService.cleanIdleCards(now)).rejects.toThrow("runner down");
    const stateAfterFailedPass = (await board.registry.getCard(card.id))!.idleCleanup;
    await board.idleCleanupService.cleanIdleCards(now);

    expect(stateAfterFailedPass).toBe("running");
    expect((await board.registry.getCard(card.id))!.idleCleanup).toBe("dependencies_removed");
  });

  it("duas passadas ao mesmo tempo: a que não achou mais nada não apaga o aviso que a outra gravou", async () => {
    const board = await createBoard(async (script) => {
      const cardId = script.match(/clean_idle_card '([^']+)'/)![1]!;
      await board.registry.cardRegistry.saveIdleCleanupStates([{ cardId, state: "dependencies_removed" }]);
      return cleanedLine(cardId, false);
    });
    const card = await board.createHibernatedCard("Parado");

    await board.idleCleanupService.cleanIdleCards(inDays(board.IDLE_CLEANUP_DAYS + 1));

    expect((await board.registry.getCard(card.id))!.idleCleanup).toBe("dependencies_removed");
  });
});

describe("idleCleanupService.startIdleCleanup", () => {
  it("duas passadas nunca rodam juntas: um runner lento não ganha uma segunda limpeza por cima", async () => {
    const board = await createBoard();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const pendingPasses: Array<() => void> = [];
    const cleanSpy = vi.spyOn(board.idleCleanupService, "cleanIdleCards").mockImplementation(
      () => new Promise((done) => pendingPasses.push(() => done({ idleCards: 0, cleanedCards: 0, cardsInUse: 0, noticeFailures: 0, dependenciesRemoved: 0, freedBytes: 0 }))),
    );
    const stop = board.idleCleanupService.startIdleCleanup(1000);
    onTestFinished(stop);

    await vi.advanceTimersByTimeAsync(3500);
    expect(cleanSpy).toHaveBeenCalledTimes(1);

    pendingPasses[0]!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanSpy).toHaveBeenCalledTimes(2);
  });

  it("falhas seguidas viram alerta de erro na auditoria, e um sucesso zera a contagem", async () => {
    const board = await createBoard();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const outcomes = [
      ...Array.from({ length: board.IDLE_CLEANUP_FAILURES_BEFORE_ALERT }, () => "fail"),
      "ok",
      ...Array.from({ length: board.IDLE_CLEANUP_FAILURES_BEFORE_ALERT - 1 }, () => "fail"),
    ];
    const cleanSpy = vi.spyOn(board.idleCleanupService, "cleanIdleCards").mockImplementation(() =>
      outcomes[cleanSpy.mock.calls.length - 1] === "ok"
        ? Promise.resolve({ idleCards: 0, cleanedCards: 0, cardsInUse: 0, noticeFailures: 0, dependenciesRemoved: 0, freedBytes: 0 })
        : Promise.reject(new Error("runner down")),
    );
    const errorSpy = vi.spyOn(board.logger, "error").mockImplementation(() => undefined);
    vi.spyOn(board.logger, "warn").mockImplementation(() => undefined);
    const stop = board.idleCleanupService.startIdleCleanup(1000);
    onTestFinished(stop);

    await vi.advanceTimersByTimeAsync((outcomes.length - 1) * 1000);

    expect(cleanSpy).toHaveBeenCalledTimes(outcomes.length);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]![0]).toMatchObject({
      audit: true,
      action: "card.idle_cleanup_failing",
      failures: board.IDLE_CLEANUP_FAILURES_BEFORE_ALERT,
      detail: "runner down",
    });
  });
});
