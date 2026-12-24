import { describe, it, expect, vi } from "vitest";
import { createExternalAssistantWorld, type ExternalAssistantWorld } from "../testkit/externalAssistant.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const UPDATE = "vibehub_update_card";
const PAUSE = "vibehub_pause_card";
const HIBERNATE = "vibehub_hibernate_card";
const RESTART = "vibehub_restart_card";
const OPEN = "vibehub_open_card";
const READY_PROMPT = "│ > │\n  ⏵⏵ bypass permissions on";

async function runnerWithClaudeReady(script: string) {
  if (script.includes("list-panes")) return { stdout: "bash\nclaude\n", stderr: "" };
  if (script.includes("capture-pane")) return { stdout: READY_PROMPT, stderr: "" };
  return { stdout: "", stderr: "" };
}

async function openSessionOf(cardId: string): Promise<void> {
  const registry = await import("../services/board/registry.js");
  await registry.applyOpenTerminal(cardId);
}

async function cardOnBoard(world: ExternalAssistantWorld, cardId: string): Promise<Record<string, unknown>> {
  return (await world.app.inject({ method: "GET", url: `/api/cards/${cardId}`, headers: { cookie: world.ownerCookie } })).json().card as Record<string, unknown>;
}

function sessionKills(world: ExternalAssistantWorld): string[] {
  return world.runnerScripts.filter((script) => script.includes("kill-session"));
}

describe.each([
  [UPDATE, { title: "renamed from outside" }],
  [PAUSE, {}],
  [HIBERNATE, {}],
  [RESTART, {}],
])("%s: só quem pode trabalhar no card muda o card", (tool, toolArguments) => {
  it("o membro não alcança o card que não foi compartilhado: not found, e nada muda", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.privateCardId);
    const cardBefore = await cardOnBoard(world, world.privateCardId);

    const refused = await world.callAs(world.member.id, tool, { cardId: world.privateCardId, ...toolArguments });

    expect(refused).toEqual({ error: "card not found" });
    expect(await cardOnBoard(world, world.privateCardId)).toEqual(cardBefore);
    expect(sessionKills(world)).toEqual([]);
  });

  it("o card compartilhado só para ver recusa a mudança, e nada muda", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.viewCardId);
    const cardBefore = await cardOnBoard(world, world.viewCardId);

    const refused = await world.callAs(world.member.id, tool, { cardId: world.viewCardId, ...toolArguments });

    expect(refused).toEqual({ error: "this card is shared with you read-only" });
    expect(await cardOnBoard(world, world.viewCardId)).toEqual(cardBefore);
    expect(sessionKills(world)).toEqual([]);
  });

  it("a recusa volta marcada como erro da ferramenta", async () => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.member.id);

    const refused = await client.callTool({ name: tool, arguments: { cardId: world.privateCardId, ...toolArguments } });

    expect(refused.isError).toBe(true);
  });
});

describe("vibehub_update_card: renomear e trocar o modelo, como na tela do card", () => {
  it("o membro com o card para trabalhar renomeia, e o board mostra o título novo", async () => {
    const world = await createExternalAssistantWorld();

    const updated = await world.callAs(world.member.id, UPDATE, { cardId: world.workCardId, title: "invoice export" });

    expect(updated).toMatchObject({ cardId: world.workCardId, title: "invoice export", session: "none" });
    expect((await cardOnBoard(world, world.workCardId)).title).toBe("invoice export");
  });

  it("trocar o modelo de um card com sessão parada reinicia a sessão para ele valer", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.workCardId);

    const updated = await world.callAs(world.member.id, UPDATE, { cardId: world.workCardId, model: "opus", effort: "high" });

    expect(updated).toMatchObject({ model: "opus", effort: "high", session: "restarted" });
    expect(await cardOnBoard(world, world.workCardId)).toMatchObject({ model: "opus", effort: "high" });
    expect(sessionKills(world)).toHaveLength(1);
  });

  it("trocar o modelo de um card no meio de um turno não interrompe: fica pendente", async () => {
    const world = await createExternalAssistantWorld();
    const registry = await import("../services/board/registry.js");
    await openSessionOf(world.workCardId);
    await registry.applyCardStatus(world.workCardId, "working");

    const updated = await world.callAs(world.member.id, UPDATE, { cardId: world.workCardId, model: "sonnet" });

    expect(updated).toMatchObject({ model: "sonnet", session: "pending" });
    expect(sessionKills(world)).toEqual([]);
  });

  it("null tira o modelo fixado e o card volta ao padrão da conta", async () => {
    const world = await createExternalAssistantWorld();
    await world.callAs(world.ownerId, UPDATE, { cardId: world.workCardId, model: "opus" });

    const cleared = await world.callAs(world.ownerId, UPDATE, { cardId: world.workCardId, model: null });

    expect(cleared).toMatchObject({ model: null, session: "none" });
    expect((await cardOnBoard(world, world.workCardId)).model).toBeUndefined();
  });

  it("chamada sem nada para mudar é recusada", async () => {
    const world = await createExternalAssistantWorld();

    expect(await world.callAs(world.ownerId, UPDATE, { cardId: world.workCardId })).toEqual({ error: "nothing to change — pass title, model or effort" });
  });

  it.each([
    ["a conta Claude", { accountSlug: "other-account" }],
    ["a branch", { branch: "main" }],
    ["a coluna", { column: "done" }],
    ["um modelo que não existe", { model: "gpt" }],
  ])("%s não se troca por aqui, nem pelo dono: a chamada é recusada e o card fica igual", async (_field, patch) => {
    const world = await createExternalAssistantWorld();
    const cardBefore = await cardOnBoard(world, world.workCardId);
    const { client } = await world.connectAs(world.ownerId);

    const refused = await client.callTool({ name: UPDATE, arguments: { cardId: world.workCardId, ...patch } });

    expect(refused.isError).toBe(true);
    expect(await cardOnBoard(world, world.workCardId)).toEqual(cardBefore);
  });
});

describe("vibehub_pause_card: o card para de rodar sem perder a conversa", () => {
  it("card parado pausa na hora: vai para Paused e a sessão é encerrada", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.workCardId);

    const paused = await world.callAs(world.member.id, PAUSE, { cardId: world.workCardId });

    expect(paused).toMatchObject({ cardId: world.workCardId, column: "paused", situation: "paused", liveSession: false, paused: true, pendingPause: false });
    expect((await cardOnBoard(world, world.workCardId)).pausedAt).toBeGreaterThan(0);
    expect(sessionKills(world).length).toBeGreaterThan(0);
  });

  it("card no meio de um turno não é interrompido: a pausa fica pendente e a sessão continua", async () => {
    const world = await createExternalAssistantWorld({
      runScript: async (script) => {
        const sessions = [...script.matchAll(/'(card-[0-9a-f]+)'/g)].map((match) => match[1]);
        return { stdout: script.includes("esc to interrupt") ? sessions.map((session) => `${session} busy`).join("\n") : "", stderr: "" };
      },
    });
    const registry = await import("../services/board/registry.js");
    await openSessionOf(world.workCardId);
    await registry.applyCardStatus(world.workCardId, "working");

    const paused = await world.callAs(world.member.id, PAUSE, { cardId: world.workCardId });

    expect(paused).toMatchObject({ column: "paused", liveSession: true, paused: false, pendingPause: true });
    expect(sessionKills(world)).toEqual([]);
  });

  it("pausar duas vezes não muda nada na segunda", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.workCardId);
    await world.callAs(world.ownerId, PAUSE, { cardId: world.workCardId });
    const pausedAt = (await cardOnBoard(world, world.workCardId)).pausedAt;

    const pausedAgain = await world.callAs(world.ownerId, PAUSE, { cardId: world.workCardId });

    expect(pausedAgain).toMatchObject({ paused: true, column: "paused" });
    expect((await cardOnBoard(world, world.workCardId)).pausedAt).toBe(pausedAt);
  });

  it("card nunca aberto não tem o que pausar", async () => {
    const world = await createExternalAssistantWorld();

    const refused = await world.callAs(world.ownerId, PAUSE, { cardId: world.workCardId });

    expect(refused).toEqual({ error: "card was never opened — there is no session to pause" });
    expect((await cardOnBoard(world, world.workCardId)).column).toBe("backlog");
  });

  it("o card pausado volta com vibehub_open_card, como a descrição da pausa diz", async () => {
    const world = await createExternalAssistantWorld({ runScript: runnerWithClaudeReady });
    await openSessionOf(world.workCardId);
    await world.callAs(world.member.id, PAUSE, { cardId: world.workCardId });

    const opened = await world.callAs(world.member.id, OPEN, { cardId: world.workCardId });

    expect(opened).toMatchObject({ opened: true });
    expect(await cardOnBoard(world, world.workCardId)).toMatchObject({ column: "waiting" });
    expect((await cardOnBoard(world, world.workCardId)).pausedAt).toBeFalsy();
  });
});

describe("vibehub_hibernate_card: a sessão dorme e o card fica onde está", () => {
  it("card parado hiberna sem mudar de coluna", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.workCardId);
    const columnBefore = (await cardOnBoard(world, world.workCardId)).column;

    const hibernated = await world.callAs(world.member.id, HIBERNATE, { cardId: world.workCardId });

    expect(hibernated).toMatchObject({ cardId: world.workCardId, column: columnBefore, liveSession: false, hibernated: true });
    expect((await cardOnBoard(world, world.workCardId)).hibernatedAt).toBeGreaterThan(0);
    expect(sessionKills(world).length).toBeGreaterThan(0);
  });

  it.each([
    ["nunca aberto", async () => undefined],
    ["trabalhando num turno", async (cardId: string) => {
      const registry = await import("../services/board/registry.js");
      await openSessionOf(cardId);
      await registry.applyCardStatus(cardId, "working");
    }],
  ])("card %s não é hibernado e a resposta diz isso, sem erro", async (_state, prepareCard) => {
    const world = await createExternalAssistantWorld();
    await prepareCard(world.workCardId);

    const left = await world.callAs(world.ownerId, HIBERNATE, { cardId: world.workCardId });

    expect(left).toMatchObject({ cardId: world.workCardId, hibernated: false });
    expect(sessionKills(world)).toEqual([]);
  });
});

describe("vibehub_restart_card: a sessão é encerrada e o card não sai do lugar", () => {
  it("encerra a sessão do card sem mudar a coluna", async () => {
    const world = await createExternalAssistantWorld();
    await openSessionOf(world.workCardId);
    const cardBefore = await cardOnBoard(world, world.workCardId);

    const restarted = await world.callAs(world.member.id, RESTART, { cardId: world.workCardId });

    expect(restarted).toMatchObject({ cardId: world.workCardId, column: cardBefore.column, restarted: true });
    expect(sessionKills(world)).toHaveLength(1);
    expect((await cardOnBoard(world, world.workCardId)).column).toBe(cardBefore.column);
  });
});

describe("o que as ferramentas de ciclo de vida declaram ao aplicativo", () => {
  it.each([
    [UPDATE, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }],
    [PAUSE, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }],
    [HIBERNATE, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }],
    [RESTART, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
  ])("%s declara o efeito que tem", async (tool, declaredEffect) => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.ownerId);

    expect((await client.listTools()).tools.find((listed) => listed.name === tool)?.annotations).toEqual(declaredEffect);
  });

  it("não existe ferramenta para apagar card", async () => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.ownerId);

    const toolNames = (await client.listTools()).tools.map((tool) => tool.name);

    expect(toolNames.filter((name) => /delete|remove|purge/.test(name))).toEqual([]);
  });
});
