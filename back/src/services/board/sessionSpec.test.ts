import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const restartStaggered = vi.fn(async () => ({ restarted: 2, pending: 1, failed: 0 }));
let dir = "";

async function load() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  vi.doMock("./workspace.js", async () => {
    const actual = await vi.importActual<typeof import("./workspace.js")>("./workspace.js");
    return { ...actual, restartStaggered };
  });
  return await import("./sessionSpec.js");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-spec-"));
  restartStaggered.mockClear();
  restartStaggered.mockResolvedValue({ restarted: 2, pending: 1, failed: 0 });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("sessionSpecFingerprint", () => {
  it("is stable, and carries what a session is born with (the test-worker cap among it)", async () => {
    const spec = await load();
    expect(spec.sessionSpecFingerprint()).toBe(spec.sessionSpecFingerprint());
    expect(spec.sessionSpecFingerprint()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the session environment changes", async () => {
    const before = (await load()).sessionSpecFingerprint();
    vi.doMock("../../runtime/testWorkers.script.js", async () => {
      const actual = await vi.importActual<typeof import("../../runtime/testWorkers.script.js")>("../../runtime/testWorkers.script.js");
      return { ...actual, testWorkerExports: () => "export VITEST_MAX_THREADS=3; ", testWorkerTmuxArgs: () => ["-e", "VITEST_MAX_THREADS=3"] };
    });
    const after = (await load()).sessionSpecFingerprint();
    vi.doUnmock("../../runtime/testWorkers.script.js");
    expect(after).not.toBe(before);
  });
  it("changes when the address the status hooks report to changes (VIBEHUB_PUBLIC_URL)", async () => {
    // Every session is born with VIBEHUB_STATUS_URL baked in. A deploy that moves it (a new public
    // URL, the fix for a URL that pointed at a blue/green port) must restart the sessions, or their
    // hooks go on posting to the old address (ECONNREFUSED in production, 2026-10-20).
    const spec = await load();
    const { config } = await import("../../config/env.js"); // the instance the module just loaded reads
    config.publicUrl = "http://10.8.0.25:20003";
    const before = spec.sessionSpecFingerprint();
    config.publicUrl = "http://dev.multi";
    expect(spec.sessionSpecFingerprint()).not.toBe(before);
  });
});

describe("restartSessionsIfSpecChanged", () => {
  it("no recorded fingerprint (sessions from before this existed): staggered restart, then records it", async () => {
    const spec = await load();
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 2, pending: 1 });
    expect(restartStaggered).toHaveBeenCalledWith("deploy");
    const stored = JSON.parse(await readFile(join(dir, "session-spec.json"), "utf8"));
    expect(stored.fingerprint).toBe(spec.sessionSpecFingerprint());
  });

  it("a deploy that did not change the session setup restarts nothing", async () => {
    const spec = await load();
    await spec.restartSessionsIfSpecChanged();
    restartStaggered.mockClear();
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: false, restarted: 0, pending: 0 });
    expect(restartStaggered).not.toHaveBeenCalled();
  });

  it("a sweep that could not end every idle session does not record — the next boot tries again", async () => {
    const spec = await load();
    restartStaggered.mockResolvedValueOnce({ restarted: 1, pending: 0, failed: 2 });
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 1, pending: 0 });
    await expect(readFile(join(dir, "session-spec.json"), "utf8")).rejects.toThrow();
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 2, pending: 1 });
    expect(JSON.parse(await readFile(join(dir, "session-spec.json"), "utf8")).fingerprint).toBe(
      spec.sessionSpecFingerprint(),
    );
  });

  it("a sweep that failed does not record — the next boot tries again — and never throws", async () => {
    const spec = await load();
    restartStaggered.mockRejectedValueOnce(new Error("runner down"));
    await expect(spec.restartSessionsIfSpecChanged()).resolves.toMatchObject({ changed: true, restarted: 0 });
    await expect(readFile(join(dir, "session-spec.json"), "utf8")).rejects.toThrow();
    expect(await spec.restartSessionsIfSpecChanged()).toMatchObject({ changed: true, restarted: 2 });
  });
});

/**
 * The same boot step over the REAL sweep and board, only the runner mocked: the restart used to be
 * best-effort all the way down (`killCardSession` swallows the error), so a runner unreachable at
 * boot came back as `restarted: 0` and the fingerprint was recorded anyway — the idle cards stayed
 * on the old setup (a dead VIBEHUB_STATUS_URL, 20/10) and no later boot ever looked again (#273).
 */
describe("restartSessionsIfSpecChanged — real sweep, runner mocked", () => {
  let runScript: ReturnType<typeof vi.fn>;

  async function loadReal() {
    vi.resetModules();
    vi.doUnmock("./workspace.js");
    vi.doMock("../../runtime/host.js", async () => ({
      ...(await vi.importActual<typeof import("../../runtime/host.js")>("../../runtime/host.js")),
      hostExecutor: () => ({ kind: "local", label: "this machine", runScript }),
    }));
    vi.doMock("../github/client.js", () => ({ gitAuthHeaderFor: vi.fn(), tokenFor: vi.fn() }));
    const env = await import("../../config/env.js");
    env.config.dataDir = dir;
    env.config.secretKey = "test-key";
    env.config.runner.container = "vibehub-runner";
    const reg = await import("./registry.js");
    const spec = await import("./sessionSpec.js");
    const project = await reg.createProject({ name: "erp-aux" });
    const card = await reg.createCard({ projectId: project.id, title: "Aberto" });
    await reg.applyOpenTerminal(card.id); // a live session, idle
    return { spec, card };
  }

  beforeEach(() => {
    runScript = vi.fn(async () => ({ stdout: "", stderr: "" }));
  });
  afterEach(() => {
    vi.doUnmock("../../runtime/host.js");
    vi.doUnmock("../github/client.js");
  });

  it("a runner unreachable at boot leaves the fingerprint unrecorded, and the next boot restarts the card", async () => {
    const { spec, card } = await loadReal();
    runScript.mockRejectedValue(new Error("ssh: connect to host timed out"));

    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 0, pending: 0 });
    await expect(readFile(join(dir, "session-spec.json"), "utf8")).rejects.toThrow();

    runScript.mockReset();
    runScript.mockResolvedValue({ stdout: "", stderr: "" });
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 1, pending: 0 });
    expect(String(runScript.mock.calls[0]![0])).toContain(`tmux kill-session -t '${card.tmuxSession}'`);
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: false, restarted: 0, pending: 0 });
  });

  it("a reachable runner records the fingerprint, whether or not the session was still there", async () => {
    // The kill script ends a missing session with `|| true` and still reports it ended, so "nothing
    // to kill" never reaches the sweep as a failure: only a runner that was not reached holds it back.
    const { spec } = await loadReal();
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: true, restarted: 1, pending: 0 });
    expect(await spec.restartSessionsIfSpecChanged()).toEqual({ changed: false, restarted: 0, pending: 0 });
  });
});
