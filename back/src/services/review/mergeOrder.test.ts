import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_START_GRACE_MS } from "../maestro/ciGate.service.js";
import type { DeliverOpts, DeliverResult } from "../maestro/deliver.js";
import type { SendResult } from "../maestro/maestro.js";

const PR = "https://github.com/acme/widgets/pull/7";
const SHA = "c".repeat(40);
const NEW_HEAD = "e".repeat(40);
const ORDERED_AT = 1_000_000;
const deliverAnswers: Array<DeliverResult | Error> = [];
const deliver = vi.fn<(cardId: string, opts?: DeliverOpts) => Promise<DeliverResult>>(async () => {
  const answer = deliverAnswers.shift() ?? queued();
  if (answer instanceof Error) throw answer;
  return answer;
});
const sendToTerminal = vi.fn<typeof import("../maestro/maestro.js").sendToTerminal>();
const typedIntoCard = (cardId: string): SendResult => ({ sent: true, cardId, title: "Docs", project: "widgets", route: "sdk-driver" });

const queued = (): DeliverResult => ({ prUrl: PR, merged: false, reason: "merge_queued", branch: "main", cardBranch: "card/x", queuedSha: SHA });
const answer = (over: Partial<DeliverResult>): DeliverResult => ({ prUrl: PR, merged: false, reason: "gate", branch: "main", cardBranch: "card/x", ...over });

const dir = { path: "" };

async function load() {
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dir.path;
  vi.doMock("../maestro/deliver.js", async () => ({
    ...(await vi.importActual<typeof import("../maestro/deliver.js")>("../maestro/deliver.js")),
    deliver,
  }));
  vi.doMock("../maestro/maestro.js", async () => ({
    ...(await vi.importActual<typeof import("../maestro/maestro.js")>("../maestro/maestro.js")),
    sendToTerminal,
  }));
  const registry = await import("../board/registry.js");
  registry.resetForTesting();
  return {
    registry,
    events: await import("../events/cardEvents.js"),
    reviews: await import("./store.js"),
    mergeOrder: await import("./mergeOrder.js"),
    logger: (await import("../../utils/logger.js")).logger,
  };
}

async function cardWithOrder(over: { analysis?: boolean } = {}) {
  const modules = await load();
  await modules.registry.addGithubConnection({ id: "CONN_MUSSA", login: "wellesley-mussolini" });
  const project = await modules.registry.createProject({ name: "widgets" });
  const card = over.analysis
    ? await modules.registry.createAnalysisCard({ projectId: project.id, accountSlug: undefined, prBranch: "feat-7", title: "Análise PR #7" })
    : await modules.registry.createCard({ projectId: project.id, title: "Docs" });
  await modules.registry.saveMergeOrder(card.id, {
    sha: SHA, target: "main", prUrl: PR, orderedBy: "mussa", connectionId: "CONN_MUSSA", orderedAt: ORDERED_AT,
  });
  return { ...modules, card };
}

const CI_WORKFLOW = "on:\n  pull_request:\n";
const RUNNING_CI = { id: 1, name: "CI", status: "in_progress", conclusion: null as string | null, run_attempt: 1, event: "pull_request", html_url: "https://github.com/acme/widgets/actions/runs/1" };

async function cardWithOrderInRepo(repo: { workflowText: string | null; runs: (typeof RUNNING_CI)[] | "forbidden" }) {
  const modules = await cardWithOrder();
  const vault = await import("../../secrets/vault.js");
  await vault.secretSet("GITHUB_TOKEN_CONN_MUSSA", "ghp_" + "M".repeat(36));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/actions/runs?") && repo.runs === "forbidden") return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
    if (url.includes("/actions/runs?")) return new Response(JSON.stringify({ workflow_runs: repo.runs }), { status: 200 });
    if (repo.workflowText === null) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (url.includes("/actions/workflows?")) return new Response(JSON.stringify({ workflows: [] }), { status: 200 });
    if (url.endsWith("/pulls/7")) return new Response(JSON.stringify({ created_at: "2026-01-01T00:00:00Z" }), { status: 200 });
    if (url.includes("/contents/.github/workflows?")) {
      return new Response(JSON.stringify([{ type: "file", name: "ci.yml", path: ".github/workflows/ci.yml" }]), { status: 200 });
    }
    return new Response(JSON.stringify({ content: Buffer.from(repo.workflowText).toString("base64") }), { status: 200 });
  }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return modules;
}

async function messagesOf(events: Awaited<ReturnType<typeof load>>["events"], cardId: string) {
  await events.cardEventsSettled();
  return (await events.eventsAfter(0)).events.filter((event) => event.cardId === cardId && event.kind === "message");
}

beforeEach(async () => {
  dir.path = await mkdtemp(join(tmpdir(), "vibehub-merge-order-"));
  deliver.mockClear();
  sendToTerminal.mockReset();
  sendToTerminal.mockImplementation(async (cardId) => typedIntoCard(cardId));
  deliverAnswers.length = 0;
});
afterEach(async () => {
  vi.doUnmock("../maestro/deliver.js");
  vi.doUnmock("../maestro/maestro.js");
  await rm(dir.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("servidor cumpre a ordem de merge guardada", { timeout: 30_000 }, () => {
  it("relê o PR em merge-only, preso ao commit da ordem, com a conexão de quem mandou", async () => {
    const { mergeOrder, card } = await cardWithOrder();
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).toHaveBeenCalledWith(card.id, {
      authorized: true, mergeOnly: true, expectedHeadSha: SHA, branch: "main", connectionId: "CONN_MUSSA", by: "mussa", queueWhileVerifying: true,
    });
  });

  it("verificação na fila ou rodando: a ordem continua guardada e livre para o próximo ciclo", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const order = (await registry.getCard(card.id))?.mergeOrder;
    expect(order).toMatchObject({ sha: SHA });
    expect(order?.claimedAt).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([]);
  });

  it("verificação verde: mergeia, apaga a ordem, avisa no card e o card vai para Concluído", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliverAnswers.push(answer({ merged: true, reason: "merged" }));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const after = await registry.getCard(card.id);
    expect(after?.mergeOrder).toBeUndefined();
    expect(after?.column).toBe("done");
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ messageType: "done", text: expect.stringContaining("Mergeado") })]);
  });

  it("PR que outra entrega já mergeou no commit da ordem: apaga a ordem, avisa que já estava mergeado e não acorda o agente", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliverAnswers.push(answer({ merged: true, reason: "merged", alreadyMerged: true }));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const after = await registry.getCard(card.id);
    expect(after?.mergeOrder).toBeUndefined();
    expect(after?.column).toBe("done");
    const messages = await messagesOf(events, card.id);
    expect(messages).toEqual([expect.objectContaining({ messageType: "done", text: expect.stringContaining("já estava mergeado") })]);
    expect(messages[0]?.text).not.toContain("verificação ficou verde");
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it.each([
    ["verificação vermelha", answer({ reason: "gate", output: "FAIL back/x.test.ts" }), "corrija"],
    ["verificação vermelha, com o fim da saída", answer({ reason: "gate", output: "FAIL back/x.test.ts" }), "FAIL back/x.test.ts"],
    [
      "verificação que não chegou a rodar (runner fora), sem mandar só corrigir código",
      answer({ reason: "gate", output: "a verificação não chegou a rodar no runner: container not running" }),
      "se diz que ela não chegou a rodar, resolva o motivo dito",
    ],
    ["PR andou", answer({ reason: "head_moved", output: "o PR está em eeeeeee" }), "voltou para você"],
    ["conflito", answer({ reason: "conflict", output: "o PR tem conflito com main" }), "conflito"],
    ["repo sem verify:changed", answer({ reason: "no_verify_script", output: "adicione o script verify:changed ao package.json" }), "adicione o script verify:changed"],
  ])("%s: apaga a ordem, avisa no card com o motivo e acorda o agente dele com o mesmo aviso", async (_case, result, expectedText) => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliverAnswers.push(result);
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([
      expect.objectContaining({ messageType: "error", severity: "warning", text: expect.stringContaining(expectedText) }),
    ]);
    expect(sendToTerminal).toHaveBeenCalledWith(card.id, expect.stringContaining(expectedText), expect.objectContaining({
      wake: true, requireAgent: true, viaNativeChat: true,
    }));
  });

  describe("commit novo no PR depois da ordem (de quem for)", () => {
    async function cardWithMovedHead(workflowText: string | null) {
      const modules = await cardWithOrderInRepo({ workflowText, runs: [] });
      deliverAnswers.push(answer({ reason: "head_moved", output: "o PR está em eeeeeee", movedToSha: NEW_HEAD }));
      return modules;
    }

    it("repositório com CI: a ordem passa para o commit novo e segue guardada, sem aviso de queda", async () => {
      const { mergeOrder, registry, events, card } = await cardWithMovedHead(CI_WORKFLOW);
      await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
      const order = (await registry.getCard(card.id))?.mergeOrder;
      expect(order).toMatchObject({ sha: NEW_HEAD, orderedBy: "mussa", orderedAt: ORDERED_AT });
      expect(order).not.toHaveProperty("claimedAt");
      expect(await messagesOf(events, card.id)).toEqual([]);
      expect(sendToTerminal).not.toHaveBeenCalled();
    });

    it("repositório com CI: o ciclo seguinte relê o PR preso ao commit novo", async () => {
      const { mergeOrder, card } = await cardWithMovedHead(CI_WORKFLOW);
      await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
      await mergeOrder.runMergeOrders(ORDERED_AT + 120_000);
      expect(deliver).toHaveBeenLastCalledWith(card.id, expect.objectContaining({ expectedHeadSha: NEW_HEAD }));
    });

    it("GitHub falhando ao ler se o repositório tem CI: a ordem fica no commit antigo, solta para o próximo ciclo, sem aviso", async () => {
      const { mergeOrder, registry, events, card } = await cardWithMovedHead(CI_WORKFLOW);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "boom" }), { status: 502 })));
      await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
      const order = (await registry.getCard(card.id))?.mergeOrder;
      expect(order).toMatchObject({ sha: SHA });
      expect(order).not.toHaveProperty("claimedAt");
      expect(await messagesOf(events, card.id)).toEqual([]);
    });

    it("repositório sem CI: a ordem cai como antes, porque o verify:changed roda no commit da worktree do card", async () => {
      const { mergeOrder, registry, card } = await cardWithMovedHead(null);
      await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
      expect(sendToTerminal).toHaveBeenCalledWith(card.id, expect.stringContaining("voltou para você"), expect.anything());
    });
  });

  describe("CI do GitHub que não começa no commit da ordem", () => {
    it("base que ganhou CI depois do último push do PR: passado o prazo de início, a ordem cai e o card é avisado do motivo", async () => {
      const { mergeOrder, registry, events, card } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [] });
      await mergeOrder.runMergeOrders(ORDERED_AT + CI_START_GRACE_MS);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
      expect(await messagesOf(events, card.id)).toEqual([
        expect.objectContaining({ messageType: "error", severity: "warning", text: expect.stringContaining("não começou") }),
      ]);
      expect(sendToTerminal).toHaveBeenCalledWith(card.id, expect.stringContaining("traga a main"), expect.objectContaining({ wake: true }));
    });

    it("verificação do envio toda pulada, com o workflow de PR sem valer: a ordem cai e o motivo cita os testes pulados", async () => {
      const { mergeOrder, registry, events, card } = await cardWithOrderInRepo({
        workflowText: "on:\n  pull_request:\n    types: [labeled]\n",
        runs: [{ ...RUNNING_CI, event: "push", status: "completed", conclusion: "skipped" }],
      });
      await mergeOrder.runMergeOrders(ORDERED_AT + CI_START_GRACE_MS);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
      expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("foi toda pulada") })]);
    });

    it.each([
      ["antes do prazo de início", { workflowText: CI_WORKFLOW, runs: [] }, -1],
      ["com o CI já rodando", { workflowText: CI_WORKFLOW, runs: [RUNNING_CI] }, 0],
      [
        "com o CI do envio rodando e o workflow de PR só na abertura",
        { workflowText: "on:\n  pull_request:\n    types: [opened]\n", runs: [{ ...RUNNING_CI, event: "push" }] },
        0,
      ],
      ["com o CI do PR rodando ao lado de um de push", { workflowText: CI_WORKFLOW, runs: [{ ...RUNNING_CI, event: "push" }, RUNNING_CI] }, 0],
      ["em repositório sem CI, com o verify:changed ainda rodando", { workflowText: null, runs: [] }, 0],
    ])("%s, a ordem segue guardada e sem aviso", async (_case, repo, offsetMs) => {
      const { mergeOrder, registry, events, card } = await cardWithOrderInRepo(repo);
      await mergeOrder.runMergeOrders(ORDERED_AT + CI_START_GRACE_MS + offsetMs);
      const order = (await registry.getCard(card.id))?.mergeOrder;
      expect(order).toMatchObject({ sha: SHA });
      expect(order).not.toHaveProperty("claimedAt");
      expect(await messagesOf(events, card.id)).toEqual([]);
    });

    it("CI de push verde não conta como o CI do PR: a ordem cai do mesmo jeito", async () => {
      const pushRun = { ...RUNNING_CI, event: "push", status: "completed" };
      const { mergeOrder, registry, card } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [pushRun] });
      await mergeOrder.runMergeOrders(ORDERED_AT + CI_START_GRACE_MS);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    });

    it("commit novo no PR recomeça o prazo de início do CI, sem renovar o prazo da ordem", async () => {
      const { mergeOrder, registry, card } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [] });
      const movedAt = ORDERED_AT + CI_START_GRACE_MS;
      deliverAnswers.push(answer({ reason: "head_moved", movedToSha: NEW_HEAD }));
      await mergeOrder.runMergeOrders(movedAt);
      await mergeOrder.runMergeOrders(movedAt + CI_START_GRACE_MS - 1);
      expect((await registry.getCard(card.id))?.mergeOrder).toMatchObject({ sha: NEW_HEAD, orderedAt: ORDERED_AT });
      await mergeOrder.runMergeOrders(movedAt + CI_START_GRACE_MS);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    });
  });

  describe("ordem parada: 30 min sem sair", () => {
    it.each([
      ["a verificação que não termina", { ...queued(), output: "o CI do GitHub está rodando: CI" }, "o CI do GitHub está rodando: CI"],
      ["o erro que se repete ao ler o GitHub", new Error("GitHub returned 403 while reading the commit's workflow runs"), "GitHub returned 403"],
    ])("avisa no card e o agente dele com o motivo (%s), e segue tentando", async (_case, lastAnswer, expectedReason) => {
      const { mergeOrder, registry, events, card } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [RUNNING_CI] });
      deliverAnswers.push(lastAnswer);
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      const order = (await registry.getCard(card.id))?.mergeOrder;
      expect(order).toMatchObject({ sha: SHA });
      expect(order).not.toHaveProperty("claimedAt");
      expect(await messagesOf(events, card.id)).toEqual([
        expect.objectContaining({ messageType: "info", severity: "warning", text: expect.stringContaining(expectedReason) }),
      ]);
      expect(sendToTerminal).toHaveBeenCalledWith(card.id, expect.stringContaining("segue guardada"), expect.objectContaining({ wake: true }));
    });

    it("aviso que não pôde ser gravado sai no ciclo seguinte", async () => {
      const { mergeOrder, events, card } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [RUNNING_CI] });
      vi.spyOn(events, "recordMessage").mockRejectedValueOnce(new Error("store cheio"));
      onTestFinished(() => { vi.restoreAllMocks(); });
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS + 60_000);
      expect(await messagesOf(events, card.id)).toHaveLength(1);
      expect(sendToTerminal).toHaveBeenCalledTimes(1);
    });

    it("merge que saiu e não conseguiu gravar o aviso: o card nunca lê que a ordem está parada, e o aviso do merge sai no ciclo seguinte", async () => {
      const { mergeOrder, registry, events, card } = await cardWithOrder();
      deliverAnswers.push(answer({ merged: true, reason: "merged" }));
      vi.spyOn(events, "recordMessage").mockRejectedValueOnce(new Error("store cheio"));
      onTestFinished(() => { vi.restoreAllMocks(); });
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS + 60_000);
      expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ messageType: "done", text: expect.stringContaining("Mergeado") })]);
      expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
      expect(sendToTerminal).not.toHaveBeenCalled();
    });

    it("ordem cancelada enquanto o servidor conferia o PR: nenhum aviso de ordem parada", async () => {
      const { mergeOrder, registry, events, card } = await cardWithOrder();
      deliver.mockImplementationOnce(async () => {
        await registry.saveMergeOrder(card.id, undefined);
        throw new Error("runner fora do ar");
      });
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      expect(await messagesOf(events, card.id)).toEqual([]);
      expect(sendToTerminal).not.toHaveBeenCalled();
    });

    it("repositório sem CI e conta sem permissão de ler as execuções: o motivo é a verificação na fila, não a permissão", async () => {
      const { mergeOrder, events, card } = await cardWithOrderInRepo({ workflowText: null, runs: "forbidden" });
      deliverAnswers.push({ ...queued(), output: "a verificação está na fila" });
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      const [notice] = await messagesOf(events, card.id);
      expect(notice?.text).toContain("a verificação está na fila");
      expect(notice?.text).not.toContain("403");
    });

    it("erro com credencial e texto longo: o aviso esconde a credencial e corta o texto", async () => {
      const { mergeOrder, events, card } = await cardWithOrder();
      const token = "ghp_" + "S".repeat(36);
      deliverAnswers.push(new Error(`${"x".repeat(20_000)} falhou com ${token}`));
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      const [notice] = await messagesOf(events, card.id);
      expect(notice?.text).toContain("falhou com");
      expect(notice?.text).not.toContain(token);
      expect(notice?.text?.length).toBeLessThan(5_000);
    });

    it("avisa uma vez só por commit, mesmo depois de o servidor reiniciar", async () => {
      const { mergeOrder } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [RUNNING_CI] });
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      const restarted = await load();
      await restarted.mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS + 60_000);
      expect(sendToTerminal).toHaveBeenCalledTimes(1);
    });

    it("commit novo no PR conta os 30 min de novo e volta a avisar", async () => {
      const { mergeOrder } = await cardWithOrderInRepo({ workflowText: CI_WORKFLOW, runs: [RUNNING_CI] });
      const movedAt = ORDERED_AT + mergeOrder.STALLED_NOTICE_MS + 60_000;
      await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.STALLED_NOTICE_MS);
      deliverAnswers.push(answer({ reason: "head_moved", movedToSha: NEW_HEAD }));
      await mergeOrder.runMergeOrders(movedAt);
      await mergeOrder.runMergeOrders(movedAt + mergeOrder.STALLED_NOTICE_MS - 1);
      expect(sendToTerminal).toHaveBeenCalledTimes(1);
      await mergeOrder.runMergeOrders(movedAt + mergeOrder.STALLED_NOTICE_MS);
      expect(sendToTerminal).toHaveBeenCalledTimes(2);
    });
  });

  it("aviso da queda que não pôde ser gravado sai no ciclo seguinte, sem o PR ser conferido nem mergeado de novo", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliverAnswers.push(answer({ output: "FAIL back/x.test.ts" }), answer({ merged: true, reason: "merged" }));
    vi.spyOn(events, "recordMessage").mockRejectedValueOnce(new Error("store cheio"));
    onTestFinished(() => { vi.restoreAllMocks(); });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect((await registry.getCard(card.id))?.mergeOrder).toMatchObject({ sha: SHA });
    await mergeOrder.runMergeOrders(ORDERED_AT + 120_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("FAIL back/x.test.ts") })]);
  });

  it("merge que saiu enquanto a ordem era cancelada: o card é avisado do merge e vai para Concluído", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliver.mockImplementationOnce(async () => {
      await registry.saveMergeOrder(card.id, undefined);
      return answer({ merged: true, reason: "merged" });
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ messageType: "done", text: expect.stringContaining("Mergeado") })]);
    expect((await registry.getCard(card.id))?.column).toBe("done");
  });

  it("ordem dada de novo no mesmo commit que cai pelo mesmo motivo avisa no card outra vez", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    const firstOrder = { ...(await registry.getCard(card.id))!.mergeOrder! };
    const secondOrderedAt = ORDERED_AT + 120_000;
    deliverAnswers.push(answer({ output: "FAIL 1" }), answer({ output: "FAIL 2" }));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    await registry.saveMergeOrder(card.id, { ...firstOrder, orderedAt: secondOrderedAt });
    await mergeOrder.runMergeOrders(secondOrderedAt + 60_000);
    expect(await messagesOf(events, card.id)).toHaveLength(2);
  });

  it("verificação na fila e merge que saiu: nada é digitado no card, que acompanha o PR sozinho", async () => {
    const { mergeOrder } = await cardWithOrder();
    deliverAnswers.push(queued(), answer({ merged: true, reason: "merged" }));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    await mergeOrder.runMergeOrders(ORDERED_AT + 120_000);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("agente do card fora de alcance: a ordem cai, o aviso fica no card e o log diz que ele não foi digitado, não que a ordem volta no próximo ciclo", async () => {
    const { mergeOrder, registry, events, logger, card } = await cardWithOrder();
    deliverAnswers.push(answer({ reason: "gate", output: "FAIL back/x.test.ts" }));
    sendToTerminal.mockRejectedValueOnce(new Error("paused: card pausado de propósito"));
    const warn = vi.spyOn(logger, "warn");
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const warnings = warn.mock.calls.map(([, message]) => message);
    warn.mockRestore();
    expect(warnings).toEqual([expect.stringContaining("not typed into the card")]);
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("FAIL back/x.test.ts") })]);
  });

  it("passou de 6 h: a ordem cai sem rodar nada e o card é avisado", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.MERGE_ORDER_TTL_MS);
    expect(deliver).not.toHaveBeenCalled();
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("6 h") })]);
  });

  it("aviso das 6 h não culpa só a verificação: a leitura do PR que falhou também aparece como causa possível", async () => {
    const { mergeOrder, events, card } = await cardWithOrder();
    await mergeOrder.runMergeOrders(ORDERED_AT + mergeOrder.MERGE_ORDER_TTL_MS);
    const [notice] = await messagesOf(events, card.id);
    expect(notice?.text).toContain("leitura do PR");
  });

  it("card concluído à mão: a ordem morre sem rodar, o card é avisado e não é acordado", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    await registry.updateCard(card.id, { column: "done" });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect(sendToTerminal).not.toHaveBeenCalled();
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("concluído") })]);
  });

  it("conexão GitHub de quem mandou removida: a ordem cai na hora, avisando a causa, sem tentar até as 6 h", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    await registry.removeGithubConnection("CONN_MUSSA");
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("conexão GitHub") })]);
  });

  it("revisão de PR aberta depois da ordem: o merge é da revisão, a ordem cai e o card é avisado", async () => {
    const { mergeOrder, registry, reviews, events, card } = await cardWithOrder();
    await reviews.insertReview({
      id: "rev-1", cardId: card.id, projectId: card.projectId, prNumber: 7, prUrl: PR, prBranch: "card/x", base: "main",
      reviewerUserId: "u-r", authorUserId: "u-a", mergerUserId: "u-m", reviewerCardId: "card-r",
      round: 1, phase: "reviewing", findings: [], log: [], nudges: 0, createdAt: 1, updatedAt: 1,
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect((await registry.getCard(card.id))?.mergeOrder).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ text: expect.stringContaining("revisão") })]);
  });

  it("falha do runner ou do GitHub ao ler: solta a ordem para o próximo ciclo, sem avisar", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliverAnswers.push(new Error("runner fora do ar"));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const order = (await registry.getCard(card.id))?.mergeOrder;
    expect(order).toMatchObject({ sha: SHA });
    expect(order?.claimedAt).toBeUndefined();
    expect(await messagesOf(events, card.id)).toEqual([]);
  });

  it.each([
    ["de outro commit, com a antiga recusada", "d".repeat(40), answer({ reason: "head_moved", output: "o PR está em ddddddd" }), "commit novo depois da ordem"],
    ["do mesmo commit, com a antiga recusada", SHA, answer({ output: "FAIL back/x.test.ts" }), "FAIL back/x.test.ts"],
    ["de outro commit, com a antiga mergeada", "d".repeat(40), answer({ merged: true, reason: "merged" }), "Mergeado"],
  ])("ordem nova %s: a nova segue guardada, o card não é concluído e o fim da antiga é avisado", async (_case, newerSha, oldOrderAnswer, expectedNotice) => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    const newerOrder = { sha: newerSha, target: "main", prUrl: PR, orderedBy: "mussa", connectionId: "CONN_MUSSA", orderedAt: ORDERED_AT + 30_000 };
    deliver.mockImplementationOnce(async () => {
      await registry.saveMergeOrder(card.id, newerOrder);
      return oldOrderAnswer;
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    const after = await registry.getCard(card.id);
    expect(after?.mergeOrder).toEqual(newerOrder);
    expect(after?.column).not.toBe("done");
    const [notice, ...otherNotices] = await messagesOf(events, card.id);
    expect(otherNotices).toEqual([]);
    expect(notice?.text).toMatch(/ordem de merge mais nova guardada, que segue valendo: não entregue de novo por causa desta\.$/);
    expect(notice?.text?.match(/entregue/g)).toHaveLength(1);
    expect(notice?.text).toContain(expectedNotice);
  });

  it("outra entrega do card já mergeou e o concluiu durante a conferência: a recusa da ordem apagada não vira aviso de erro", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliver.mockImplementationOnce(async () => {
      await registry.saveMergeOrder(card.id, undefined);
      await registry.updateCard(card.id, { column: "done" });
      return answer({ reason: "head_moved", output: "o PR está em ddddddd" });
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(await messagesOf(events, card.id)).toEqual([]);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("card concluído à mão durante a conferência: a recusa fica no card e não acorda o agente", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliver.mockImplementationOnce(async () => {
      await registry.updateCard(card.id, { column: "done" });
      return answer({ output: "FAIL back/x.test.ts" });
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(await messagesOf(events, card.id)).toHaveLength(1);
    expect(sendToTerminal).not.toHaveBeenCalled();
  });

  it("ordem apagada por outra entrega enquanto o servidor conferia o PR: a recusa é avisada no card e ao agente", async () => {
    const { mergeOrder, registry, events, card } = await cardWithOrder();
    deliver.mockImplementationOnce(async () => {
      await registry.saveMergeOrder(card.id, undefined);
      return answer({ output: "FAIL back/x.test.ts" });
    });
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(await messagesOf(events, card.id)).toEqual([expect.objectContaining({ messageType: "error", text: expect.stringContaining("FAIL back/x.test.ts") })]);
    expect(sendToTerminal).toHaveBeenCalledWith(card.id, expect.stringContaining("FAIL back/x.test.ts"), expect.objectContaining({ wake: true }));
  });

  it("falha ao encerrar a ordem de um card não impede as ordens dos outros cards no mesmo ciclo", async () => {
    const modules = await cardWithOrder();
    const project = await modules.registry.createProject({ name: "outro" });
    const other = await modules.registry.createCard({ projectId: project.id, title: "Outro" });
    await modules.registry.saveMergeOrder(other.id, {
      sha: SHA, target: "main", prUrl: PR, orderedBy: "mussa", connectionId: "CONN_MUSSA", orderedAt: ORDERED_AT,
    });
    deliverAnswers.push(answer({ reason: "gate", output: "x".repeat(10) }), queued());
    const recordMessage = vi.spyOn(modules.events, "recordMessage").mockRejectedValueOnce(new Error("store cheio"));
    await modules.mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    recordMessage.mockRestore();
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("dois ciclos ao mesmo tempo (dois backends no deploy): o PR é lido uma vez só", async () => {
    const { mergeOrder } = await cardWithOrder();
    await Promise.all([mergeOrder.runMergeOrders(ORDERED_AT + 60_000), mergeOrder.runMergeOrders(ORDERED_AT + 60_000)]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("depois de um reinício do servidor, a ordem gravada no board é retomada", async () => {
    const { card } = await cardWithOrder();
    const { mergeOrder } = await load();
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).toHaveBeenCalledWith(card.id, expect.objectContaining({ expectedHeadSha: SHA }));
  });

  it("card de análise: mergeia pelo caminho da análise e o card vai para Concluído", async () => {
    const { mergeOrder, registry, card } = await cardWithOrder({ analysis: true });
    deliverAnswers.push(answer({ merged: true, reason: "merged", cardBranch: "feat-7" }));
    await mergeOrder.runMergeOrders(ORDERED_AT + 60_000);
    expect(deliver).toHaveBeenCalledWith(card.id, expect.objectContaining({ mergeOnly: true, expectedHeadSha: SHA }));
    expect((await registry.getCard(card.id))?.column).toBe("done");
  });
});
