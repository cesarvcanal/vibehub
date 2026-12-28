import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../config/env.js";
import { fakeDriverChild } from "../../testkit/fakeDriverChild.js";
import { FakeSocket } from "../../testkit/fakeSocket.js";
import {
  API_RETRY_DELAYS_MS,
  BACKGROUND_SETTLE_MS,
  RESUME_CONFIRM_MS,
  attachSocket,
  ensureDriverSession,
  injectSystemTurn,
  resetSdkSessionsForTesting,
  sendAgentTurn,
  setDriverSpawnerForTesting,
} from "./manager.js";

vi.mock("../events/cardEvents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../events/cardEvents.js")>();
  return { ...actual, observeDriverEvent: () => Promise.resolve() };
});

const CARD = "eeee498d-98dd-44b6-97ee-c06a181c3769";
const OWNER = { kind: "owner", name: "owner" } as const;
const NETWORK_FAILURE = { type: "result", isError: true, result: "API Error: Connection error." };
const TURN_END = { type: "result", isError: false };
const DEPLOY_WAIT = { type: "background_tasks", tasks: [{ id: "b1", type: "local_bash", description: "Aguarda o deploy" }] };
const NO_BACKGROUND = { type: "background_tasks", tasks: [] };

interface WorkingFrame { type: string; agentWorking?: boolean; working?: boolean }

async function boot() {
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-agent-working-"));
  const previousDataDir = config.dataDir;
  config.dataDir = dataDir;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const child = fakeDriverChild();
  setDriverSpawnerForTesting(() => child as never);
  onTestFinished(async () => {
    vi.useRealTimers();
    resetSdkSessionsForTesting();
    setDriverSpawnerForTesting(null);
    config.dataDir = previousDataDir;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const session = ensureDriverSession({ cardId: CARD, label: "t", command: { file: "docker", args: ["exec"] } });
  const openTab = (): FakeSocket => {
    const socket = new FakeSocket();
    attachSocket(session, socket as never, OWNER);
    return socket;
  };
  const emit = (event: object): void => { child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`)); };
  return { session, openTab, emit };
}

function listWorkingStates(tab: FakeSocket): boolean[] {
  return tab.sent
    .map((frame) => JSON.parse(frame) as WorkingFrame)
    .filter((frame) => frame.type === "ready" || frame.type === "agent_working")
    .map((frame) => (frame.type === "ready" ? frame.agentWorking : frame.working) === true);
}

const isShownWorking = (tab: FakeSocket): boolean | undefined => listWorkingStates(tab).at(-1);

describe("o chat sabe que o agente segue trabalhando, como o ícone do card", () => {
  it("o turno que outra pessoa ou outro card mandou acende antes da primeira palavra do agente, e apaga no fim", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    expect(isShownWorking(tab)).toBe(false);

    sendAgentTurn(session, "roda a suíte", OWNER);
    expect(isShownWorking(tab)).toBe(true);

    emit(TURN_END);
    expect(isShownWorking(tab)).toBe(false);
  });

  it("falha temporária da API: segue aceso durante a espera da nova tentativa, sem piscar", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    sendAgentTurn(session, "roda a suíte", OWNER);

    emit(NETWORK_FAILURE);
    vi.advanceTimersByTime(API_RETRY_DELAYS_MS[0]!);

    expect(listWorkingStates(tab)).toEqual([false, true]);
    emit(TURN_END);
    expect(isShownWorking(tab)).toBe(false);
  });

  it("retomada depois de um deploy: o fim vazio do arranque não apaga, só a desistência apaga", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    injectSystemTurn(session, "continue", { kind: "system", name: "vibehub" }, 1);

    emit(TURN_END);
    expect(isShownWorking(tab)).toBe(true);
    vi.advanceTimersByTime(RESUME_CONFIRM_MS);
    emit(TURN_END);
    expect(isShownWorking(tab)).toBe(true);
    vi.advanceTimersByTime(RESUME_CONFIRM_MS);

    expect(isShownWorking(tab)).toBe(false);
  });

  it("a tarefa em segundo plano terminou: fica aceso até o agente abrir o turno que conta o resultado", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    sendAgentTurn(session, "entrega", OWNER);
    emit(DEPLOY_WAIT);
    emit(TURN_END);
    expect(isShownWorking(tab)).toBe(false);

    emit(NO_BACKGROUND);
    expect(isShownWorking(tab)).toBe(true);
    emit({ type: "assistant_text", text: "Deploy no ar." });
    emit(TURN_END);

    expect(isShownWorking(tab)).toBe(false);
  });

  it("a tarefa em segundo plano terminou e nenhum turno abriu: apaga quando o prazo vence", async () => {
    const { openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    emit(DEPLOY_WAIT);
    emit(NO_BACKGROUND);

    vi.advanceTimersByTime(BACKGROUND_SETTLE_MS - 1);
    expect(isShownWorking(tab)).toBe(true);
    vi.advanceTimersByTime(1);

    expect(isShownWorking(tab)).toBe(false);
  });

  it("a tarefa que termina no meio do turno não segura o indicador aceso depois da resposta", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    sendAgentTurn(session, "entrega", OWNER);
    emit(DEPLOY_WAIT);
    emit(NO_BACKGROUND);
    emit(TURN_END);

    expect(isShownWorking(tab)).toBe(false);
  });

  it("o agente caiu com uma tarefa em segundo plano viva: não acende de novo depois do erro", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    sendAgentTurn(session, "entrega", OWNER);
    emit(DEPLOY_WAIT);
    emit({ type: "error", message: "stream error" });
    emit({ type: "result", subtype: "aborted", isError: false });
    emit({ ...NO_BACKGROUND, processEnded: true });

    expect(listWorkingStates(tab)).toEqual([false, true, false]);
  });

  it("o agente caiu logo depois de a tarefa em segundo plano terminar: apaga na hora", async () => {
    const { openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    emit(DEPLOY_WAIT);
    emit(NO_BACKGROUND);
    expect(isShownWorking(tab)).toBe(true);

    emit({ type: "error", message: "stream error" });
    emit({ ...NO_BACKGROUND, processEnded: true });

    expect(isShownWorking(tab)).toBe(false);
  });

  it.each([
    ["a espera da nova tentativa", [NETWORK_FAILURE]],
    ["a espera do resultado da tarefa em segundo plano", [DEPLOY_WAIT, TURN_END, NO_BACKGROUND]],
  ])("Parar durante %s apaga na hora", async (_wait, events) => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    const tab = openTab();
    sendAgentTurn(session, "entrega", OWNER);
    events.forEach(emit);
    expect(isShownWorking(tab)).toBe(true);

    tab.emit("message", Buffer.from(`{"type":"interrupt"}`));

    expect(isShownWorking(tab)).toBe(false);
  });

  it("a aba aberta no meio da espera já recebe no `ready` que o agente trabalha", async () => {
    const { session, openTab, emit } = await boot();
    emit({ type: "ready" });
    sendAgentTurn(session, "roda a suíte", OWNER);
    emit(NETWORK_FAILURE);

    expect(listWorkingStates(openTab())).toEqual([true]);
  });

  it("a aba que esperava o agente ligar não perde o indicador quando o `ready` chega", async () => {
    const { session, openTab, emit } = await boot();
    const tab = openTab();
    sendAgentTurn(session, "roda a suíte", OWNER);
    emit({ type: "ready" });

    expect(listWorkingStates(tab)).toEqual([true, true]);
  });
});
