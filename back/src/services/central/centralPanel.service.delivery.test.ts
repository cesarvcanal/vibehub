import { describe, expect, it, vi } from "vitest";
import { createCentralWorld, type CentralWorld } from "../../testkit/centralWorld.fixture.js";

const OPTIONS = ["Ship it (recommended)", "Hold"];

const panelWrites = { failing: false };

vi.mock("../../store/atomicWrite.js", async () => {
  const actual = await vi.importActual<typeof import("../../store/atomicWrite.js")>("../../store/atomicWrite.js");
  return {
    ...actual,
    writeFileAtomic: (file: string, text: string) => {
      if (panelWrites.failing && file.endsWith("central-panel.json")) return Promise.reject(new Error("disk full"));
      return actual.writeFileAtomic(file, text);
    },
  };
});

async function createPanelWorld() {
  panelWrites.failing = false;
  const world = await createCentralWorld();
  const { centralPanelService, ANSWER_CLAIM_TTL_MS } = await import("./centralPanel.service.js");
  const registry = await import("../board/registry.js");
  const central = (await registry.getCard(world.centralId))!;
  return { world, central, panel: centralPanelService, claimTtlMs: ANSWER_CLAIM_TTL_MS };
}

async function createPendency(world: CentralWorld, question = "Ship today?"): Promise<string> {
  const created = await world.callTool("vibehub_central_pendency_create", { card: world.centralId, question, options: OPTIONS, blocks: "Release" });
  return (created.pendency as { id: string }).id;
}

function slowDelivery() {
  const delivered: string[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  return {
    delivered,
    started: started.promise,
    finish: () => gate.resolve(),
    fail: (reason: string) => gate.reject(new Error(reason)),
    deliver: (message: string) => {
      delivered.push(message);
      started.resolve();
      return gate.promise;
    },
  };
}

describe("resposta entregue exatamente uma vez", () => {
  it("entrega mais lenta que o prazo da reserva: o segundo clique é recusado e só uma mensagem chega à conversa", async () => {
    const { world, central, panel, claimTtlMs } = await createPanelWorld();
    const pendencyId = await createPendency(world);
    const slow = slowDelivery();
    const firstAnswer = panel.answerPendency(central, pendencyId, OPTIONS[0], slow.deliver);
    await slow.started;
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt + claimTtlMs * 10);
    const secondDelivery = vi.fn(async () => undefined);

    await expect(panel.answerPendency(central, pendencyId, OPTIONS[1], secondDelivery)).rejects.toThrow("this pendency is being answered right now");

    clock.mockRestore();
    slow.finish();
    expect((await firstAnswer).answer).toBe(OPTIONS[0]);
    expect(secondDelivery).not.toHaveBeenCalled();
    expect(slow.delivered).toHaveLength(1);
  });

  it("a gravação final falha depois da entrega: a pendência aparece respondida, o segundo clique não entrega de novo e a resposta é gravada na escrita seguinte", async () => {
    const { world, central, panel } = await createPanelWorld();
    const pendencyId = await createPendency(world);
    const deliver = vi.fn(async () => {
      panelWrites.failing = true;
    });

    await expect(panel.answerPendency(central, pendencyId, OPTIONS[0], deliver)).rejects.toThrow(/reached the conversation.*disk full/);

    const shown = (await panel.readPanel(world.centralId)).pendencies[0]!;
    expect(shown).toMatchObject({ state: "answered", answer: OPTIONS[0] });
    expect(await panel.countOpenPendencies(world.centralId)).toBe(0);
    const secondDelivery = vi.fn(async () => undefined);
    await expect(panel.answerPendency(central, pendencyId, OPTIONS[1], secondDelivery)).rejects.toThrow();
    expect(secondDelivery).not.toHaveBeenCalled();

    panelWrites.failing = false;
    await expect(panel.answerPendency(central, pendencyId, OPTIONS[1], secondDelivery)).rejects.toThrow("this pendency is no longer open (answered)");
    expect(secondDelivery).not.toHaveBeenCalled();
    const { readFileSync } = await import("node:fs");
    const { dataPath } = await import("../../config/env.js");
    const stored = JSON.parse(readFileSync(dataPath("central-panel.json"), "utf8")) as { pendencies: Record<string, unknown>[] };
    expect(stored.pendencies[0]).toMatchObject({ state: "answered", answer: OPTIONS[0] });
    expect(stored.pendencies[0]).not.toHaveProperty("answering");
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("a entrega que falha devolve a pendência a aberta, e a tentativa seguinte entrega", async () => {
    const { world, central, panel } = await createPanelWorld();
    const pendencyId = await createPendency(world);
    const slow = slowDelivery();
    const firstAnswer = panel.answerPendency(central, pendencyId, OPTIONS[0], slow.deliver);
    await slow.started;
    slow.fail("no live session");
    await expect(firstAnswer).rejects.toThrow("no live session");

    const retry = vi.fn(async () => undefined);
    expect((await panel.answerPendency(central, pendencyId, OPTIONS[1], retry)).answer).toBe(OPTIONS[1]);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("cancelamento durante a entrega", () => {
  it("o coordenador que cancela com a resposta a caminho é recusado, e a pendência termina respondida", async () => {
    const { world, central, panel } = await createPanelWorld();
    const pendencyId = await createPendency(world);
    const slow = slowDelivery();
    const answering = panel.answerPendency(central, pendencyId, OPTIONS[0], slow.deliver);
    await slow.started;

    const cancelled = await world.callTool("vibehub_central_pendency_cancel", { card: world.centralId, pendency: pendencyId });

    expect(cancelled).toEqual({ error: "this pendency is being answered right now" });
    slow.finish();
    expect(await answering).toMatchObject({ state: "answered", answer: OPTIONS[0] });
    expect((await panel.readPanel(world.centralId)).pendencies[0]).toMatchObject({ state: "answered", answer: OPTIONS[0] });
  });
});
