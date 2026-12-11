import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../config/env.js";
import {
  appendHistory,
  onExternalMessage,
  publishExternalMessage,
  readHistory,
  readHistoryTail,
  removeHistory,
  replayableHistoryEvent,
  rewindHistory,
  unwrapEditedMessage,
  capToolInput,
  HISTORY_COMPACT_FACTOR,
  HISTORY_COMPACT_SIZE,
  TOOL_INPUT_TEXT_MAX,
  SDK_HISTORY_DIR,
  type HistoryEvent,
} from "./history.js";

/**
 * THE BUG THIS FILE PINS: the native chat's conversation lived only in React state, so a remount
 * (tab switch, reopened card, reload) showed an empty chat even though every message had been
 * delivered — "a mensagem apareceu e depois sumiu". The history log is the durable side of the fix:
 * what one connect records, the next connect replays.
 */

const CARD = "eee498d1-98dd-44b6-97ee-c06a181c3769";

let dir = "";
let savedDataDir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibehub-sdk-history-"));
  savedDataDir = config.dataDir;
  config.dataDir = dir;
});
afterEach(async () => {
  config.dataDir = savedDataDir;
  await rm(dir, { recursive: true, force: true });
});

describe("replayableHistoryEvent", () => {
  it("keeps what the screen must re-draw: user, consolidated text, tools, permission cards", () => {
    expect(replayableHistoryEvent({ type: "user", text: "oi" })).toBe(true);
    expect(replayableHistoryEvent({ type: "assistant_text", text: "resposta" })).toBe(true);
    expect(replayableHistoryEvent({ type: "tool_use", id: "t1", name: "Bash", input: {} })).toBe(true);
    expect(replayableHistoryEvent({ type: "permission_request", id: "p1", tool: "Bash" })).toBe(true);
    expect(
      replayableHistoryEvent({ type: "permission", id: "p1", tool: "Bash", decision: "allow", sensitive: true }),
    ).toBe(true);
    // the panel's own voice (deploy interrupted a turn, boot resumed it) — re-drawn on every replay
    expect(replayableHistoryEvent({ type: "system_note", text: "turno interrompido" })).toBe(true);
    // the edit marker: without it a replay would draw the superseded message as still standing
    expect(replayableHistoryEvent({ type: "message_edited", originalText: "velha" })).toBe(true);
    // The question pair replays too: a pending card comes back clickable, a settled one settled.
    expect(
      replayableHistoryEvent({ type: "user_question", id: "q1", questions: [{ question: "Which?", options: [] }] }),
    ).toBe(true);
    expect(replayableHistoryEvent({ type: "question_result", id: "q1", answers: [{ selected: ["A"] }] })).toBe(true);
  });

  it("o subagente de um slash command volta no F5 debaixo do comando", () => {
    expect(replayableHistoryEvent({ type: "command_agent", id: "a09fbdb6c48e2a951", description: "/code-review" })).toBe(true);
  });

  /**
   * The REASONING is of the MOMENT, like `turn_absorbed`: it serves whoever is waiting right now.
   * Recording it would fill the log (replay limit: 500 events) with yesterday's thinking, pushing the
   * real conversation — message, tool, response — out of the replay. What stays on disk is the conversation.
   */
  it("NÃO grava o raciocínio: ele é orientação ao vivo, não conversa", () => {
    expect(replayableHistoryEvent({ type: "thinking", text: "vou ler o arquivo" })).toBe(false);
    expect(replayableHistoryEvent({ type: "thinking_delta", text: "vou " })).toBe(false);
  });

  /** The tool's progress is of the instant: the full `tool_use` is what the conversation keeps. */
  it("NÃO grava o começo nem o progresso de uma ferramenta", () => {
    expect(replayableHistoryEvent({ type: "tool_use_start", id: "t1", name: "Write" })).toBe(false);
    expect(replayableHistoryEvent({ type: "tool_input_progress", id: "t1", bytes: 10 })).toBe(false);
    expect(replayableHistoryEvent({ type: "tool_progress", id: "t1", elapsedSeconds: 4 })).toBe(false);
  });

  it("drops the connection's own chatter: deltas, ready, session, results, errors", () => {
    expect(replayableHistoryEvent({ type: "assistant_delta", text: "oi" })).toBe(false);
    expect(replayableHistoryEvent({ type: "ready" })).toBe(false);
    expect(replayableHistoryEvent({ type: "session", sessionId: "s" })).toBe(false);
    expect(replayableHistoryEvent({ type: "result", isError: false })).toBe(false);
    expect(replayableHistoryEvent({ type: "error", message: "driver exited (code 1)" })).toBe(false);
    // a permission without an id is the auto-allowed bulk — noise the chat never drew
    expect(
      replayableHistoryEvent({ type: "permission", tool: "Read", decision: "allow", sensitive: false }),
    ).toBe(false);
  });

  it("a MIRRORED terminal event survives the round trip with its stamp, tid and time", async () => {
    const mirrored: HistoryEvent = {
      type: "user",
      text: "ok boa como a gnt segue?",
      at: 1_756_680_000_000,
      source: "terminal",
      tid: "u1",
    };
    await publishExternalMessage(CARD, mirrored);
    expect(await readHistory(CARD)).toEqual([mirrored]);
  });
});

describe("appendHistory / readHistory", () => {
  it("what one connect appends, the next connect reads back in order", async () => {
    await appendHistory(CARD, { type: "user", text: "manda a primeira", at: 1 });
    await appendHistory(CARD, { type: "assistant_text", text: "feito", at: 2 });
    const events = await readHistory(CARD);
    expect(events).toEqual([
      { type: "user", text: "manda a primeira", at: 1 },
      { type: "assistant_text", text: "feito", at: 2 },
    ]);
  });

  it("a card with no history reads as empty, not as an error", async () => {
    expect(await readHistory(CARD)).toEqual([]);
  });

  it("survives a torn last line (crash mid-append) by skipping it", async () => {
    await appendHistory(CARD, { type: "user", text: "inteira" });
    const file = join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, `{"type":"assistant_te`, "utf8");
    expect(await readHistory(CARD)).toEqual([{ type: "user", text: "inteira" }]);
  });

  it("refuses an id that is not id-shaped — the card id names a file, never a path", async () => {
    // append never throws (fire-and-forget path), but nothing may be written outside the dir
    await appendHistory("../../etc/passwd", { type: "user", text: "nope" });
    expect(await readHistory(CARD)).toEqual([]);
    await expect(rm(join(dir, SDK_HISTORY_DIR, "../../etc"), { force: true })).resolves.toBeUndefined();
  });

  it("replays only the last `limit` events and compacts a log that outgrew the window", async () => {
    const limit = 5;
    const total = limit * HISTORY_COMPACT_FACTOR + 3;
    for (let i = 0; i < total; i += 1) {
      await appendHistory(CARD, { type: "user", text: `m${i}` });
    }
    const events = await readHistory(CARD, limit);
    expect(events.map((e) => (e as { text: string }).text)).toEqual(["m18", "m19", "m20", "m21", "m22"]);
    // the compaction rewrote the file down to the replay window
    const file = join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    expect(lines.length).toBe(limit);
    // and a subsequent append lands after the compacted tail
    await appendHistory(CARD, { type: "user", text: "depois" });
    const after = await readHistory(CARD, limit);
    expect((after[after.length - 1] as { text: string }).text).toBe("depois");
  });

  /**
   * A fleet of subagents writes hundreds of `tool_use`/`assistant_text` with `parentToolUseId` in
   * a few minutes. Counted in the same window as the main agent, they pushed the whole conversation
   * out of the replay: the F5 came back with only the subagents' activity, without one message from the person.
   */
  describe("a janela do replay é contada pelo agente principal", () => {
    const sub = (i: number, parent = "agent-1"): HistoryEvent =>
      ({ type: "tool_use", id: `s${i}`, name: "Read", input: { file_path: `/f${i}` }, parentToolUseId: parent });
    const texts = (events: HistoryEvent[]) =>
      events.filter((e) => !(e as { parentToolUseId?: string }).parentToolUseId).map((e) => (e as { text?: string }).text);

    it("uma frota maior que a janela não tira a conversa principal do replay", async () => {
      await appendHistory(CARD, { type: "user", text: "faz a análise" });
      await appendHistory(CARD, { type: "assistant_text", text: "vou disparar a frota" });
      for (let i = 0; i < 600; i += 1) await appendHistory(CARD, sub(i));
      await appendHistory(CARD, { type: "assistant_text", text: "a frota terminou" });

      const replay = await readHistory(CARD);
      expect(texts(replay)).toEqual(["faz a análise", "vou disparar a frota", "a frota terminou"]);
    });

    it("as linhas dos subagentes seguem no replay, na ordem, intercaladas com o principal", async () => {
      await appendHistory(CARD, { type: "user", text: "u" });
      await appendHistory(CARD, { type: "tool_use", id: "agent-1", name: "Agent", input: { description: "d" } });
      await appendHistory(CARD, sub(0));
      await appendHistory(CARD, { type: "assistant_text", text: "lendo", parentToolUseId: "agent-1" });
      await appendHistory(CARD, { type: "assistant_text", text: "fim" });
      const replay = await readHistory(CARD);
      expect(replay.map((e) => e.type)).toEqual(["user", "tool_use", "tool_use", "assistant_text", "assistant_text"]);
    });

    it("conta `limit` eventos do principal e só os subagentes DEPOIS do primeiro deles", async () => {
      const limit = 3;
      await appendHistory(CARD, { type: "user", text: "m0" });
      await appendHistory(CARD, sub(0)); // before the main agent's window: left out
      for (let i = 1; i <= 3; i += 1) {
        await appendHistory(CARD, { type: "user", text: `m${i}` });
        await appendHistory(CARD, sub(i));
      }
      const replay = await readHistory(CARD, limit);
      expect(replay.map((e) => (e as { text?: string; id?: string }).text ?? (e as { id: string }).id))
        .toEqual(["m1", "s1", "m2", "s2", "m3", "s3"]);
    });

    it("os subagentes têm teto próprio: os `limit` mais recentes, sem inchar o frame do replay", async () => {
      const limit = 3;
      await appendHistory(CARD, { type: "user", text: "m0" });
      for (let i = 0; i < 10; i += 1) await appendHistory(CARD, sub(i));
      const replay = await readHistory(CARD, limit);
      expect(replay.map((e) => (e as { text?: string; id?: string }).text ?? (e as { id: string }).id))
        .toEqual(["m0", "s7", "s8", "s9"]);
    });

    it("a compactação grava a mesma janela que o replay mostra — a conversa principal fica no arquivo", async () => {
      const limit = 2;
      await appendHistory(CARD, { type: "user", text: "pergunta" });
      await appendHistory(CARD, { type: "assistant_text", text: "resposta" });
      for (let i = 0; i < limit * HISTORY_COMPACT_FACTOR + 5; i += 1) await appendHistory(CARD, sub(i));
      const replay = await readHistory(CARD, limit);
      const file = join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
      const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as HistoryEvent);
      expect(lines).toEqual(replay);
      expect(texts(lines)).toEqual(["pergunta", "resposta"]);
    });
  });

  it("interleaved appends serialize into whole lines", async () => {
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 20; i += 1) writes.push(appendHistory(CARD, { type: "user", text: `p${i}` }));
    await Promise.all(writes);
    const events = (await readHistory(CARD)) as Array<HistoryEvent & { text: string }>;
    expect(events.length).toBe(20);
    expect(events.map((e) => e.text)).toEqual(Array.from({ length: 20 }, (_, i) => `p${i}`));
  });

  it("round-trips a message's provenance (`from`) — the replay carries the sender verbatim", async () => {
    const from = { kind: "agent" as const, name: "card preview", sourceCardId: "c1", sourceProjectId: "p1" };
    await appendHistory(CARD, { type: "user", text: "oi", at: 7, from });
    const [event] = await readHistory(CARD);
    expect(event).toEqual({ type: "user", text: "oi", at: 7, from });
  });
});

describe("external messages (an agent talking to this card)", () => {
  it("publishExternalMessage appends to the log AND notifies subscribers; unsubscribe stops it", async () => {
    const from = { kind: "agent" as const, name: "maestro" };
    const seen: HistoryEvent[] = [];
    const off = onExternalMessage(CARD, (e) => seen.push(e));
    await publishExternalMessage(CARD, { type: "user", text: "delegado", at: 1, from });
    off();
    await publishExternalMessage(CARD, { type: "user", text: "depois do off", at: 2, from });
    expect(seen).toEqual([{ type: "user", text: "delegado", at: 1, from }]);
    // both landed in the log regardless of who was listening
    expect((await readHistory(CARD)).map((e) => (e as { text: string }).text)).toEqual(["delegado", "depois do off"]);
  });

  it("subscriptions are per card — another card's chat hears nothing", async () => {
    const seen: HistoryEvent[] = [];
    const off = onExternalMessage("bbbb498d1-98dd-44b6-97ee-c06a181c376", (e) => seen.push(e));
    await publishExternalMessage(CARD, { type: "user", text: "para outro card", at: 1 });
    off();
    expect(seen).toEqual([]);
  });
});


/**
 * REWINDING THE LOG. Editing a message rewinds the session (`resumeSessionAt`): the model loses the
 * original, the half answer and the tools in between. The log HAS to lose them too — otherwise an
 * F5 replays a conversation the model does not have, and the screen and the model start disagreeing about what
 * was said, which is exactly the bug the rewind existed to fix.
 *
 * What these tests attack is the cut: cutting too much loses real conversation (unrecoverable),
 * cutting too little leaves the screen lying. The cases below are the ones that break a naive cut.
 */
describe("rewindHistory — o corte tem de ser exato nos dois sentidos", () => {
  const write = async (events: HistoryEvent[]) => {
    for (const e of events) await appendHistory(CARD, e);
  };
  const read = async (): Promise<HistoryEvent[]> => {
    const raw = await readFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), "utf8");
    return raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as HistoryEvent);
  };

  it("editar a PRIMEIRA mensagem, reenviada depois com as mesmas palavras, corta desde a primeira cópia (produção, 2026-10-19)", async () => {
    await write([
      { type: "user", text: "crie o mcp" },
      { type: "assistant_text", text: "Failed to authenticate" },
      { type: "user", text: "crie o mcp" },
      { type: "assistant_text", text: "Failed to authenticate" },
      { type: "message_edited", originalText: "crie o mcp", first: true },
      { type: "user", text: "crie o mcp, agora sim", sent: "[correção…] crie o mcp, agora sim" },
    ]);
    expect(await rewindHistory(CARD, "crie o mcp", "crie o mcp, agora sim", { first: true })).toBe(5);
    expect(await read()).toEqual([{ type: "user", text: "crie o mcp, agora sim" }]);
  });

  it("sem `first`, a mesma conversa corta só desde a cópia mais nova (a regra de sempre)", async () => {
    await write([
      { type: "user", text: "crie o mcp" },
      { type: "assistant_text", text: "Failed to authenticate" },
      { type: "user", text: "crie o mcp" },
      { type: "assistant_text", text: "Failed to authenticate" },
      { type: "message_edited", originalText: "crie o mcp" },
      { type: "user", text: "nova" },
    ]);
    expect(await rewindHistory(CARD, "crie o mcp", "nova")).toBe(3);
    expect((await read()).map((e) => e.type)).toEqual(["user", "assistant_text", "user"]);
  });

  it("corta exatamente o miolo: o original, a resposta pela metade e a nota — e nada mais", async () => {
    await write([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta da primeira" },
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia resposta" },
      { type: "tool_use", tool: "Bash" } as HistoryEvent,
      { type: "system_note", text: "turn-interrupted-edit" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ]);
    expect(await rewindHistory(CARD, "errada")).toBe(5);
    expect(await read()).toEqual([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta da primeira" },
      { type: "user", text: "certa" },
    ]);
  });

  it("com a MESMA frase dita duas vezes, corta o par mais RECENTE — não o primeiro", async () => {
    await write([
      { type: "user", text: "roda os testes" },
      { type: "assistant_text", text: "verde" },
      { type: "user", text: "outra coisa" },
      { type: "assistant_text", text: "ok" },
      { type: "user", text: "roda os testes" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "roda os testes" },
      { type: "user", text: "roda só o back" },
    ]);
    await rewindHistory(CARD, "roda os testes");
    const kept = await read();
    // the first time the sentence was said, and its answer, are still there
    expect(kept.slice(0, 4)).toEqual([
      { type: "user", text: "roda os testes" },
      { type: "assistant_text", text: "verde" },
      { type: "user", text: "outra coisa" },
      { type: "assistant_text", text: "ok" },
    ]);
    expect(kept.at(-1)).toEqual({ type: "user", text: "roda só o back" });
    expect(kept.some((e) => e.type === "assistant_text" && e.text === "meia")).toBe(false);
  });

  it("NÃO corta nada quando falta uma das duas pontas — perder conversa é pior que uma linha velha", async () => {
    const base: HistoryEvent[] = [
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "user", text: "certa" },
    ];
    await write(base); // without the message_edited marker
    expect(await rewindHistory(CARD, "errada")).toBe(0);
    expect(await read()).toEqual(base);

    // and without the original (a compaction already took the message away)
    await rm(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), { force: true });
    const semOriginal: HistoryEvent[] = [
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ];
    await write(semOriginal);
    expect(await rewindHistory(CARD, "errada")).toBe(0);
    expect(await read()).toEqual(semOriginal);
  });

  it("marcador ANTES do original não corta NEM DUPLICA — a ordem impossível não corrompe o log", async () => {
    // With an event BETWEEN the marker and the original, a naive cut (slice(0,start) + slice(mark+1))
    // would return that event twice. Two guards prevent it: the order check and the "cut
    // less than zero" one — the second alone already saves it, so this test aims at the SYMPTOM (log intact,
    // no duplicate) and not at which of the two acted.
    const fora: HistoryEvent[] = [
      { type: "message_edited", originalText: "errada" },
      { type: "assistant_text", text: "no meio" },
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
    ];
    await write(fora);
    expect(await rewindHistory(CARD, "errada")).toBe(0);
    const kept = await read();
    expect(kept).toEqual(fora);
    expect(kept.filter((e) => e.type === "assistant_text" && e.text === "no meio")).toHaveLength(1);
  });

  it("quando o corte leva TUDO, o arquivo fica vazio e utilizável — não meio-escrito", async () => {
    await write([
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "errada" },
    ]);
    expect(await rewindHistory(CARD, "errada")).toBe(3);
    expect(await readHistory(CARD)).toEqual([]);
    await appendHistory(CARD, { type: "user", text: "recomeçando" });
    expect(await readHistory(CARD)).toEqual([{ type: "user", text: "recomeçando" }]);
  });

  it("uma linha rasgada (crash no meio de um append) não sobrevive à reescrita — e nada mais se perde", async () => {
    // Behaviour PINNED here on purpose: the invalid line was already invisible to the replay, and the
    // rewrite discards it. What must not happen is it taking good lines along.
    await write([{ type: "user", text: "errada" }]);
    const file = join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
    await appendFile(file, '{"type":"assistant_text","text":"rasg\n', "utf8");
    await write([
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ]);
    await rewindHistory(CARD, "errada");
    expect(await read()).toEqual([{ type: "user", text: "certa" }]);
  });

  it("o texto tem de bater INTEIRO: um prefixo ou um trecho não corta a conversa de ninguém", async () => {
    const base: HistoryEvent[] = [
      { type: "user", text: "roda os testes do back" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "roda os testes do back" },
      { type: "user", text: "roda tudo" },
    ];
    await write(base);
    for (const quaseIgual of ["roda os testes", "roda os testes do back ", "RODA OS TESTES DO BACK", ""]) {
      expect(await rewindHistory(CARD, quaseIgual)).toBe(0);
    }
    expect(await read()).toEqual(base);
  });

  /**
   * AN EDITED MESSAGE'S `sent` IS A BET, AND THE REWIND SETTLES THE BET.
   *
   * An edit's new line is written with `sent` = the supersede wrapper, because at write time
   * nobody knows yet which of the two forms the edit will take — the driver is the one that chooses.
   * If it managed to rewind, the model read the CLEAN text and the wrapper never existed: leaving it
   * there makes `replayDedupeKey` search the transcript for words that are not there, and the next
   * connect draws the corrected message TWICE — once from the log, once from the transcript.
   */
  it("limpa o `sent` da mensagem nova: depois de rebobinar, o invólucro nunca foi dito", async () => {
    await write([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "errada" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa", sent: "[correção do usuário…] certa" } as HistoryEvent,
    ]);
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(2);
    expect(await read()).toEqual([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "certa" },
    ]);
  });

  /**
   * THE GRACE PERIOD'S ORPHAN NOTE. When the old turn does not close, the screen sends the edit
   * anyway — the marker and the new message are written BEFORE the aborted turn reports its end, and
   * the note narrating the half answer lands after the marker, outside the cut. It talks about an
   * answer the rewind erased: it has to go too.
   */
  it("tira a nota do corte que ficou DEPOIS do marcador — ela narra a resposta que sumiu", async () => {
    await write([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
      { type: "system_note", text: "turn-interrupted-edit" }, // arrived late: the result came afterwards
    ]);
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(4);
    expect(await read()).toEqual([
      { type: "user", text: "primeira" },
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "certa" },
    ]);
  });

  it("e as OUTRAS notas da cauda ficam — só a do turno cortado é que mentiria", async () => {
    await write([
      { type: "user", text: "errada" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
      { type: "system_note", text: "turn-interrupted" },
      { type: "system_note", text: "O painel foi atualizado — retomando." },
    ]);
    await rewindHistory(CARD, "errada", "certa");
    expect(await read()).toEqual([
      { type: "user", text: "certa" },
      { type: "system_note", text: "O painel foi atualizado — retomando." },
    ]);
  });

  it("uma nota ANTES do marcador já saía pelo corte — e continua saindo", async () => {
    await write([
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "system_note", text: "turn-interrupted-edit" }, // the ordinary path: before the marker
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ]);
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(4);
    expect(await read()).toEqual([{ type: "user", text: "certa" }]);
  });

  it("sem o corte não há reparo: o `sent` de uma edição ANTIGA não é dano colateral", async () => {
    // The scenario the anchorless search spoiled: this edit's line already went out in a compaction,
    // and the same sentence shows up in an EARLIER edit, where the wrapper is real (that one was a
    // real supersede). Cleaning there would recreate the duplicated bubble on a message nobody
    // touched — so, without both ends of the cut, the file is not rewritten.
    const base: HistoryEvent[] = [
      { type: "user", text: "certa", sent: "[correção do usuário…] certa" } as HistoryEvent,
    ];
    await write(base);
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(0);
    expect(await read()).toEqual(base);
  });

  it("limpa só dentro da CAUDA do corte — uma edição mais antiga com as mesmas palavras fica de pé", async () => {
    await write([
      { type: "user", text: "certa", sent: "envolvida antiga" } as HistoryEvent, // real supersede, way back
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "errada" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa", sent: "envolvida nova" } as HistoryEvent, // the current edit
    ]);
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(2);
    expect(await read()).toEqual([
      { type: "user", text: "certa", sent: "envolvida antiga" },
      { type: "assistant_text", text: "resposta" },
      { type: "user", text: "certa" },
    ]);
  });

  it("sem o texto novo (um `rewound` sem par) nada é tocado — nem o corte, nem o `sent`", async () => {
    const base: HistoryEvent[] = [
      { type: "user", text: "certa", sent: "envolvida" } as HistoryEvent,
    ];
    await write(base);
    expect(await rewindHistory(CARD, "errada")).toBe(0);
    expect(await read()).toEqual(base);
  });

  it("não reescreve o arquivo quando não há nada a cortar NEM a limpar", async () => {
    const base: HistoryEvent[] = [{ type: "user", text: "certa" }];
    await write(base);
    const antes = await stat(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`));
    expect(await rewindHistory(CARD, "errada", "certa")).toBe(0);
    const depois = await stat(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`));
    expect(depois.mtimeMs).toBe(antes.mtimeMs);
  });

  it("um card sem log nenhum não explode e não cria arquivo", async () => {
    await expect(rewindHistory("0a9faddc-ec6f-44b2-a58c-fa4e6222686c", "seja o que for")).resolves.toBe(0);
  });

  it("uma mensagem que chega DURANTE o corte não se perde (appends e corte são serializados)", async () => {
    await write([
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ]);
    // fired together, with no await between them: the per-card queue is what keeps the cut from
    // overwriting an append that happened in the middle of the read-write.
    const corte = rewindHistory(CARD, "errada");
    const chegando = appendHistory(CARD, { type: "user", text: "chegou no meio" });
    await Promise.all([corte, chegando]);
    const kept = await read();
    expect(kept.some((e) => e.type === "user" && e.text === "chegou no meio")).toBe(true);
    expect(kept.some((e) => e.type === "user" && e.text === "errada")).toBe(false);
  });

  it("o replay depois do corte devolve a conversa que o modelo tem, e o arquivo fica legível", async () => {
    await write([
      { type: "user", text: "errada" },
      { type: "assistant_text", text: "meia" },
      { type: "message_edited", originalText: "errada" },
      { type: "user", text: "certa" },
    ]);
    await rewindHistory(CARD, "errada");
    expect(await readHistory(CARD)).toEqual([{ type: "user", text: "certa" }]);
    const raw = await readFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), "utf8");
    expect(raw.endsWith("\n")).toBe(true); // NDJSON: the next append must not stick to the last line
    await appendHistory(CARD, { type: "assistant_text", text: "depois" });
    expect(await readHistory(CARD)).toEqual([
      { type: "user", text: "certa" },
      { type: "assistant_text", text: "depois" },
    ]);
  });
});

describe("removeHistory (the card is being deleted)", () => {
  it("deletes the log — not empties it — and a second call is fine", async () => {
    await appendHistory(CARD, { type: "user", text: "segredo" });
    await appendHistory(CARD, { type: "assistant_text", text: "resposta" });
    expect(await readHistory(CARD)).toHaveLength(2);

    await removeHistory(CARD);

    expect(await readHistory(CARD)).toEqual([]);
    await expect(readFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), "utf8")).rejects.toThrow();
    await expect(removeHistory(CARD)).resolves.toBeUndefined();
  });

  it("does not race an append in flight: whatever was being written goes with the file", async () => {
    // Both are queued on the card's chain, so the delete runs AFTER the append instead of leaving
    // a file recreated behind it.
    const appending = appendHistory(CARD, { type: "user", text: "última palavra" });
    const deleting = removeHistory(CARD);
    await Promise.all([appending, deleting]);
    expect(await readHistory(CARD)).toEqual([]);
  });

  it("refuses an id that is not id-shaped — no path from a URL reaches the fs", async () => {
    await expect(removeHistory("../../etc/passwd")).rejects.toThrow(/invalid card id/);
  });
});

/**
 * The edit of a message the model NEVER read goes with the clean text. The edit's line was
 * written with `sent` = wrapper (nobody knew the form yet), and it is by `sent` that the replay matches the
 * line with the transcript: leaving it there made the next connection draw the message TWICE.
 */
describe("unwrapEditedMessage — tira o invólucro de uma edição que foi limpa", () => {
  const read = async (): Promise<HistoryEvent[]> => {
    const raw = await readFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), "utf8");
    return raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as HistoryEvent);
  };

  it("tira o `sent` da linha logo após o marcador, sem cortar nada", async () => {
    const events: HistoryEvent[] = [
      { type: "user", text: "A" },
      { type: "message_edited", originalText: "A" },
      { type: "user", text: "B", sent: "[correção…]" } as HistoryEvent,
    ];
    for (const e of events) await appendHistory(CARD, e);
    expect(await unwrapEditedMessage(CARD, "A", "B")).toBe(true);
    expect(await read()).toEqual([
      { type: "user", text: "A" },
      { type: "message_edited", originalText: "A" },
      { type: "user", text: "B" },
    ]);
  });

  it("ancorado no marcador MAIS RECENTE: o invólucro de uma edição antiga (que foi supersede) fica", async () => {
    const events: HistoryEvent[] = [
      { type: "user", text: "A" },
      { type: "message_edited", originalText: "A" },
      { type: "user", text: "A", sent: "[antigo]" } as HistoryEvent,
      { type: "message_edited", originalText: "A" },
      { type: "user", text: "A", sent: "[novo]" } as HistoryEvent,
    ];
    for (const e of events) await appendHistory(CARD, e);
    expect(await unwrapEditedMessage(CARD, "A", "A")).toBe(true);
    const kept = await read();
    expect((kept[2] as { sent?: string }).sent).toBe("[antigo]");
    expect((kept[4] as { sent?: string }).sent).toBeUndefined();
  });

  it("sem marcador, sem a linha ou sem log: não mexe em nada", async () => {
    expect(await unwrapEditedMessage(CARD, "A", "B")).toBe(false);
    await appendHistory(CARD, { type: "user", text: "B", sent: "[x]" } as HistoryEvent);
    expect(await unwrapEditedMessage(CARD, "A", "B")).toBe(false);
    expect((await read())[0]).toEqual({ type: "user", text: "B", sent: "[x]" });
  });
});

/**
 * The `tool_use` went to the log with the WHOLE input — the `content` of each Write, the `old_string`/`new_string`
 * of each Edit. Twenty 500 KB Writes made a 10 MB log with 20 events, which never compacted
 * (compaction was by count only) and which every turn end re-read and parsed whole.
 */
describe("input do tool_use no log", () => {
  const BIG = TOOL_INPUT_TEXT_MAX * 25;
  const rawLines = async (): Promise<HistoryEvent[]> => {
    const raw = await readFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), "utf8");
    return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as HistoryEvent);
  };

  it("capToolInput corta só a folha de texto grande, com a marca do que ficou de fora, e mantém a forma", () => {
    const input = {
      file_path: "/a.ts",
      content: "x".repeat(BIG),
      edits: [{ old_string: "y".repeat(BIG), new_string: "curto", replace_all: true }],
      todos: [{ content: "passo", status: "pending" }],
      n: 3,
      flag: false,
      none: null,
    };
    const capped = capToolInput(input) as typeof input;
    expect(capped.file_path).toBe("/a.ts");
    expect(capped.content.length).toBeLessThanOrEqual(TOOL_INPUT_TEXT_MAX);
    expect(capped.content.startsWith("x".repeat(1000))).toBe(true);
    expect(capped.content).toContain(`+${BIG - capped.content.indexOf("\n…")}`);
    expect(capped.edits[0]!.old_string.length).toBeLessThanOrEqual(TOOL_INPUT_TEXT_MAX);
    expect(capped.edits[0]!.new_string).toBe("curto");
    expect(capped.edits[0]!.replace_all).toBe(true);
    expect(capped.todos).toEqual(input.todos);
    expect([capped.n, capped.flag, capped.none]).toEqual([3, false, null]);
  });

  it("um texto no teto passa intacto, e cortar de novo o que já foi cortado não muda nada", () => {
    const exact = "z".repeat(TOOL_INPUT_TEXT_MAX);
    expect(capToolInput(exact)).toBe(exact);
    const once = capToolInput("w".repeat(BIG));
    expect(capToolInput(once)).toBe(once);
  });

  it("não parte um caractere fora do plano básico (par substituto) ao meio", () => {
    const capped = capToolInput("😀".repeat(TOOL_INPUT_TEXT_MAX)) as string;
    const kept = capped.slice(0, capped.indexOf("\n…"));
    expect(kept.length % 2).toBe(0);
    expect(kept).toBe("😀".repeat(kept.length / 2));
  });

  it("o tool_use vai ao log com o input capado; os outros eventos vão como vieram", async () => {
    await appendHistory(CARD, { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/a", content: "x".repeat(BIG) } });
    const long = "palavra ".repeat(TOOL_INPUT_TEXT_MAX);
    await appendHistory(CARD, { type: "assistant_text", text: long });
    const [tool, text] = await rawLines();
    const input = (tool as { input: { file_path: string; content: string } }).input;
    expect(input.file_path).toBe("/a");
    expect(input.content.length).toBeLessThanOrEqual(TOOL_INPUT_TEXT_MAX);
    expect((text as { text: string }).text).toBe(long);
  });

  it("um log antigo, gravado sem o teto, chega ao replay já capado", async () => {
    await mkdir(join(dir, SDK_HISTORY_DIR), { recursive: true });
    const old = { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/a", content: "x".repeat(BIG) } };
    await appendFile(join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`), `${JSON.stringify(old)}\n`, "utf8");
    const [tool] = await readHistory(CARD);
    expect((tool as { input: { content: string } }).input.content.length).toBeLessThanOrEqual(TOOL_INPUT_TEXT_MAX);
  });

  describe("compactação por tamanho", () => {
    const file = () => join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
    const writeRaw = async (events: object[]) => {
      await mkdir(join(dir, SDK_HISTORY_DIR), { recursive: true });
      await appendFile(file(), events.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
    };
    const write = (i: number, size: number) =>
      ({ type: "tool_use", id: `w${i}`, name: "Write", input: { file_path: `/f${i}`, content: "x".repeat(size) } });

    it("um log grande com poucos eventos é reescrito capado, sem perder um evento sequer", async () => {
      const events = [{ type: "user", text: "escreve os arquivos" }, ...Array.from({ length: 20 }, (_, i) => write(i, 500_000))];
      await writeRaw(events);
      expect((await stat(file())).size).toBeGreaterThan(HISTORY_COMPACT_SIZE);

      const replay = await readHistory(CARD);
      expect(replay).toHaveLength(21);
      expect((await stat(file())).size).toBeLessThan(TOOL_INPUT_TEXT_MAX * 21 + 10_000);
      expect(await readHistory(CARD)).toEqual(replay);
    });

    it("abaixo do teto de tamanho e de contagem, nada é reescrito", async () => {
      await writeRaw([write(0, 1_000), write(1, 1_000)]);
      const before = (await stat(file())).ino;
      await readHistory(CARD);
      expect((await stat(file())).ino).toBe(before);
    });

    it("uma janela que já é grande não é reescrita a cada leitura — só quando a reescrita encolhe o arquivo", async () => {
      // Each event already fits within the input cap: cutting what is outside the window would gain almost nothing.
      const count = Math.ceil(HISTORY_COMPACT_SIZE / TOOL_INPUT_TEXT_MAX) + 10;
      await writeRaw(Array.from({ length: count }, (_, i) => write(i, TOOL_INPUT_TEXT_MAX - 100)));
      expect((await stat(file())).size).toBeGreaterThan(HISTORY_COMPACT_SIZE);
      const before = (await stat(file())).ino;
      expect(await readHistory(CARD)).toHaveLength(count);
      expect((await stat(file())).ino).toBe(before);
    });
  });
});

/**
 * Whoever only needs the END of the conversation (the question that closed the turn) read and parsed the whole log
 * at every turn end. The tail is read from the file's final bytes.
 */
describe("readHistoryTail — só o rabo do log", () => {
  const file = () => join(dir, SDK_HISTORY_DIR, `${CARD}.ndjson`);
  const lineOf = (e: object) => `${JSON.stringify(e)}\n`;

  it("um log menor que o rabo pedido vem inteiro, e diz que veio inteiro", async () => {
    await appendHistory(CARD, { type: "user", text: "a" });
    await appendHistory(CARD, { type: "assistant_text", text: "b" });
    expect(await readHistoryTail(CARD, 1024 * 1024)).toEqual({
      events: [{ type: "user", text: "a" }, { type: "assistant_text", text: "b" }],
      whole: true,
    });
  });

  it("começando no meio do arquivo, a linha partida do começo sai e o resto vem certo", async () => {
    const last = { type: "assistant_text", text: "fechou" };
    await appendHistory(CARD, { type: "user", text: "x".repeat(5_000) });
    await appendHistory(CARD, last);
    const tail = await readHistoryTail(CARD, Buffer.byteLength(lineOf(last)) + 100);
    expect(tail).toEqual({ events: [last], whole: false });
  });

  it("o corte no meio de um caractere de vários bytes não vira lixo", async () => {
    const last = { type: "assistant_text", text: "ação concluída 😀 — quer revisar?" };
    await appendHistory(CARD, { type: "user", text: "ç😀".repeat(2_000) });
    await appendHistory(CARD, last);
    const lastBytes = Buffer.byteLength(lineOf(last));
    // Every possible cut inside the line before, including in the middle of a "😀" (4 bytes).
    for (let extra = 1; extra <= 12; extra += 1) {
      expect(await readHistoryTail(CARD, lastBytes + extra)).toEqual({ events: [last], whole: false });
    }
  });

  it("um rabo que não chega a ter uma linha inteira volta vazio, sem fingir que é o log inteiro", async () => {
    await appendHistory(CARD, { type: "user", text: "y".repeat(1_000) });
    expect(await readHistoryTail(CARD, 100)).toEqual({ events: [], whole: false });
  });

  it("sem log, vazio e inteiro", async () => {
    expect(await readHistoryTail(CARD, 1024)).toEqual({ events: [], whole: true });
  });

  it("não compacta: é leitura, não manutenção", async () => {
    await mkdir(join(dir, SDK_HISTORY_DIR), { recursive: true });
    await appendFile(file(), lineOf({ type: "user", text: "z".repeat(HISTORY_COMPACT_SIZE + 10) }), "utf8");
    const before = (await stat(file())).ino;
    await readHistoryTail(CARD, 1024);
    expect((await stat(file())).ino).toBe(before);
  });
});

describe("/btw no log do card", () => {
  it("a resposta fica (o F5 a redesenha); a falha passageira não vira linha eterna", () => {
    expect(replayableHistoryEvent({ type: "btw_answer", id: "b1", question: "q", text: "r" })).toBe(true);
    expect(replayableHistoryEvent({ type: "btw_answer", id: "b2", question: "q", error: "fila cheia" })).toBe(false);
  });
});

describe("compactação no log do card", () => {
  it("o desfecho fica (o F5 redesenha o divisor); o início não — quem está rodando agora é estado, não log", () => {
    expect(replayableHistoryEvent({ type: "compaction", phase: "done", preTokens: 180000, postTokens: 22000 })).toBe(true);
    expect(replayableHistoryEvent({ type: "compaction", phase: "failed", error: "interrompida" })).toBe(true);
    expect(replayableHistoryEvent({ type: "compaction", phase: "started" })).toBe(false);
  });
});
