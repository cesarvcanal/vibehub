import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { createCentralWorld } from "../../testkit/centralWorld.fixture.js";
import { fakeDriverChild } from "../../testkit/fakeDriverChild.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const PANEL_SECTION = "## The panel beside this conversation";

async function createWorldWithFakeAgent() {
  const world = await createCentralWorld();
  const sdkManager = await import("../sdk/manager.js");
  sdkManager.setDriverSpawnerForTesting(() => fakeDriverChild() as never);
  const { startCardDriver } = await import("../sdk/headless.js");
  await vi.waitFor(() => expect(world.runnerScripts.length).toBeGreaterThan(0));
  world.runnerScripts.length = 0;
  return { world, startCardDriver };
}

function scriptsWritingInstructions(runnerScripts: readonly string[]): string[] {
  return runnerScripts.filter((script) => script.includes("CLAUDE.local.md") && script.includes("cat > "));
}

describe("as instruções do coordenador numa central que já existia", () => {
  it("a central criada antes recebe as instruções atuais quando o agente dela é aberto por uma ordem de fora", async () => {
    const { world, startCardDriver } = await createWorldWithFakeAgent();

    await startCardDriver(world.centralId);

    const written = scriptsWritingInstructions(world.runnerScripts);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(PANEL_SECTION);
  });

  it("a central recebe as instruções atuais quando a pessoa abre a conversa e o agente ainda não está no ar", async () => {
    const { world } = await createWorldWithFakeAgent();
    const address = await world.app.listen({ port: 0, host: "127.0.0.1" });
    const conversation = new WebSocket(`${address.replace("http", "ws")}/api/cards/${world.centralId}/sdk`, { headers: { cookie: world.alex.cookie } });
    onTestFinished(() => conversation.terminate());

    await vi.waitFor(() => expect(scriptsWritingInstructions(world.runnerScripts)).toHaveLength(1));

    expect(scriptsWritingInstructions(world.runnerScripts)[0]).toContain(PANEL_SECTION);
  });

  it("com o agente da central já no ar, abrir a conversa de novo não reescreve o arquivo", async () => {
    const { world, startCardDriver } = await createWorldWithFakeAgent();
    await startCardDriver(world.centralId);
    world.runnerScripts.length = 0;

    await startCardDriver(world.centralId);

    expect(scriptsWritingInstructions(world.runnerScripts)).toEqual([]);
  });

  it("card de trabalho não tem o arquivo reescrito ao abrir o agente", async () => {
    const { world, startCardDriver } = await createWorldWithFakeAgent();

    await startCardDriver(world.workCardId);

    expect(scriptsWritingInstructions(world.runnerScripts)).toEqual([]);
  });
});
