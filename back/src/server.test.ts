import { describe, it, expect, vi, onTestFinished } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";

const { failBootOnlyImport } = vi.hoisted(() => ({
  failBootOnlyImport: (): never => { throw new Error("a boot-only background task was loaded by the server module"); },
}));

vi.mock("./services/reaper/tmpSweep.js", failBootOnlyImport);
vi.mock("./services/platformFailures/watch.js", failBootOnlyImport);
vi.mock("./services/sdk/resume.js", failBootOnlyImport);
vi.mock("./services/sdk/backupAccountSwitch.js", failBootOnlyImport);
vi.mock("./services/board/sessionSpec.js", failBootOnlyImport);

const SERVER_IMPORT_TIMEOUT_MS = 60_000;

describe("módulo do servidor", () => {
  it("montar o servidor não carrega tmpSweep, a vigia de falhas, a retomada do SDK, a troca de conta reserva nem o reinício por spec, para a mudança num deles não selecionar os testes de rota", async () => {
    const { buildServer } = await import("./server.js");

    expect(buildServer).toBeTypeOf("function");
  }, SERVER_IMPORT_TIMEOUT_MS);

  it("o websocket não negocia compressão por mensagem, que só soma latência aos quadros minúsculos do terminal", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vibehub-server-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const env = await import("./config/env.js");
    env.config.dataDir = dataDir;
    const { buildServer } = await import("./server.js");
    const app = await buildServer();
    onTestFinished(() => app.close());
    app.get("/api/__test/ws", { websocket: true }, (socket) => { socket.send("hi"); });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/__test/ws`, { perMessageDeflate: true });
    onTestFinished(() => ws.close());
    await new Promise<void>((resolve, reject) => { ws.on("open", () => resolve()); ws.on("error", reject); });

    expect(ws.extensions).toBe("");
  }, SERVER_IMPORT_TIMEOUT_MS);
});
