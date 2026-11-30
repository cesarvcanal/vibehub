import { describe, it, expect, vi } from "vitest";

const { failBootOnlyImport } = vi.hoisted(() => ({
  failBootOnlyImport: (): never => { throw new Error("a boot-only background task was loaded by the server module"); },
}));

vi.mock("./services/reaper/tmpSweep.js", failBootOnlyImport);
vi.mock("./services/platformFailures/watch.js", failBootOnlyImport);
vi.mock("./services/sdk/resume.js", failBootOnlyImport);
vi.mock("./services/sdk/backupAccountSwitch.js", failBootOnlyImport);
vi.mock("./services/board/sessionSpec.js", failBootOnlyImport);

describe("módulo do servidor", () => {
  it("montar o servidor não carrega as tarefas de fundo que só o boot dispara, para a mudança numa delas não selecionar os testes de rota", async () => {
    const { buildServer } = await import("./server.js");

    expect(buildServer).toBeTypeOf("function");
  }, 60_000);
});
