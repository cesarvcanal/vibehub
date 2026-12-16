import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeDriverChild, type FakeDriverChild } from "../../testkit/fakeDriverChild.js";
import { FakeSocket } from "../../testkit/fakeSocket.js";
import { mockHostExecutor } from "../../testkit/fakeHost.js";

vi.setConfig({ testTimeout: 30_000 });

const LIVE_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-NEW", refreshToken: "rt", expiresAt: Date.now() + 8 * 3_600_000 } });
const EXPIRED_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-OLD", refreshToken: "rt", expiresAt: Date.now() - 60_000 } });
const USAGE_BODY = { seven_day: { utilization: 12, resets_at: "2026-12-20T00:00:00Z" } };

async function boot() {
  const dir = await mkdtemp(join(tmpdir(), "vibehub-account-login-"));
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir;
  env.config.runner.container = "vibehub-runner";
  const credentialsInRunner = { stdout: EXPIRED_LOGIN };
  mockHostExecutor(vi.fn(async () => ({ stdout: credentialsInRunner.stdout, stderr: "" })));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => USAGE_BODY, headers: new Headers() })));
  const manager = await import("../sdk/manager.js");
  const registry = await import("../board/registry.js");
  const usage = await import("./usage.js");
  const { accountLoginService } = await import("./accountLogin.service.js");
  const spawned: FakeDriverChild[] = [];
  manager.setDriverSpawnerForTesting(() => {
    const child = fakeDriverChild();
    spawned.push(child);
    return child as never;
  });
  onTestFinished(async () => {
    manager.resetSdkSessionsForTesting();
    manager.setDriverSpawnerForTesting(null);
    vi.unstubAllGlobals();
    vi.doUnmock("../../runtime/host.js");
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  for (const name of ["mussa", "albert"]) await registry.createAccount({ name });
  const project = await registry.createProject({ name: "vibehub" });

  const openChatWithLostLogin = async (accountSlug: string | undefined) => {
    const card = await registry.createCard({ projectId: project.id, title: `card ${accountSlug ?? "default"}` }, accountSlug ? { accountSlug } : {});
    const session = manager.ensureDriverSession({ cardId: card.id, label: card.worktreeSlug, command: { file: "docker", args: ["exec"] } });
    const socket = new FakeSocket();
    manager.attachSocket(session, socket as never);
    spawned.at(-1)!.stdout.emit("data", Buffer.from(JSON.stringify({ type: "login_failed" }) + "\n"));
    const restoredFrames = () => socket.sent.filter((frame) => (JSON.parse(frame) as { type: string }).type === "login_restored");
    return { card, restoredFrames };
  };
  return { accountLoginService, usage, credentialsInRunner, openChatWithLostLogin };
}

describe("accountLoginService.confirmLogin — o login refeito no modal", () => {
  it("login válido apaga a faixa de login perdido só dos cards daquela conta", async () => {
    const { accountLoginService, credentialsInRunner, openChatWithLostLogin } = await boot();
    const mussaCard = await openChatWithLostLogin("mussa");
    const albertCard = await openChatWithLostLogin("albert");
    credentialsInRunner.stdout = LIVE_LOGIN;

    expect(await accountLoginService.confirmLogin("mussa")).toEqual({ loggedIn: true });
    expect(mussaCard.restoredFrames()).toHaveLength(1);
    expect(albertCard.restoredFrames()).toHaveLength(0);
  });

  it("a conta padrão alcança os cards que rodam sem conta escolhida", async () => {
    const { accountLoginService, credentialsInRunner, openChatWithLostLogin } = await boot();
    const defaultCard = await openChatWithLostLogin(undefined);
    credentialsInRunner.stdout = LIVE_LOGIN;

    expect(await accountLoginService.confirmLogin("default")).toEqual({ loggedIn: true });
    expect(defaultCard.restoredFrames()).toHaveLength(1);
  });

  it("login com data válida que a Anthropic recusa (revogado) deixa a faixa como está", async () => {
    const { accountLoginService, credentialsInRunner, openChatWithLostLogin } = await boot();
    const mussaCard = await openChatWithLostLogin("mussa");
    credentialsInRunner.stdout = LIVE_LOGIN;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: { type: "authentication_error" } }), headers: new Headers() })));

    expect(await accountLoginService.confirmLogin("mussa")).toEqual({ loggedIn: false });
    expect(mussaCard.restoredFrames()).toHaveLength(0);
  });

  it("login que não foi concluído deixa a faixa como está", async () => {
    const { accountLoginService, openChatWithLostLogin } = await boot();
    const mussaCard = await openChatWithLostLogin("mussa");

    expect(await accountLoginService.confirmLogin("mussa")).toEqual({ loggedIn: false });
    expect(mussaCard.restoredFrames()).toHaveLength(0);
  });

  it("login válido faz o limite de uso da conta ser lido de novo na hora, sem esperar o cache", async () => {
    const { accountLoginService, usage, credentialsInRunner } = await boot();
    credentialsInRunner.stdout = JSON.stringify({ mcpOAuth: {} });
    expect((await usage.accountUsage("mussa")).error).toBe("no_credentials");
    credentialsInRunner.stdout = LIVE_LOGIN;

    await accountLoginService.confirmLogin("mussa");
    expect((await usage.accountUsage("mussa")).sevenDay?.utilization).toBe(12);
  });
});
