import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";

/**
 * THE SOCKET'S LIFECYCLE DURING THE SETUP of the `/api/cards/:id/sdk` route.
 *
 * The handler spends seconds in `await` (settings, installing the driver, the transcript probe, the
 * replay) before hooking up to the card's driver. A tab that closes IN THAT window fires `close` before
 * anybody listens to it — and the route, unaware, went ahead: it subscribed to the external bus, took a
 * reference to the mirror (a `docker exec` with an endless follow), started a driver and held the dead
 * socket in `session.sockets`. That set never emptied again: the idle stop never armed,
 * `isCardChatInUse` said "em uso" forever (the card never hibernated) and the ping leaked.
 *
 * Here the handler is called directly, with the I/O dependencies swapped for doubles: what matters is
 * what the route ACQUIRES after a `close` that happened in the middle of the setup.
 */

const CARD = "eeee498d-98dd-44b6-97ee-c06a181c3769";

const h = vi.hoisted(() => ({
  install: null as null | { promise: Promise<void>; resolve: () => void },
  acquireCalls: 0,
  externalSubscriptions: 0,
  /** Who the route stamped as the card's author, in order. */
  stamps: [] as string[],
  humanActiveStamps: [] as { cardId: string; userId: string | undefined }[],
  /** The `--resume` target the spawn command carries, and the context reading on disk. */
  resumeId: undefined as string | undefined,
  rememberedContext: null as null | { sessionId: string; info: { usedTokens: number; maxTokens: number; percent: number } },
  noticeStreams: [] as { cardId: string; viewerIsOwner: boolean; stopped: boolean }[],
  cardRemoved: false,
  installCalls: 0,
  history: [] as object[],
  reviewOf: undefined as string | undefined,
}));

// The route reads the author with `requestUser` (the user the gate already resolved); with no gate here, nobody.
vi.mock("../auth/session.js", () => ({
  requestUser: () => Promise.resolve({ id: "u-mussa", username: "mussa", role: "member", createdAt: "" }),
}));
vi.mock("../services/board/actor.js", async (importOriginal) => ({
  authorsTheTurn: (await importOriginal<typeof import("../services/board/actor.js")>()).authorsTheTurn,
  isCardActor: () => false,
  recordCardActor: (user: { id: string } | null) => { h.stamps.push(user?.id ?? "-"); return Promise.resolve(); },
}));
vi.mock("../services/settings/settings.js", () => ({ getSettings: () => Promise.resolve({ sdkDriver: true }) }));
vi.mock("../services/board/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/board/registry.js")>();
  return {
    ...actual,
    getCard: () => Promise.resolve(h.cardRemoved ? undefined : { id: CARD, projectId: "p1", worktreeSlug: "t", reviewOf: h.reviewOf, ...(h.resumeId ? { resumeSessionId: h.resumeId } : {}) }),
    getProject: () => Promise.resolve({ id: "p1" }),
    effectiveAccountSlug: () => undefined,
    updateCard: () => Promise.resolve(undefined),
    markCardHumanActive: (cardId: string, userId?: string) => {
      h.humanActiveStamps.push({ cardId, userId });
      return Promise.resolve(undefined);
    },
  };
});
vi.mock("../services/sdk/driver.js", () => ({
  installCardSdkDriver: () => {
    h.installCalls += 1;
    return h.install?.promise ?? Promise.resolve();
  },
  // The real shape: the whole line in one `bash -lc` argument (LocalExecutor.pipeCommand).
  sdkDriverCommand: (_project: unknown, card: { resumeSessionId?: string }) =>
    Promise.resolve({ file: "bash", args: ["-lc", `docker exec -i runner node sdk-driver.mjs${card.resumeSessionId ? ` --resume ${card.resumeSessionId}` : ""}`] }),
}));
vi.mock("../services/board/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/board/workspace.js")>()),
  restoreMissingWorkspace: () => Promise.resolve(false),
}));
vi.mock("../runtime/host.js", () => ({
  hostExecutor: () => ({ runScript: () => Promise.resolve({ stdout: "" }) }),
}));
vi.mock("../services/maestro/cardSession.js", () => ({ transcriptDirFor: () => "/root/.claude/projects/t" }));
vi.mock("../services/sdk/catalog.js", () => ({
  readCardCatalog: () => Promise.resolve(null),
  writeCardCatalog: () => Promise.resolve(),
}));
vi.mock("../services/sdk/lastContext.js", () => ({
  readLastContext: () => Promise.resolve(h.rememberedContext),
  saveLastContext: () => Promise.resolve(),
}));
vi.mock("../services/sdk/history.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/sdk/history.js")>();
  return {
    ...actual,
    readHistory: () => Promise.resolve(h.history),
    appendHistory: () => Promise.resolve(),
    onExternalMessage: () => { h.externalSubscriptions += 1; return () => { h.externalSubscriptions -= 1; }; },
  };
});
vi.mock("../services/sdk/questionDrafts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/sdk/questionDrafts.js")>()),
  loadQuestionDrafts: () => Promise.resolve(new Map()),
  saveQuestionDrafts: () => Promise.resolve(),
}));
vi.mock("../services/chat/provenance.js", async (importOriginal) => ({
  originOfUser: (await importOriginal<typeof import("../services/chat/provenance.js")>()).originOfUser,
  primeProvenance: () => Promise.resolve(),
  matchOrigin: () => undefined,
}));
vi.mock("../services/sdk/mirror.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/sdk/mirror.js")>();
  return {
    ...actual,
    acquireTranscriptMirror: () => { h.acquireCalls += 1; return Promise.resolve(() => { h.acquireCalls -= 1; }); },
  };
});

vi.mock("../services/platformFailures/cardNotice.js", () => ({
  streamCardFailureNotices: (cardId: string, viewerIsOwner: boolean, send: (frame: object) => void) => {
    const stream = { cardId, viewerIsOwner, stopped: false };
    h.noticeStreams.push(stream);
    send({ type: "platform_failures", notices: [] });
    return () => { stream.stopped = true; };
  },
}));

const { cardSdkRoutes } = await import("./cardSdk.js");
const { purgeMarkService } = await import("../services/board/purgeMark.service.js");
const { ensureDriverSession, hasDriverSession, isCardChatInUse, resetSdkSessionsForTesting, setDriverSpawnerForTesting } =
  await import("../services/sdk/manager.js");

type Handler = (socket: WebSocket, req: { params: { id: string } }) => Promise<void>;

/** The route's handler, captured without starting a server. */
async function captureHandler(): Promise<Handler> {
  let handler: Handler | null = null;
  const app = { get: (_path: string, _opts: unknown, fn: Handler) => { handler = fn; } };
  await cardSdkRoutes(app as unknown as FastifyInstance);
  if (!handler) throw new Error("the route did not register its handler");
  return handler;
}

interface FakeSocket extends EventEmitter {
  readyState: number;
  OPEN: number;
  sent: string[];
  send: (s: string) => void;
  close: () => void;
  ping: () => void;
}

/** A minimal `ws` socket: `readyState` follows the real cycle (OPEN=1 → CLOSED=3, and then `close`). */
function fakeSocket(): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.readyState = 1;
  socket.OPEN = 1;
  socket.sent = [];
  socket.send = (s: string) => { socket.sent.push(s); };
  socket.close = () => { socket.readyState = 3; socket.emit("close"); };
  socket.ping = () => undefined;
  return socket;
}

function fakeChild(): EventEmitter {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter() as EventEmitter & Record<string, unknown>;
  stdin.write = () => true;
  stdin.end = () => undefined;
  stdin.writable = true;
  child.stdin = stdin;
  child.exitCode = null;
  child.kill = () => undefined;
  return child;
}

let spawnedCount = 0;

beforeEach(() => {
  spawnedCount = 0;
  h.acquireCalls = 0;
  h.externalSubscriptions = 0;
  h.stamps = [];
  h.humanActiveStamps = [];
  h.resumeId = undefined;
  h.rememberedContext = null;
  h.noticeStreams = [];
  h.cardRemoved = false;
  h.installCalls = 0;
  h.history = [];
  h.reviewOf = undefined;
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  h.install = { promise, resolve };
  setDriverSpawnerForTesting(() => { spawnedCount += 1; return fakeChild() as never; });
});

afterEach(() => {
  resetSdkSessionsForTesting();
  setDriverSpawnerForTesting(null);
});

describe("/api/cards/:id/sdk — a aba que fecha no meio do setup", () => {
  it("não sobe driver, não prende o socket morto, não segura espelho nem barramento", async () => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    const done = handler(socket as unknown as WebSocket, { params: { id: CARD } });
    // The setup is stuck installing the driver when the person closes the tab.
    await new Promise((r) => setTimeout(r, 0));
    socket.close();
    h.install?.resolve();
    await done;
    await new Promise((r) => setTimeout(r, 0));

    expect(spawnedCount).toBe(0);
    expect(hasDriverSession(CARD)).toBe(false);
    expect(isCardChatInUse(CARD)).toBe(false);
    expect(h.acquireCalls).toBe(0);
    expect(h.externalSubscriptions).toBe(0);
    expect(h.noticeStreams).toEqual([]);
  });

  it("o caminho feliz segue igual: socket aberto liga no driver, e o close solta tudo", async () => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });
    await new Promise((r) => setTimeout(r, 0));

    expect(spawnedCount).toBe(1);
    expect(isCardChatInUse(CARD)).toBe(true);
    expect(h.acquireCalls).toBe(1);
    expect(h.externalSubscriptions).toBe(1);

    socket.close();
    expect(isCardChatInUse(CARD)).toBe(false);
    expect(h.acquireCalls).toBe(0);
    expect(h.externalSubscriptions).toBe(0);
  });
});

describe("/api/cards/:id/sdk — o /code-review digitado segue o tipo do card", () => {
  it.each([
    { kind: "comum", reviewOf: undefined, allowBuiltinCodeReview: false },
    { kind: "revisor de PR", reviewOf: "review-1", allowBuiltinCodeReview: true },
  ])("abrir o chat de um card $kind sobe a sessão sabendo se o comando embutido roda sem desvio", async ({ reviewOf, allowBuiltinCodeReview }) => {
    h.reviewOf = reviewOf;
    const handler = await captureHandler();
    h.install?.resolve();
    await handler(fakeSocket() as unknown as WebSocket, { params: { id: CARD } });
    const session = ensureDriverSession({ cardId: CARD, label: "t", command: { file: "docker", args: ["exec"] } });
    expect(session.allowBuiltinCodeReview).toBe(allowBuiltinCodeReview);
  });
});

describe("/api/cards/:id/sdk — a hora do servidor", () => {
  it("é o primeiro quadro da conexão, antes do histórico, para a tela medir o relógio sem a demora do replay", async () => {
    h.history = [{ type: "user", text: "conversa antiga", at: 1_000 }];
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    const before = Date.now();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });
    const frames = socket.sent.map((frame) => JSON.parse(frame) as { type: string; sentAt?: number; text?: string });

    expect(frames[0]?.type).toBe("server_clock");
    expect(frames[0]?.sentAt).toBeGreaterThanOrEqual(before);
    expect(frames.findIndex((frame) => frame.text === "conversa antiga")).toBeGreaterThan(0);
  });
});

describe("/api/cards/:id/sdk — a mensagem de outra pessoa enviada durante o setup", () => {
  it("chega antes do ready, como o histórico: o ready que a segue diz se o turno dela ainda roda", async () => {
    const handler = await captureHandler();
    h.install?.resolve();
    const senderTab = fakeSocket();
    await handler(senderTab as unknown as WebSocket, { params: { id: CARD } });
    ensureDriverSession({ cardId: CARD, label: "t", command: { file: "docker", args: ["exec"] } }).ready = true;
    const connectingTab = fakeSocket();
    const setup = handler(connectingTab as unknown as WebSocket, { params: { id: CARD } });
    senderTab.emit("message", Buffer.from(`{"type":"user","text":"sobe o deploy"}`));
    await setup;
    const frames = connectingTab.sent.map((frame) => JSON.parse(frame) as { type: string; text?: string; turnActive?: boolean });
    const missedIndex = frames.findIndex((frame) => frame.text === "sobe o deploy");
    const readyIndex = frames.findIndex((frame) => frame.type === "ready");

    expect(missedIndex).toBeGreaterThan(-1);
    expect(readyIndex).toBeGreaterThan(missedIndex);
    expect(frames[readyIndex]?.turnActive).toBe(true);
    expect(frames.filter((frame) => frame.text === "sobe o deploy")).toHaveLength(1);
  });
});

describe("/api/cards/:id/sdk — o rascunho guardado durante o setup", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("com os relógios certos, o setup demorado não vira diferença de relógio: a hora guardada é a do toque", async () => {
    const FIXED_NOW_MS = 1_800_000_000_000;
    const SLOW_SETUP_MS = 8_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED_NOW_MS);
    const handler = await captureHandler();
    const reconnectingTab = fakeSocket();
    const setup = handler(reconnectingTab as unknown as WebSocket, { params: { id: CARD } });
    reconnectingTab.emit("message", Buffer.from(JSON.stringify({
      type: "question_draft", id: "q1", picked: [["A"]], other: [""], at: FIXED_NOW_MS, sentAt: FIXED_NOW_MS,
    })));
    vi.setSystemTime(FIXED_NOW_MS + SLOW_SETUP_MS);
    h.install?.resolve();
    await setup;
    const observerTab = fakeSocket();
    await handler(observerTab as unknown as WebSocket, { params: { id: CARD } });
    const relayedDraft = observerTab.sent
      .map((frame) => JSON.parse(frame) as { type: string; at?: number })
      .find((frame) => frame.type === "peer_question_draft");

    expect(relayedDraft?.at).toBe(FIXED_NOW_MS);
  });
});

describe("/api/cards/:id/sdk — o card apagado no meio do setup", () => {
  it.each([
    { when: "já saiu do board", startPurge: () => { h.cardRemoved = true; } },
    { when: "ainda está no board, com a exclusão parando previews e navegador", startPurge: () => { onTestFinished(purgeMarkService.markBeingPurged(CARD)); } },
  ])("a reconexão que a purga provoca não pega espelho, driver nem barramento de um card que $when", async ({ startPurge }) => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    const setup = handler(socket as unknown as WebSocket, { params: { id: CARD } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.installCalls).toBe(1);
    startPurge();
    h.install?.resolve();
    await setup;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(spawnedCount).toBe(0);
    expect(hasDriverSession(CARD)).toBe(false);
    expect(isCardChatInUse(CARD)).toBe(false);
    expect(h.acquireCalls).toBe(0);
    expect(h.externalSubscriptions).toBe(0);
    expect(h.noticeStreams).toEqual([]);
    expect(socket.readyState).toBe(3);
    expect(socket.sent.map((frame) => JSON.parse(frame) as { type: string; message?: string }).at(-1))
      .toEqual({ type: "error", message: "this card no longer exists" });
  });
});

describe("/api/cards/:id/sdk — só a ORDEM troca o autor do card", () => {
  it("conectar (abrir o card para olhar) não carimba ninguém; a mensagem carimba", async () => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });
    await new Promise((r) => setTimeout(r, 0));
    // Mussa only opened the card in which César asked for a review: the review's authorship stays César's.
    expect(h.stamps).toEqual([]);

    socket.emit("message", Buffer.from(`{"type":"interrupt"}`));
    expect(h.stamps).toEqual([]);
    socket.emit("message", Buffer.from(`{"type":"user","text":"corrige o que o review apontou"}`));
    expect(h.stamps).toEqual(["u-mussa"]);
    socket.close();
  });
});

describe("/api/cards/:id/sdk — a marca human-active guarda quem escreveu", () => {
  it.each([
    ["a mensagem", `{"type":"user","text":"corrige o que o review apontou"}`],
    ["o /btw, que não troca o autor do card", `{"type":"btw","id":"b1","question":"o que falta?"}`],
    ["a edição de uma mensagem", `{"type":"edit_user","original":"corrige","text":"corrige o review"}`],
  ])("%s carimba a marca com a pessoa do socket", async (_frame, raw) => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.emit("message", Buffer.from(raw));
    await vi.waitFor(() => expect(h.humanActiveStamps).toEqual([{ cardId: CARD, userId: "u-mussa" }]));
    socket.close();
  });
});

/**
 * "O contexto não aparece… eu preciso mandar mensagem para aparecer" (production, 2026-11-16): the reading lived
 * only in the back's memory, and the deploy (the merge of the card's own PR included) wiped it. The route reads the
 * one on disk before bringing the driver up, so the first frame already carries the meter.
 */
describe("/api/cards/:id/sdk — o medidor de contexto depois do deploy", () => {
  const meterFrames = (socket: FakeSocket) =>
    socket.sent.map((s) => JSON.parse(s) as { type: string }).filter((e) => e.type === "context_usage");
  const reading = { sessionId: "s-1", info: { usedTokens: 52_000, maxTokens: 200_000, percent: 26 } };

  it("card que retoma a sessão da leitura gravada mostra o medidor sem mandar mensagem", async () => {
    h.resumeId = "s-1";
    h.rememberedContext = reading;
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });

    expect(meterFrames(socket)).toEqual([{ type: "context_usage", ...reading.info }]);
    socket.close();
  });

  it("a leitura de outra sessão não aparece", async () => {
    h.resumeId = "s-2";
    h.rememberedContext = reading;
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });

    expect(meterFrames(socket)).toEqual([]);
    socket.close();
  });
});

describe("/api/cards/:id/sdk — avisos de falha do vibehub no chat do card", () => {
  it("o chat abre o stream de avisos do card com o papel de quem conectou e fecha junto com o socket", async () => {
    const handler = await captureHandler();
    const socket = fakeSocket();
    h.install?.resolve();
    await handler(socket as unknown as WebSocket, { params: { id: CARD } });

    expect(h.noticeStreams).toEqual([{ cardId: CARD, viewerIsOwner: false, stopped: false }]);
    expect(socket.sent.map((s) => JSON.parse(s) as { type: string }).filter((e) => e.type === "platform_failures")).toHaveLength(1);
    socket.close();
    expect(h.noticeStreams[0]!.stopped).toBe(true);
  });
});
