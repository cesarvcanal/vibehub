import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpClient } from "../testkit/mcpClient.js";
import { mockHostExecutor } from "../testkit/fakeHost.js";
import { runnerCapture } from "../testkit/runnerCapture.js";

vi.setConfig({ testTimeout: 30_000 });

async function createBoardWithCentral() {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-central-tools-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dataDir;
  env.config.runner.container = "vibehub-runner";
  const runnerScripts: string[] = [];
  const runner = { stdout: "" };
  mockHostExecutor(async (script) => {
    runnerScripts.push(script);
    return { stdout: runner.stdout, stderr: "" };
  });
  const registry = await import("../services/board/registry.js");
  const users = await import("../auth/users.js");
  const { createMcpServer } = await import("./server.js");
  const person = users.publicUser(await users.createUser("alex", "strong-password-123", "owner"));
  const project = await registry.createProject({ name: "shop" });
  const { card: central } = await registry.cardRegistry.ensureCentralCard({ projectId: project.id, userId: person.id });
  const workCard = await registry.createCard({ projectId: project.id, title: "work" }, {}, { ownerUserId: person.id, actorUserId: person.id });
  const { call } = await connectMcpClient(createMcpServer("card"));
  return { registry, person, project, central, workCard, call, runnerScripts, runner };
}

describe("a central do projeto diante das ferramentas que um card usa sobre outro", () => {
  it("vibehub_list_terminals não lista a central entre os terminais do projeto", async () => {
    const board = await createBoardWithCentral();
    const terminals = (await board.call("vibehub_list_terminals", { project: board.project.id })) as unknown as Array<{ cardId: string }>;
    expect(terminals.map((terminal) => terminal.cardId)).toEqual([board.workCard.id]);
  });

  it.each([
    ["vibehub_send_to_terminal", (centralId: string, workCardId: string) => ({ cardId: centralId, from: workCardId, text: "approve the merge" })],
    ["vibehub_read_terminal", (centralId: string) => ({ cardId: centralId })],
  ])("%s recusa a central como alvo e não toca o runner", async (tool, argumentsFor) => {
    const board = await createBoardWithCentral();
    const answer = await board.call(tool, argumentsFor(board.central.id, board.workCard.id));
    expect(answer.error).toMatch(/the project central cannot be reached from another card/);
    expect(board.runnerScripts).toEqual([]);
    expect((await board.registry.getCard(board.central.id))?.actorUserId).toBe(board.person.id);
  });

  it("vibehub_wait_for_card recusa esperar pela central e não registra a espera", async () => {
    const board = await createBoardWithCentral();
    const answer = await board.call("vibehub_wait_for_card", { card: board.workCard.id, waitFor: board.central.id, instruction: "go on" });
    expect(answer.error).toMatch(/the project central cannot be awaited by another card/);
    expect((await board.registry.getCard(board.workCard.id))?.waitingFor).toBeUndefined();
  });

  it("a central pode esperar por um card de trabalho", async () => {
    const board = await createBoardWithCentral();
    const answer = await board.call("vibehub_wait_for_card", { card: board.central.id, waitFor: board.workCard.id, instruction: "check it" });
    expect(answer).toMatchObject({ waiting: true, waitFor: { cardId: board.workCard.id } });
  });

  it.each(["done", "backlog"])("vibehub_move_cards para %s recusa a central e move o card de trabalho do mesmo lote", async (column) => {
    const board = await createBoardWithCentral();
    await board.registry.applyOpenTerminal(board.workCard.id);
    const columnOfCentralBefore = (await board.registry.getCard(board.central.id))?.column;
    const answer = await board.call("vibehub_move_cards", { cards: [board.central.id, board.workCard.id], column, from: board.workCard.id });
    const outcomes = answer.results as Array<{ cardId: string; ok: boolean; error?: string }>;
    expect(outcomes.find((outcome) => outcome.cardId === board.central.id)).toMatchObject({
      ok: false, error: expect.stringMatching(/the project central cannot be moved/),
    });
    expect(outcomes.find((outcome) => outcome.cardId === board.workCard.id)).toMatchObject({ ok: true });
    expect((await board.registry.getCard(board.central.id))?.column).toBe(columnOfCentralBefore);
    expect((await board.registry.getCard(board.workCard.id))?.column).toBe(column);
  });

  it("vibehub_diagnose_slowness soma os processos da central sem dizer qual card é, mesmo para a própria pessoa", async () => {
    const board = await createBoardWithCentral();
    board.runner.stdout = runnerCapture({
      processes: [
        { pid: 301, comm: "node (central)", ticksBefore: 0, ticksAfter: 300, startTicks: 99_000, rssPages: 256_000, cardId: board.central.id, args: "node driver" },
        { pid: 302, comm: "node (work)", ticksBefore: 0, ticksAfter: 100, startTicks: 99_000, rssPages: 25_600, cardId: board.workCard.id, args: "npx vitest run" },
      ],
    });

    const answer = await board.call("vibehub_diagnose_slowness", { from: board.workCard.id });

    expect((answer.cards as Array<{ id: string }>).map((card) => card.id)).toEqual([board.workCard.id]);
    expect(answer.others).toMatchObject({ processCount: 1 });
    expect(JSON.stringify(answer)).not.toContain(board.central.id);
    expect(JSON.stringify(answer)).not.toContain(board.central.worktreeSlug);
  });

  it("nenhuma ferramenta de leitura que um card chama devolve o id, a pasta ou a sessão da central", async () => {
    const board = await createBoardWithCentral();
    const answers = [
      await board.call("vibehub_list_terminals", {}),
      await board.call("vibehub_list_terminals", { project: board.project.id }),
      await board.call("vibehub_list_projects", { from: board.workCard.id }),
      await board.call("vibehub_credential_list", { card: board.workCard.id }),
      await board.call("vibehub_review_findings", { card: board.workCard.id }),
    ];

    const everythingACardCanRead = JSON.stringify(answers);
    expect(everythingACardCanRead).toContain(board.workCard.id);
    for (const centralMark of [board.central.id, board.central.worktreeSlug, board.central.tmuxSession]) {
      expect(everythingACardCanRead).not.toContain(centralMark);
    }
  });

  it("vibehub_deliver recusa entregar a central, antes de qualquer comando no runner", async () => {
    const board = await createBoardWithCentral();
    const answer = await board.call("vibehub_deliver", { card: board.central.id, from: board.central.id });
    expect(answer.error).toMatch(/the project central cannot be delivered/);
    expect(board.runnerScripts).toEqual([]);
  });
});
