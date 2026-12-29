import { describe, it, expect, onTestFinished, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent } from "../sdk/protocol.js";
import type { AgentTaskEvent } from "../sdk/toolResult.js";
import type { AnalysisReport } from "./analysisModel.js";
import { buildReview } from "../../testkit/review.fixture.js";
import { RECHECK_SUBAGENT_DESCRIPTION } from "./workStep.constant.js";

async function loadWorld() {
  vi.resetModules();
  const dataDir = await mkdtemp(join(tmpdir(), "vibehub-workStepTrackerService-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  const registry = await import("../board/registry.js");
  registry.resetForTesting();
  const project = await registry.createProject({ name: "widgets" });
  const reviews = await import("./store.js");
  const analyses = await import("./analysisStore.js");
  const { workStepStore } = await import("./workStep.store.js");
  const { workStepTrackerService } = await import("./workStepTracker.service.js");
  const createAuthorCard = async () => await registry.createCard({ projectId: project.id, title: "Login" });
  const createReviewerCard = async (authorCardId: string) =>
    await registry.createCard({ projectId: project.id, title: "Revisão: Login" }, {}, { reviewOf: authorCardId });
  const createAnalysisCard = async () => await registry.createCard({ projectId: project.id, title: "Análise: PR 7" }, {}, { pushBranch: "feat/pr-7" });
  const observeAll = async (cardId: string, events: Array<DriverEvent | AgentTaskEvent>) => {
    for (const event of events) await workStepTrackerService.observeEvent(cardId, event, Date.now());
  };
  return { dataDir, reviews, analyses, workStepStore, workStepTrackerService, createAuthorCard, createReviewerCard, createAnalysisCard, observeAll };
}

const analysisReport = (cardId: string, over: Partial<AnalysisReport>): AnalysisReport => ({
  cardId, prUrl: "https://github.com/acme/w/pull/7", prNumber: 7, analysedSha: "a".repeat(40), stage: "analysed",
  summary: "s", dimensions: [], findings: [], refutedCount: 0, updatedAt: 1, ...over,
});

const codeReviewStarted: DriverEvent = { type: "command_agent", agentId: "helper-1", status: "running", description: "/code-review" };
const codeReviewEnded: DriverEvent = { type: "command_agent", agentId: "helper-1", status: "completed", description: "/code-review" };
const toolUse = (id: string, name: string, input: unknown = {}, parentToolUseId?: string): DriverEvent => ({
  type: "tool_use", id, name, input, ...(parentToolUseId ? { parentToolUseId } : {}),
});
const simplifySkill = (id: string) => toolUse(id, "Skill", { skill: "simplify" });
const cleanupSubagent = (id: string) => toolUse(id, "Agent", { description: "Reuse review", prompt: "p", subagent_type: "general-purpose" });
const recheckSubagent = (id: string) => toolUse(id, "Agent", { description: RECHECK_SUBAGENT_DESCRIPTION, prompt: "p", subagent_type: "code-reviewer" });
const respondCall = (id: string) => toolUse(id, "mcp__vibehub__vibehub_review_respond");
const turnEnded: DriverEvent = { type: "result", isError: false };
const agentTaskEnded = (toolUseId: string): AgentTaskEvent => ({ type: "agent_task", toolUseId, taskId: `task-${toolUseId}`, status: "completed" });
const toolResult = (id: string): DriverEvent => ({ type: "tool_result", id, text: "ok" });

describe("workStepTrackerService", () => {
  it.each<[string, Array<DriverEvent | AgentTaskEvent>, string[], Array<number | undefined>]>([
    [
      "code review, correções de três ações e simplify até o fim do turno",
      [codeReviewStarted, codeReviewEnded, toolUse("t1", "Read"), toolUse("t2", "Edit"), toolUse("t3", "Bash"), simplifySkill("t4"), turnEnded],
      ["codeReview", "fixes", "simplify"],
      [undefined, 3, 0],
    ],
    [
      "simplify, rechecagem por subagente e entrega",
      [
        simplifySkill("t1"), toolUse("t2", "Read"), recheckSubagent("t3"), toolUse("s1", "Read", {}, "t3"), toolUse("s2", "Grep", {}, "t3"),
        agentTaskEnded("t3"), toolUse("t4", "mcp__vibehub__vibehub_deliver"), toolResult("t4"),
      ],
      ["simplify", "recheck", "delivery"],
      [1, 2, 0],
    ],
    [
      "subagentes de limpeza que o simplify dispara contam no simplify, e só a reconferência abre etapa",
      [
        simplifySkill("t1"), cleanupSubagent("a1"), cleanupSubagent("a2"), cleanupSubagent("a3"), cleanupSubagent("a4"),
        agentTaskEnded("a1"), agentTaskEnded("a2"), agentTaskEnded("a3"), agentTaskEnded("a4"), toolUse("t2", "Edit"),
        recheckSubagent("t3"), agentTaskEnded("t3"),
      ],
      ["simplify", "recheck"],
      [5, 0],
    ],
    [
      "subagente antes do simplify da rodada conta como ação das correções",
      [codeReviewStarted, codeReviewEnded, toolUse("t1", "Agent"), turnEnded],
      ["codeReview", "fixes"],
      [undefined, 1],
    ],
  ])("análise: %s", async (_name, events, expectedKinds, expectedActions) => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, events);
    const steps = await world.workStepStore.listForAnalysis(card.id);
    expect(steps.map((step) => step.kind)).toEqual(expectedKinds);
    expect(steps.map((step) => step.actions)).toEqual(expectedActions);
    expect(steps.map((step) => step.outcome)).toEqual(expectedKinds.map(() => "done"));
    expect(world.workStepTrackerService.liveStep(card.id)).toBeUndefined();
  });

  it("as ações do fio principal acompanham a etapa aberta com a ferramenta atual", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("t1", "Read", { file_path: "/w/a.ts", limit: 20 })]);
    const [, fixes] = await world.workStepStore.listForAnalysis(card.id);
    expect(world.workStepTrackerService.liveStep(card.id)).toEqual({ stepId: fixes.id, actions: 1, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } });
  });

  it.each<[string, Partial<AnalysisReport> | undefined, number]>([
    ["sem relatório gravado fica na rodada 1", undefined, 1],
    ["com relatório grava na rodada dele", { round: 2 }, 2],
    ["com rodada pedida grava na rodada pedida", { round: 2, nextRound: { round: 3, requestedBy: "ana", at: 1 } }, 3],
  ])("análise %s", async (_name, saved, expectedRound) => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    if (saved) await world.analyses.saveAnalysis(card.id, () => ({ report: analysisReport(card.id, saved), archiveCurrent: false }));
    await world.observeAll(card.id, [codeReviewStarted]);
    const [step] = await world.workStepStore.listForAnalysis(card.id);
    expect(step).toMatchObject({ kind: "codeReview", round: expectedRound, flow: { kind: "analysis" }, timelineId: "helper-1" });
  });

  it("card do autor grava as correções na revisão em correção que o orquestrador entregou a ele, e a resposta aceita as fecha", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), respondCall("t2")]);
    expect(world.workStepTrackerService.liveStep(author.id)).toMatchObject({ actions: 2 });
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-fixing", "done");
    const steps = await world.workStepStore.listForReview("rev-fixing");
    expect(steps).toEqual([expect.objectContaining({
      kind: "fixes", round: 2, flow: { kind: "review", reviewId: "rev-fixing", side: "author" }, outcome: "done", actions: 2,
      endedByToolUse: { id: "t2", inStep: true },
    })]);
  });

  it("resposta recusada pelo servidor não fecha as correções: a nova tentativa conta na mesma linha", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), respondCall("t2"), toolUse("t3", "Edit"), respondCall("t4")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-fixing", "done");
    expect(await world.workStepStore.listForReview("rev-fixing")).toEqual([
      expect.objectContaining({ outcome: "done", actions: 4, endedByToolUse: { id: "t4", inStep: true } }),
    ]);
  });

  it("linha interrompida guarda as ações dela e não conta a ação seguinte do card", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-fixing", "interrupted");
    await world.observeAll(author.id, [toolUse("t2", "Edit"), toolUse("t3", "Bash")]);
    const steps = await world.workStepStore.listForReview("rev-fixing");
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: "fixes", endedAt: expect.any(Number), actions: 1 });
    expect(steps[0]!.outcome).toBeUndefined();
    expect(world.workStepTrackerService.liveStep(author.id)).toBeUndefined();
  });

  it("fim da rodada de outra revisão não mexe na linha viva do card", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-outra", "interrupted");
    await world.observeAll(author.id, [toolUse("t2", "Edit")]);
    expect(world.workStepTrackerService.liveStep(author.id)).toMatchObject({ actions: 2 });
  });

  it("card do autor sem revisão em correção não grava etapa", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.reviews.insertReview(buildReview({ id: "rev-reviewing", cardId: author.id, phase: "reviewing", round: 2 }));
    await world.observeAll(author.id, [toolUse("t1", "Edit"), turnEnded]);
    expect(await world.workStepStore.listForReview("rev-reviewing")).toEqual([]);
    expect(world.workStepTrackerService.liveStep(author.id)).toBeUndefined();
  });

  it("depois de reiniciar, o card do autor em correção retoma a linha aberta da rodada em vez de abrir outra", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.reviews.insertReview(buildReview({ id: "rev-fixing", cardId: author.id, phase: "fixing", round: 2 }));
    const open = await world.workStepStore.startStep({
      cardId: author.id, flow: { kind: "review", reviewId: "rev-fixing", side: "author" }, round: 2, kind: "fixes", startedAt: 1_000, openedByToolUseId: "t0",
    });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), respondCall("t2")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-fixing", "done");
    expect(await world.workStepStore.listForReview("rev-fixing")).toEqual([
      expect.objectContaining({ id: open.id, outcome: "done", actions: 2, endedByToolUse: { id: "t2", inStep: true } }),
    ]);
  });

  it("depois de reiniciar, o lembrete ao autor em correção continua a linha aberta", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.reviews.insertReview(buildReview({ id: "rev-fixing", cardId: author.id, phase: "fixing", round: 2 }));
    const open = await world.workStepStore.startStep({
      cardId: author.id, flow: { kind: "review", reviewId: "rev-fixing", side: "author" }, round: 2, kind: "fixes", startedAt: 1_000, openedByToolUseId: "t0",
    });
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit")]);
    expect((await world.workStepStore.listForReview("rev-fixing")).map((step) => step.id)).toEqual([open.id]);
    expect(world.workStepTrackerService.liveStep(author.id)).toMatchObject({ stepId: open.id, actions: 1 });
  });

  it("depois de reiniciar, o card do autor em correção sem linha aberta abre a da rodada", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.reviews.insertReview(buildReview({ id: "rev-fixing", cardId: author.id, phase: "fixing", round: 2 }));
    await world.observeAll(author.id, [toolUse("t1", "Edit")]);
    expect(await world.workStepStore.listForReview("rev-fixing")).toEqual([expect.objectContaining({ kind: "fixes", round: 2 })]);
  });

  it("ação comum do autor e da análise sem etapa aberta não relê de qual revisão ou análise o card é", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    const analysis = await world.createAnalysisCard();
    const flowReads = vi.spyOn(world.workStepTrackerService, "readCardFlow");
    await world.observeAll(author.id, [toolUse("t1", "Read"), toolUse("t2", "Edit"), cleanupSubagent("t3")]);
    await world.observeAll(analysis.id, [toolUse("t4", "Read"), toolUse("t5", "Edit"), cleanupSubagent("t6")]);
    expect(flowReads).not.toHaveBeenCalled();
  });

  it("turno novo do autor na mesma rodada sem resposta continua a mesma linha de correções", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), turnEnded]);
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t2", "Edit"), turnEnded]);
    const [onlyStep, ...otherSteps] = await world.workStepStore.listForReview("rev-fixing");
    expect(otherSteps).toEqual([]);
    expect(onlyStep?.kind).toBe("fixes");
    expect(onlyStep?.endedAt).toBeUndefined();
    expect(world.workStepTrackerService.liveStep(author.id)).toMatchObject({ stepId: onlyStep!.id, actions: 2 });
  });

  it("depois da resposta aceita, ação do autor não abre outra linha de correções", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), respondCall("t2")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-fixing", "done");
    await world.observeAll(author.id, [toolUse("t3", "Bash")]);
    expect(await world.workStepStore.listForReview("rev-fixing")).toEqual([expect.objectContaining({ kind: "fixes", actions: 2 })]);
    expect(world.workStepTrackerService.liveStep(author.id)).toBeUndefined();
  });

  it("rodada nova entregue ao autor larga a linha viva da rodada anterior", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 1 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), turnEnded]);
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-fixing", round: 2 });
    await world.observeAll(author.id, [toolUse("t2", "Edit")]);
    const steps = await world.workStepStore.listForReview("rev-fixing");
    expect(steps.map((step) => [step.round, step.actions])).toEqual([[1, undefined], [2, undefined]]);
    expect(world.workStepTrackerService.liveStep(author.id)).toEqual({ stepId: steps[1]!.id, actions: 1, currentTool: { name: "Edit", input: {} } });
  });

  it("frase da etapa vai para a etapa viva do tipo no card", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("t1", "Edit")]);
    const saved = await world.workStepTrackerService.setSummary(card.id, "fixes", "Corrigi 1 achado");
    const [, fixes] = await world.workStepStore.listForAnalysis(card.id);
    expect(saved).toMatchObject({ id: fixes!.id, summary: "Corrigi 1 achado" });
  });

  it("frase de etapa já fechada vai para a mais recente do tipo na rodada corrente do card", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("t1", "Edit"), simplifySkill("t2")]);
    const saved = await world.workStepTrackerService.setSummary(card.id, "codeReview", "3 achados: 2 bloqueiam, 1 sugestão");
    const [codeReview] = await world.workStepStore.listForAnalysis(card.id);
    expect(saved).toMatchObject({ id: codeReview!.id, round: 1, summary: "3 achados: 2 bloqueiam, 1 sugestão" });
  });

  it("frase de etapa que só existe numa rodada anterior é recusada e não reescreve a frase dela", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("t1", "Edit"), turnEnded]);
    await world.analyses.saveAnalysis(card.id, () => ({ report: analysisReport(card.id, { round: 2 }), archiveCurrent: false }));
    await expect(world.workStepTrackerService.setSummary(card.id, "fixes", "Corrigi 2 achados")).rejects.toThrow("nenhuma etapa fixes na rodada atual deste card");
    expect((await world.workStepStore.listForAnalysis(card.id)).map((step) => step.summary)).toEqual([undefined, undefined]);
  });

  it("frase das correções do autor não vai para a etapa de outro PR do mesmo card", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-a", round: 1 });
    await world.observeAll(author.id, [toolUse("t1", "Edit"), respondCall("t2")]);
    await world.workStepTrackerService.closeAuthorFixingRound(author.id, "rev-a", "done");
    await world.workStepTrackerService.setAuthorFixingRound(author.id, { id: "rev-b", round: 1 });
    await expect(world.workStepTrackerService.setSummary(author.id, "fixes", "Corrigi 1 bloqueio")).rejects.toThrow("nenhuma etapa fixes na rodada atual deste card");
    expect((await world.workStepStore.listForReview("rev-a")).map((step) => step.summary)).toEqual([undefined]);
  });

  it("skill chamada por subagente não abre etapa", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("t1", "Skill", { skill: "simplify" }, "agent-1")]);
    const steps = await world.workStepStore.listForAnalysis(card.id);
    expect(steps.map((step) => step.kind)).toEqual(["codeReview", "fixes"]);
    expect(world.workStepTrackerService.liveStep(card.id)).toEqual({ stepId: steps[1].id, actions: 1 });
  });

  it("ações do ajudante do /code-review que chegam depois do fim não contam na etapa seguinte", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [codeReviewStarted, codeReviewEnded, toolUse("h1", "Read", {}, "helper-1"), toolUse("h2", "Grep", {}, "helper-1")]);
    expect(world.workStepTrackerService.liveStep(card.id)?.actions).toBe(0);
  });

  it("o fim contado do ajudante, que chega antes do fim do turno, grava as ações do code review", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [
      codeReviewStarted, codeReviewEnded, toolUse("h1", "Read", {}, "helper-1"), toolUse("h2", "Grep", {}, "helper-1"),
      { ...codeReviewEnded, toolCount: 2 }, turnEnded,
    ]);
    const steps = await world.workStepStore.listForAnalysis(card.id);
    expect(steps.map((step) => [step.kind, step.outcome, step.actions])).toEqual([["codeReview", "done", 2], ["fixes", "done", 0]]);
  });

  it("fim do turno fecha o simplify", async () => {
    const world = await loadWorld();
    const card = await world.createAnalysisCard();
    await world.observeAll(card.id, [simplifySkill("t1"), turnEnded]);
    const [simplify] = await world.workStepStore.listForAnalysis(card.id);
    expect(simplify).toMatchObject({ kind: "simplify", outcome: "done", actions: 0, endedAt: expect.any(Number) });
    expect(world.workStepTrackerService.liveStep(card.id)).toBeUndefined();
  });

  it("revisor simplifica, revisa e corrige: as três etapas aparecem na ordem, cada uma fechada quando a seguinte começa", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    const reviewer = await world.createReviewerCard(author.id);
    await world.reviews.insertReview(buildReview({ id: "rev-1", cardId: author.id, reviewerCardId: reviewer.id, round: 1 }));
    await world.observeAll(reviewer.id, [
      simplifySkill("t1"), toolUse("t2", "Edit"), codeReviewStarted, codeReviewEnded, toolUse("t3", "Edit"), toolUse("t4", "Bash"), turnEnded,
    ]);
    const steps = await world.workStepStore.listForReview("rev-1");
    expect(steps.map((step) => [step.kind, step.outcome, step.actions])).toEqual([
      ["simplify", "done", 1], ["codeReview", "done", undefined], ["fixes", "done", 2],
    ]);
    expect(steps.map((step) => step.flow)).toEqual(steps.map(() => ({ kind: "review", reviewId: "rev-1", side: "reviewer" })));
  });

  it("/code-review interrompido fica failed", async () => {
    const world = await loadWorld();
    const author = await world.createAuthorCard();
    const reviewer = await world.createReviewerCard(author.id);
    await world.reviews.insertReview(buildReview({ id: "rev-1", cardId: author.id, reviewerCardId: reviewer.id, round: 3 }));
    await world.observeAll(reviewer.id, [codeReviewStarted, { ...codeReviewEnded, status: "stopped" }]);
    const steps = await world.workStepStore.listForReview("rev-1");
    expect(steps).toEqual([expect.objectContaining({ kind: "codeReview", round: 3, flow: { kind: "review", reviewId: "rev-1", side: "reviewer" }, outcome: "failed" })]);
    expect(world.workStepTrackerService.liveStep(reviewer.id)).toBeUndefined();
  });

  it("card que não é de revisão nem de análise não grava etapa", async () => {
    const world = await loadWorld();
    const card = await world.createAuthorCard();
    await world.observeAll(card.id, [codeReviewStarted, simplifySkill("t1"), turnEnded]);
    expect(existsSync(join(world.dataDir, "workSteps.json"))).toBe(false);
    expect(world.workStepTrackerService.liveStep(card.id)).toBeUndefined();
  });
});
