import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { EventEmitter } from "node:events";

const CARD = "eeee498d-98dd-44b6-97ee-c06a181c3769";

const h = vi.hoisted(() => ({
  install: null as null | { promise: Promise<void>; resolve: () => void },
  installCalls: 0,
  cardRemoved: false,
  pushBranch: undefined as string | undefined,
}));

vi.mock("../board/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../board/registry.js")>()),
  getCard: () => Promise.resolve(h.cardRemoved ? undefined : { id: CARD, projectId: "p1", worktreeSlug: "t", pushBranch: h.pushBranch }),
  getProject: () => Promise.resolve({ id: "p1" }),
  effectiveAccountSlug: () => undefined,
}));
vi.mock("./driver.js", () => ({
  installCardSdkDriver: () => {
    h.installCalls += 1;
    return h.install?.promise ?? Promise.resolve();
  },
  sdkDriverCommand: () => Promise.resolve({ file: "bash", args: ["-lc", "docker exec -i runner node sdk-driver.mjs"] }),
}));
vi.mock("../board/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../board/workspace.js")>()),
  restoreMissingWorkspace: () => Promise.resolve(false),
  reapplyCardIdentity: () => Promise.resolve(),
}));
vi.mock("../../runtime/host.js", () => ({
  hostExecutor: () => ({ runScript: () => Promise.resolve({ stdout: "" }) }),
}));
vi.mock("../maestro/cardSession.js", () => ({ transcriptDirFor: () => "/root/.claude/projects/t" }));
vi.mock("./lastContext.js", () => ({
  readLastContext: () => Promise.resolve(null),
  saveLastContext: () => Promise.resolve(),
}));

const { startCardDriver } = await import("./headless.js");
const { hasDriverSession, resetSdkSessionsForTesting, setDriverSpawnerForTesting } = await import("./manager.js");
const { purgeMarkService } = await import("../board/purgeMark.service.js");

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

const spawned = { count: 0 };

beforeEach(() => {
  spawned.count = 0;
  h.installCalls = 0;
  h.cardRemoved = false;
  h.pushBranch = undefined;
  const pendingInstall = Promise.withResolvers<void>();
  h.install = { promise: pendingInstall.promise, resolve: () => pendingInstall.resolve() };
  setDriverSpawnerForTesting(() => {
    spawned.count += 1;
    return fakeChild() as never;
  });
});

afterEach(() => {
  resetSdkSessionsForTesting();
  setDriverSpawnerForTesting(null);
});

describe("startCardDriver — o card apagado enquanto o driver é preparado", () => {
  it.each([
    { when: "já saiu do board", startPurge: () => { h.cardRemoved = true; } },
    { when: "ainda está no board, com a exclusão parando previews e navegador", startPurge: () => { onTestFinished(purgeMarkService.markBeingPurged(CARD)); } },
  ])("a ordem de fora do board não sobe driver para um card que $when", async ({ startPurge }) => {
    const start = startCardDriver(CARD);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.installCalls).toBe(1);
    startPurge();
    h.install?.resolve();

    await expect(start).rejects.toThrow("card not found");
    expect(spawned.count).toBe(0);
    expect(hasDriverSession(CARD)).toBe(false);
  });

  it("o card que segue no board ganha o driver", async () => {
    h.install?.resolve();
    await startCardDriver(CARD);
    expect(spawned.count).toBe(1);
    expect(hasDriverSession(CARD)).toBe(true);
  });
});

describe("startCardDriver — o /code-review digitado segue o tipo do card", () => {
  it.each([
    { kind: "comum", pushBranch: undefined, allowBuiltinCodeReview: false },
    { kind: "de análise de PR", pushBranch: "feat/x", allowBuiltinCodeReview: true },
  ])("a ordem de fora do board num card $kind abre a sessão sabendo se o comando embutido roda sem desvio", async ({ pushBranch, allowBuiltinCodeReview }) => {
    h.pushBranch = pushBranch;
    h.install?.resolve();
    const session = await startCardDriver(CARD);
    expect(session.allowBuiltinCodeReview).toBe(allowBuiltinCodeReview);
  });
});
