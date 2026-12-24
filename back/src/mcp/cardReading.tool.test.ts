import { describe, it, expect, vi } from "vitest";
import { createExternalAssistantWorld, type ExternalAssistantWorld } from "../testkit/externalAssistant.fixture.js";
import { buildReview } from "../testkit/review.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const HISTORY = "vibehub_read_chat_history";
const REVIEW = "vibehub_card_review";
const USAGE = "vibehub_card_usage";
const SESSION = "0b1c2d3e-0000-4000-8000-000000000001";
const WINDOW_HEADER = "__VIBEHUB_TRANSCRIPT_WINDOW__";

function transcriptLine(lineNumber: number, text = `message ${lineNumber}`): string {
  return JSON.stringify({
    type: "assistant", uuid: `line-${lineNumber}`, timestamp: new Date(1_700_000_000_000 + lineNumber * 1000).toISOString(),
    message: { content: [{ type: "text", text }] },
  });
}

function runnerWithTranscript(lines: string[]) {
  return async (script: string) => {
    if (!script.includes(WINDOW_HEADER)) return { stdout: "", stderr: "" };
    const lastLineAsked = Number(/'(\d+)'$/.exec(script)?.[1] ?? 0);
    const lastLine = lastLineAsked >= 1 && lastLineAsked <= lines.length ? lastLineAsked : lines.length;
    return { stdout: `${WINDOW_HEADER} ${SESSION} 1\n${lines.slice(0, lastLine).join("\n")}\n`, stderr: "" };
  };
}

function windowReads(world: ExternalAssistantWorld): string[] {
  return world.runnerScripts.filter((script) => script.includes(WINDOW_HEADER));
}

async function insertReviewOf(world: ExternalAssistantWorld, cardId: string): Promise<void> {
  const reviewStore = await import("../services/review/store.js");
  await reviewStore.insertReview(buildReview({
    id: "review-of-card", cardId, projectId: world.projectId, prNumber: 12, prUrl: "https://github.com/acme/shop/pull/12",
    prBranch: "card/shared", base: "dev", phase: "merged", round: 2, reviewerUserId: world.ownerId, authorUserId: world.member.id,
    mergerUserId: world.ownerId,
    findings: [
      { id: "F1", severity: "blocking", status: "fixed", title: "Totals round twice", problem: "x".repeat(5_000), file: "src/report.ts", line: 40, introducedInRound: 1 },
      { id: "F2", severity: "question", status: "open", title: "Keep the old export?", introducedInRound: 2, answerOptions: ["Keep", "Drop"] },
    ],
    log: [
      { at: 1_000, round: 1, who: "reviewer", text: "First round: one blocking item." },
      { at: 2_000, round: 2, who: "author", text: "Fixed F1." },
      { at: 3_000, round: 2, who: "human", by: "owner", text: "Merged." },
    ],
  }));
}

describe.each([
  [HISTORY, {}],
  [REVIEW, {}],
  [USAGE, {}],
])("%s: lê o card quem o alcança, inclusive só para ver", (tool, toolArguments) => {
  it("o membro não alcança o card que não foi compartilhado: not found, sem ir ao runner", async () => {
    const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript([transcriptLine(1)]) });
    await insertReviewOf(world, world.privateCardId);
    const { client } = await world.connectAs(world.member.id);
    const scriptsBefore = world.runnerScripts.length;

    const refused = await client.callTool({ name: tool, arguments: { cardId: world.privateCardId, ...toolArguments } });

    expect(refused.isError).toBe(true);
    expect(JSON.parse((refused.content as { text: string }[])[0]!.text)).toEqual({ error: "card not found" });
    expect(world.runnerScripts).toHaveLength(scriptsBefore);
  });

  it("o card compartilhado só para ver é lido", async () => {
    const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript([transcriptLine(1)]) });
    await insertReviewOf(world, world.viewCardId);

    const read = await world.callAs(world.member.id, tool, { cardId: world.viewCardId, ...toolArguments });

    expect(read).not.toHaveProperty("error");
  });

  it("declara que só lê", async () => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.ownerId);

    expect((await client.listTools()).tools.find((listed) => listed.name === tool)?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
  });
});

describe("vibehub_read_chat_history: a conversa do card em páginas", () => {
  it("a primeira página é o fim da conversa e o cursor leva à página anterior, até o começo", async () => {
    const lines = Array.from({ length: 7 }, (_unused, position) => transcriptLine(position + 1));
    const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript(lines) });

    const newestPage = await world.callAs(world.member.id, HISTORY, { cardId: world.viewCardId, limit: 3 });
    const olderPage = await world.callAs(world.member.id, HISTORY, { cardId: world.viewCardId, limit: 3, before: newestPage.nextCursor });
    const oldestPage = await world.callAs(world.member.id, HISTORY, { cardId: world.viewCardId, limit: 3, before: olderPage.nextCursor });

    expect(newestPage).toMatchObject({ cardId: world.viewCardId, title: "shared to read", situation: "no session", nextCursor: `${SESSION}:5` });
    expect((newestPage.events as { text: string }[]).map((event) => event.text)).toEqual(["message 5", "message 6", "message 7"]);
    expect(newestPage.events).toContainEqual({ at: 1_700_000_005_000, kind: "assistant", text: "message 5" });
    expect((olderPage.events as { text: string }[]).map((event) => event.text)).toEqual(["message 2", "message 3", "message 4"]);
    expect(oldestPage).toMatchObject({ events: [expect.objectContaining({ text: "message 1" })], nextCursor: null });
  });

  it("sem limit a página traz no máximo 50 eventos, e mensagem longa sai cortada", async () => {
    const lines = Array.from({ length: 120 }, (_unused, position) => transcriptLine(position + 1, "y".repeat(9_000)));
    const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript(lines) });

    const page = await world.callAs(world.ownerId, HISTORY, { cardId: world.workCardId });

    expect(page.events).toHaveLength(50);
    expect(Math.max(...(page.events as { text: string }[]).map((event) => event.text.length))).toBeLessThanOrEqual(2_000);
  });

  it.each([[{ limit: 101 }], [{ limit: 0 }], [{ before: "not a cursor" }], [{ before: "../../etc/passwd:2" }]])(
    "pedido inválido %j é recusado sem ler nada do runner",
    async (toolArguments) => {
      const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript([transcriptLine(1)]) });
      const { client } = await world.connectAs(world.ownerId);

      const refused = await client.callTool({ name: HISTORY, arguments: { cardId: world.workCardId, ...toolArguments } });

      expect(refused.isError).toBe(true);
      expect(windowReads(world)).toEqual([]);
    },
  );

  it("o comando enviado ao runner leva o diretório do card e a conversa do cursor entre aspas, nunca texto do pedido solto", async () => {
    const world = await createExternalAssistantWorld({ runScript: runnerWithTranscript([transcriptLine(1), transcriptLine(2)]) });

    await world.callAs(world.ownerId, HISTORY, { cardId: world.workCardId, before: `${SESSION}:2` });

    expect(windowReads(world)).toHaveLength(1);
    expect(windowReads(world)[0]).toMatch(new RegExp(` '${SESSION}' '1'$`));
  });
});

describe("vibehub_card_review: a revisão de PR do card, só para ler", () => {
  it("quem só vê o card lê a fase, a rodada, as pessoas, os achados e as mensagens das rodadas", async () => {
    const world = await createExternalAssistantWorld();
    await insertReviewOf(world, world.viewCardId);

    const read = await world.callAs(world.member.id, REVIEW, { cardId: world.viewCardId });

    expect(read).toMatchObject({
      merging: false,
      review: {
        id: "review-of-card", prNumber: 12, prUrl: "https://github.com/acme/shop/pull/12", branch: "card/shared", base: "dev",
        phase: "merged", round: 2, reviewer: "owner", author: "blake", merger: "owner", working: { author: false, reviewer: false },
        pendingQuestions: 1, mergeGateState: null, impasseReason: null, findingsTotal: 2, logTotal: 3,
        findings: [
          expect.objectContaining({ id: "F1", severity: "blocking", status: "fixed", title: "Totals round twice", file: "src/report.ts", line: 40 }),
          expect.objectContaining({ id: "F2", severity: "question", status: "open", answerOptions: ["Keep", "Drop"] }),
        ],
        log: [
          { at: 1_000, round: 1, who: "reviewer", text: "First round: one blocking item." },
          { at: 2_000, round: 2, who: "author", text: "Fixed F1." },
          { at: 3_000, round: 2, who: "human", by: "owner", text: "Merged." },
        ],
      },
    });
  });

  it("é a mesma revisão que o painel do board lê", async () => {
    const world = await createExternalAssistantWorld();
    await insertReviewOf(world, world.viewCardId);

    const read = await world.callAs(world.member.id, REVIEW, { cardId: world.viewCardId });
    const onBoard = (await world.app.inject({ method: "GET", url: `/api/cards/${world.viewCardId}/review`, headers: { cookie: world.member.cookie } })).json();

    expect((read.review as { id: string }).id).toBe(onBoard.review.id);
    expect((read.review as { phase: string }).phase).toBe(onBoard.review.phase);
    expect(read.merging).toBe(onBoard.merging);
  });

  it("texto longo de um achado sai cortado, e os limites cortam achados e mensagens pelos mais novos", async () => {
    const world = await createExternalAssistantWorld();
    await insertReviewOf(world, world.workCardId);

    const read = await world.callAs(world.ownerId, REVIEW, { cardId: world.workCardId, findingsLimit: 1, logLimit: 2 });
    const review = read.review as { findings: { id: string }[]; log: { text: string }[]; findingsTotal: number };
    const whole = await world.callAs(world.ownerId, REVIEW, { cardId: world.workCardId });

    expect(review.findings.map((finding) => finding.id)).toEqual(["F2"]);
    expect(review.findingsTotal).toBe(2);
    expect(review.log.map((message) => message.text)).toEqual(["Fixed F1.", "Merged."]);
    expect((whole.review as { findings: { problem?: string }[] }).findings[0]!.problem).toHaveLength(2_000);
  });

  it("card sem revisão devolve review null, e o número de um PR que o card não acompanha também", async () => {
    const world = await createExternalAssistantWorld();
    await insertReviewOf(world, world.workCardId);

    expect(await world.callAs(world.ownerId, REVIEW, { cardId: world.viewCardId })).toEqual({ review: null });
    expect(await world.callAs(world.ownerId, REVIEW, { cardId: world.workCardId, pr: 999 })).toEqual({ review: null });
    expect(await world.callAs(world.ownerId, REVIEW, { cardId: world.workCardId, pr: 12 })).toMatchObject({ review: { id: "review-of-card" } });
  });

  it("não existe ferramenta externa para decidir achado, mergear ou cancelar uma revisão", async () => {
    const world = await createExternalAssistantWorld();
    const { client } = await world.connectAs(world.ownerId);

    const toolNames = (await client.listTools()).tools.map((tool) => tool.name);

    expect(toolNames.filter((name) => /review/.test(name))).toEqual([REVIEW]);
    expect(toolNames.filter((name) => /decide|merge|cancel/.test(name))).toEqual([]);
  });
});

describe("vibehub_card_usage: o uso do plano da conta em que o card roda", () => {
  it("devolve o mesmo que a tela do card lê, para quem só vê o card", async () => {
    const world = await createExternalAssistantWorld();

    const read = await world.callAs(world.member.id, USAGE, { cardId: world.viewCardId });
    const onBoard = (await world.app.inject({ method: "GET", url: `/api/cards/${world.viewCardId}/usage`, headers: { cookie: world.member.cookie } })).json();

    expect(read).toEqual({ account: onBoard.slug, usage: onBoard.usage });
    expect(read.account).toBe("default");
    expect(JSON.stringify(read)).not.toMatch(/token|secret|sk-ant/i);
  });
});
