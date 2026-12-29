import { describe, expect, it } from "vitest";
import {
  INITIAL_SDK_STATE,
  applySdkEvent,
  appendUserRow,
  coalesceDeltas,
  answerQuestion,
  appendBtwRow,
  btwQuestion,
  expireBtwRows,
  BTW_EXPIRE_MS,
  currentActivity,
  findLongToolWait,
  LONG_TOOL_WAIT_SECONDS,
  decidePermission,
  deliveredUserTexts,
  dropRewoundRows,
  groupSdkRows,
  liveActivityDetail,
  liveUserCids,
  markInterruptRequested,
  markUserEdited,
  parseSdkFrame,
  formatAgentResult,
  parseWorkflowScriptMeta,
  toolHeadline,
  toolLiveLabel,
  opensTurn,
  turnHasRoomForMore,
  toolSummary,
  type SdkChatState,
  type SdkEvent,
  type SdkRow,
} from "./sdkChat";
import { resetLanguage, setLanguage } from "@/i18n";
import { pendingDecisions } from "./pendingDecisions";
import { reconcileOutbox, sendMark } from "./sdkOutbox";

function feed(events: SdkEvent[], from: SdkChatState = INITIAL_SDK_STATE): SdkChatState {
  return events.reduce((state, event) => applySdkEvent(state, event), from);
}

describe("parseSdkFrame", () => {
  it("parses a typed frame and rejects junk", () => {
    expect(parseSdkFrame(`{"type":"ready"}`)).toEqual({ type: "ready" });
    expect(parseSdkFrame("not json")).toBeNull();
    expect(parseSdkFrame(`"just a string"`)).toBeNull();
    expect(parseSdkFrame(`{"noType":true}`)).toBeNull();
  });
});

describe("message provenance (from)", () => {
  const agent = { kind: "agent" as const, name: "card preview", sourceCardId: "c1", sourceProjectId: "p1" };

  it("parseSdkFrame keeps a valid `from` and drops a malformed one", () => {
    expect(parseSdkFrame(JSON.stringify({ type: "user", text: "oi", from: agent }))?.from).toEqual(agent);
    expect(parseSdkFrame(JSON.stringify({ type: "user", text: "oi", from: { kind: "ghost" } }))?.from).toBeUndefined();
  });

  it("a user event with provenance becomes a user row that says who sent it", () => {
    const state = feed([{ type: "user", text: "roda os testes", from: agent }]);
    expect(state.rows).toEqual([{ kind: "user", id: "u:1", text: "roda os testes", state: "sent", from: agent }]);
  });

  it("one's own send (appendUserRow without from) stays unlabelled", () => {
    const state = appendUserRow(INITIAL_SDK_STATE, "oi");
    expect(state.rows[0]).toEqual({ kind: "user", id: "u:1", text: "oi", state: "sent", from: undefined });
  });
});

describe("applySdkEvent", () => {
  it("ready arms the view; a resume id becomes the session, never a line in the log", () => {
    const state = feed([{ type: "ready", resume: "abc-123" }]);
    expect(state.ready).toBe(true);
    expect(state.sessionId).toBe("abc-123");
    expect(state.rows).toEqual([]);
  });

  it("system_note draws the panel's own line as a muted note, never a bubble, never a turn", () => {
    // The deploy-resume line ("o turno foi interrompido por uma atualização do painel…"): replayed
    // from the history like any other event, rendered like the terminal-activity note.
    const state = feed([
      { type: "ready" },
      { type: "system_note", text: "O turno foi interrompido por uma atualização do painel — retomando automaticamente…" },
    ]);
    expect(state.rows).toEqual([
      { kind: "note", id: "note:1", text: "O turno foi interrompido por uma atualização do painel — retomando automaticamente…" },
    ]);
    expect(state.turnActive).toBe(false); // a note is about the conversation, not work in flight
  });

  it("streams deltas into ONE growing assistant row, consolidated by assistant_text", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "Olá" },
      { type: "assistant_delta", text: ", Alex" },
      { type: "assistant_text", text: "Olá, Alex!" },
    ]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ kind: "assistant", text: "Olá, Alex!", streaming: false });
    expect(state.turnActive).toBe(true);
  });

  it("a tool call settles the streaming block and adds a compact line", () => {
    const state = feed([
      { type: "assistant_delta", text: "Vou rodar os testes." },
      { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } },
    ]);
    expect(state.rows).toHaveLength(2);
    expect(state.rows[0]).toMatchObject({ kind: "assistant", streaming: false });
    expect(state.rows[1]).toMatchObject({ kind: "tool", id: "toolu_1", name: "Bash", summary: "npm test" });
  });

  it("permission_request becomes a pending card; the driver's echo settles it", () => {
    let state = feed([
      { type: "permission_request", id: "perm_1", tool: "Bash", input: { command: "rm -rf ." }, reason: "sensitive" },
    ]);
    expect(state.rows[0]).toMatchObject({ kind: "permission", id: "perm_1", outcome: "pending", summary: "rm -rf ." });
    state = applySdkEvent(state, { type: "permission", id: "perm_1", tool: "Bash", decision: "deny", sensitive: true });
    expect(state.rows[0]).toMatchObject({ kind: "permission", outcome: "denied" });
  });

  it("a timeout deny is told apart from a human deny", () => {
    const state = feed([
      { type: "permission_request", id: "perm_2", tool: "Bash" },
      { type: "permission", id: "perm_2", tool: "Bash", decision: "deny", sensitive: true, timedOut: true },
    ]);
    expect(state.rows[0]).toMatchObject({ kind: "permission", outcome: "timeout" });
  });

  it("auto-allowed (non-escalated) permission events draw NOTHING — they are the bulk", () => {
    const state = feed([{ type: "permission", tool: "Read", decision: "allow", sensitive: false }]);
    expect(state.rows).toEqual([]);
  });

  it("result ends the turn and captures the session id; an error result is shown", () => {
    const ok = feed([
      { type: "assistant_delta", text: "…" },
      { type: "result", isError: false, sessionId: "s-1" },
    ]);
    expect(ok.turnActive).toBe(false);
    expect(ok.sessionId).toBe("s-1");
    expect(ok.rows.filter((r) => r.kind === "error")).toHaveLength(0);

    const bad = feed([{ type: "result", isError: true, result: "boom" }]);
    expect(bad.rows[0]).toMatchObject({ kind: "error", text: "boom" });
  });

  it("o result do turno cortado por um envio urgente mantém o turno aceso quando o back diz que outro segue em voo", () => {
    const cut = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
      { type: "result", isError: false, turnActive: true },
    ]);
    expect(cut.turnActive).toBe(true);
    expect(applySdkEvent(cut, { type: "result", isError: false, turnActive: false }).turnActive).toBe(false);
  });

  /**
   * The MUTE bubble: an interrupted turn comes back as `is_error` with no `result` text, and the
   * reducer used to write the bare string "error" into a red row. Two rules replaced it.
   */
  it("an error result with no words carries a translatable sentinel, never the word 'error'", () => {
    const state = feed([{ type: "result", isError: true, subtype: "error_during_execution" }]);
    expect(state.rows[0]).toMatchObject({ kind: "error", text: "sdk-error:turn-failed|error_during_execution" });

    const bare = feed([{ type: "result", isError: true }]);
    expect(bare.rows[0]).toMatchObject({ kind: "error", text: "sdk-error:turn-failed" });
  });

  it("a stop WE asked for draws nothing: an aborted turn is not a failure", () => {
    const stopped = markInterruptRequested(feed([{ type: "ready" }, { type: "assistant_delta", text: "indo…" }]));
    const state = applySdkEvent(stopped, { type: "result", isError: true, subtype: "error_during_execution" });
    expect(state.rows.filter((r) => r.kind === "error")).toHaveLength(0);
    expect(state.turnActive).toBe(false);
    expect(state.interruptRequested).toBe(false); // one result consumes the flag

    // …and the NEXT failure, which nobody asked for, is drawn again
    const after = applySdkEvent(state, { type: "result", isError: true });
    expect(after.rows.filter((r) => r.kind === "error")).toHaveLength(1);
  });

  it("a reconnect drops the pending stop — it must not swallow a later real failure", () => {
    const stopped = markInterruptRequested(feed([{ type: "ready" }]));
    const reconnected = applySdkEvent(stopped, { type: "ready" });
    expect(reconnected.interruptRequested).toBe(false);
  });

  it("an error/parse_error with no text falls back to a sentinel instead of an empty red box", () => {
    const state = feed([{ type: "error", message: "" }, { type: "assistant_text", text: "x" }, { type: "parse_error", raw: "" }]);
    const errors = state.rows.filter((r) => r.kind === "error");
    expect(errors).toHaveLength(2);
    expect(errors.every((r) => r.kind === "error" && r.text === "sdk-error:no-detail")).toBe(true);
  });

  it("error and parse_error rows are visible, never swallowed", () => {
    const state = feed([
      { type: "error", message: "driver exited (code 1)" },
      { type: "parse_error", raw: "{bad" },
    ]);
    expect(state.rows.map((r) => r.kind)).toEqual(["error", "error"]);
  });

  it("collapses the SAME error repeated by a reconnect loop into one counted row", () => {
    // Flag off: every reconnect attempt is refused with the identical message. A validation
    // session once stacked ~14 copies of this banner; now it is one row that counts.
    const refusal = { type: "error", message: "the SDK driver is off (enable the sdkDriver setting)" } as const;
    const state = feed(Array.from({ length: 14 }, () => ({ ...refusal })));
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ kind: "error", text: refusal.message, count: 14 });
  });

  it("keeps DIFFERENT errors as separate rows, and a repeat after other rows starts fresh", () => {
    const state = feed([
      { type: "error", message: "a" },
      { type: "error", message: "b" },
      { type: "assistant_text", text: "hi" },
      { type: "error", message: "b" },
    ]);
    expect(state.rows.map((r) => (r.kind === "error" ? r.text : r.kind))).toEqual([
      "a",
      "b",
      "assistant",
      "b",
    ]);
    expect(state.rows.every((r) => r.kind !== "error" || (r.count ?? 1) === 1)).toBe(true);
  });

  it("collapses a repeated parse_error and a repeated error result too", () => {
    const parses = feed([
      { type: "parse_error", raw: "{bad" },
      { type: "parse_error", raw: "{bad" },
    ]);
    expect(parses.rows).toHaveLength(1);
    expect(parses.rows[0]).toMatchObject({ kind: "error", count: 2 });

    const results = feed([
      { type: "result", isError: true, result: "boom" },
      { type: "result", isError: true, result: "boom" },
    ]);
    expect(results.rows).toHaveLength(1);
    expect(results.rows[0]).toMatchObject({ kind: "error", text: "boom", count: 2 });
  });
});

describe("decidePermission", () => {
  it("is idempotent and never flips a settled outcome back to pending", () => {
    let state = feed([{ type: "permission_request", id: "p", tool: "Bash" }]);
    state = decidePermission(state, "p", "allowed");
    const settled = state;
    expect(decidePermission(settled, "p", "allowed")).toBe(settled); // no change, same object
    expect(decidePermission(settled, "p", "pending").rows[0]).toMatchObject({ outcome: "allowed" });
  });
});

describe("appendUserRow", () => {
  it("adds the sent message as its own row", () => {
    const state = appendUserRow(INITIAL_SDK_STATE, "faz o deploy");
    expect(state.rows[0]).toMatchObject({ kind: "user", text: "faz o deploy", state: "sent" });
  });
});

describe("history replay (the conversation must survive a remount)", () => {
  it("draws a replayed `user` event as the person's own bubble", () => {
    const state = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "manda a primeira" });
    expect(state.rows[0]).toMatchObject({ kind: "user", text: "manda a primeira" });
  });

  it("ignores a user event with no text", () => {
    expect(applySdkEvent(INITIAL_SDK_STATE, { type: "user" })).toBe(INITIAL_SDK_STATE);
  });

  it("rebuilds a whole replayed conversation in order", () => {
    let state = INITIAL_SDK_STATE;
    state = applySdkEvent(state, { type: "user", text: "roda os testes" });
    state = applySdkEvent(state, { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } });
    state = applySdkEvent(state, { type: "assistant_text", text: "Tudo verde." });
    state = applySdkEvent(state, { type: "ready" });
    expect(state.rows.map((r) => r.kind)).toEqual(["user", "tool", "assistant"]);
    expect(state.ready).toBe(true);
  });

  it("a replayed tail NEVER lights the spinner — nothing is running before `ready`", () => {
    // The production incident: replayed assistant/tool events carry no `result`, so they used to
    // leave "Trabalhando…" on until the driver finally said `ready` — a lie for however long the
    // driver took to boot (an npm install, a slow docker exec), or forever when it died silently.
    let state = applySdkEvent(INITIAL_SDK_STATE, { type: "tool_use", id: "t1", name: "Bash", input: {} });
    expect(state.turnActive).toBe(false);
    state = applySdkEvent(state, { type: "assistant_text", text: "replayed" });
    expect(state.turnActive).toBe(false);
    state = applySdkEvent(state, { type: "ready" });
    expect(state.turnActive).toBe(false);
    // Only a LIVE driver event (after ready) means work is happening.
    state = applySdkEvent(state, { type: "tool_use", id: "t2", name: "Bash", input: {} });
    expect(state.turnActive).toBe(true);
  });

  it("`ready` with turnActive:true LIGHTS the spinner — the reattach mid-turn", () => {
    // The user switched Terminal↔Chat with a turn running: the remounted view reattached to the live
    // driver, the synthesized `ready` arrived, and nothing re-lit "Trabalhando…" until the next
    // live event. The frame now carries the manager's real state: turn in flight = spinner on.
    let state = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "replayed" });
    state = applySdkEvent(state, { type: "assistant_text", text: "tail replayed" });
    state = applySdkEvent(state, { type: "ready", turnActive: true });
    expect(state.ready).toBe(true);
    expect(state.turnActive).toBe(true);
    // …and the turn's end still puts it out.
    state = applySdkEvent(state, { type: "result", isError: false });
    expect(state.turnActive).toBe(false);
  });

  it("`ready` with turnActive:false (or absent) keeps the spinner OFF", () => {
    let state = applySdkEvent(INITIAL_SDK_STATE, { type: "ready", turnActive: false });
    expect(state.turnActive).toBe(false);
    state = applySdkEvent(INITIAL_SDK_STATE, { type: "ready" });
    expect(state.turnActive).toBe(false);
  });

  it("`ready` with a resume settles a streaming row and adds no row", () => {
    let state = applySdkEvent(INITIAL_SDK_STATE, { type: "assistant_delta", text: "meio de fra" });
    state = applySdkEvent(state, { type: "ready", resume: "bfe63d25-95df-4c86-bf34-047b1366cc02" });
    expect(state.rows[0]).toMatchObject({ kind: "assistant", streaming: false });
    expect(state.rows).toHaveLength(1);
    expect(state.sessionId).toBe("bfe63d25-95df-4c86-bf34-047b1366cc02");
  });
});

describe("terminal mirror (the conversation that happens in the TUI)", () => {
  const ready: SdkEvent = { type: "ready" };

  it("a terminal-mirrored burst opens with ONE 'atividade no terminal' note", () => {
    const state = feed([
      ready,
      { type: "user", text: "ok boa como a gnt segue?", source: "terminal" },
      { type: "assistant_text", text: "Seguimos assim…", source: "terminal" },
      { type: "tool_use", id: "t9", name: "Bash", input: {}, source: "terminal" },
    ]);
    const notes = state.rows.filter((r) => r.kind === "note" && r.text === "terminal-activity");
    expect(notes).toHaveLength(1);
    expect(state.rows.map((r) => r.kind)).toEqual(["note", "user", "assistant", "tool"]);
  });

  it("terminal events never light 'Trabalhando…' — the terminal's work is told by the note", () => {
    const state = feed([
      ready,
      { type: "assistant_text", text: "resposta na TUI", source: "terminal" },
      { type: "tool_use", id: "t1", name: "Bash", input: {}, source: "terminal" },
    ]);
    expect(state.turnActive).toBe(false);
  });

  it("a driver turn between two terminal bursts starts a NEW note", () => {
    const state = feed([
      ready,
      { type: "assistant_text", text: "tui 1", source: "terminal" },
      { type: "assistant_text", text: "driver falando" },
      { type: "assistant_text", text: "tui 2", source: "terminal" },
    ]);
    const notes = state.rows.filter((r) => r.kind === "note" && r.text === "terminal-activity");
    expect(notes).toHaveLength(2);
  });

  it("a mirrored user message keeps its provenance", () => {
    const from = { kind: "user" as const, name: "alex" };
    const state = feed([ready, { type: "user", text: "oi", source: "terminal", from }]);
    const user = state.rows.find((r) => r.kind === "user");
    expect(user).toMatchObject({ text: "oi", from });
  });
});

describe("honest turn end (the driver closes every turn)", () => {
  it("an aborted result (interrupt, silent stall) clears the spinner", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "meio de fra" },
      { type: "result", isError: false, subtype: "aborted" },
    ]);
    expect(state.turnActive).toBe(false);
    expect(state.rows[0]).toMatchObject({ kind: "assistant", streaming: false });
  });
});

describe("toolSummary", () => {
  it("prefers the command, falls back to the file, and truncates long lines", () => {
    expect(toolSummary({ command: "ls -la" })).toBe("ls -la");
    expect(toolSummary({ file_path: "/work/a.ts" })).toBe("/work/a.ts");
    expect(toolSummary(undefined)).toBe("");
    expect(toolSummary({ command: "x".repeat(300) })).toHaveLength(120);
  });
});

describe("groupSdkRows", () => {
  it("folds a run of 3+ tool rows and leaves shorter runs flat", () => {
    const tools = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind: "tool" as const, id: `t${i}`, name: "Read", summary: "" }));
    expect(groupSdkRows(tools(3)).map((r) => r.kind)).toEqual(["tools"]);
    expect(groupSdkRows(tools(2)).map((r) => r.kind)).toEqual(["row", "row"]);
  });

  it("never folds a tool row that carries a diff: it breaks the run and stays on screen", () => {
    const read = (id: string): SdkRow => ({ kind: "tool", id, name: "Read", summary: "" });
    const edit: SdkRow = {
      kind: "tool",
      id: "e",
      name: "Edit",
      summary: "a.ts",
      input: { file_path: "a.ts", old_string: "x", new_string: "y" },
    };
    const rendered = groupSdkRows([read("r1"), read("r2"), read("r3"), edit, read("r4")]);
    expect(rendered.map((r) => [r.kind, r.id])).toEqual([
      ["tools", "r1"],
      ["row", "e"],
      ["row", "r4"],
    ]);
  });

  it("still folds an Edit mirrored from the terminal (no old/new strings, so no diff)", () => {
    const mirrored = (id: string): SdkRow => ({ kind: "tool", id, name: "Edit", summary: "", input: { description: "Edit(a.ts)" } });
    expect(groupSdkRows([mirrored("m1"), mirrored("m2"), mirrored("m3")]).map((r) => r.kind)).toEqual(["tools"]);
  });
});

describe("user questions (AskUserQuestion no chat)", () => {
  const QUESTIONS = [
    { question: "Formato?", header: "Format", options: [{ label: "Resumo" }, { label: "Detalhado" }] },
  ];

  it("a user_question draws a pending question card and keeps the turn alive", () => {
    const state = feed([
      { type: "ready" },
      { type: "user_question", id: "q_1", questions: QUESTIONS },
    ]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ kind: "question", id: "q_1", outcome: "pending" });
    expect(state.turnActive).toBe(true);
  });

  it("ignores a question with no id or no questions", () => {
    const ready = feed([{ type: "ready" }]);
    expect(applySdkEvent(ready, { type: "user_question", questions: QUESTIONS })).toBe(ready);
    expect(applySdkEvent(ready, { type: "user_question", id: "q_1", questions: [] })).toBe(ready);
  });

  it("a question_result settles the card — answered with the picks, unanswered without", () => {
    const pending = feed([
      { type: "ready" },
      { type: "user_question", id: "q_1", questions: QUESTIONS },
    ]);
    const answered = applySdkEvent(pending, { type: "question_result", id: "q_1", answers: [{ selected: ["Resumo"] }] });
    expect(answered.rows[0]).toMatchObject({ kind: "question", outcome: "answered", answers: [{ selected: ["Resumo"] }] });

    const gaveUp = applySdkEvent(pending, { type: "question_result", id: "q_1", timedOut: true });
    expect(gaveUp.rows[0]).toMatchObject({ kind: "question", outcome: "unanswered" });
  });

  it("the first settlement wins — a late echo cannot flip the card", () => {
    const pending = feed([
      { type: "ready" },
      { type: "user_question", id: "q_1", questions: QUESTIONS },
    ]);
    const clicked = answerQuestion(pending, "q_1", [{ selected: ["Resumo"] }]);
    expect(clicked.rows[0]).toMatchObject({ outcome: "answered" });
    const echoed = applySdkEvent(clicked, { type: "question_result", id: "q_1", answers: [{ selected: ["Detalhado"] }] });
    expect(echoed.rows[0]).toMatchObject({ outcome: "answered", answers: [{ selected: ["Resumo"] }] });
  });

  it("REPLAY: a user_question with no question_result re-renders PENDING (clickable after F5)", () => {
    // History replays before `ready` — exactly what a reconnect looks like.
    const state = feed([
      { type: "user", text: "planeja a tela" },
      { type: "user_question", id: "q_9", questions: QUESTIONS },
      { type: "ready", turnActive: true },
    ]);
    expect(state.rows[1]).toMatchObject({ kind: "question", id: "q_9", outcome: "pending" });
    // …and a replayed PAIR comes back settled.
    const settled = feed([
      { type: "user_question", id: "q_9", questions: QUESTIONS },
      { type: "question_result", id: "q_9", answers: [{ selected: ["Detalhado"] }] },
      { type: "ready" },
    ]);
    expect(settled.rows[0]).toMatchObject({ kind: "question", outcome: "answered" });
  });

  it("answerQuestion on an unknown id changes nothing", () => {
    const state = feed([{ type: "ready" }]);
    expect(answerQuestion(state, "ghost", [{ selected: ["A"] }])).toBe(state);
  });
});

describe("mensagem editada (supersede)", () => {
  it("markUserEdited dims the LAST user row with those words, once", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "sobe pra prod");
    state = appendUserRow(state, "outra coisa");
    state = markUserEdited(state, "sobe pra prod");
    expect(state.rows[0]).toMatchObject({ kind: "user", text: "sobe pra prod", edited: true });
    expect((state.rows[1] as { edited?: boolean }).edited).toBeUndefined();
  });

  it("matches whitespace-insensitively and skips rows already edited", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "roda  os testes");
    state = appendUserRow(state, "roda os testes");
    state = markUserEdited(state, "roda os testes"); // marks the LAST match
    state = markUserEdited(state, "roda os testes"); // then the remaining one
    expect(state.rows.every((r) => (r as { edited?: boolean }).edited === true)).toBe(true);
  });

  it("no match / blank target: the state comes back untouched (same object)", () => {
    const state = appendUserRow(INITIAL_SDK_STATE, "oi");
    expect(markUserEdited(state, "tchau")).toBe(state);
    expect(markUserEdited(state, "   ")).toBe(state);
  });

  it("a replayed message_edited event settles the original and the new version stands", () => {
    const state = feed([
      { type: "user", text: "sobe pra prod" },
      { type: "message_edited", originalText: "sobe pra prod" },
      { type: "user", text: "sobe pra dev" },
    ]);
    expect(state.rows[0]).toMatchObject({ kind: "user", text: "sobe pra prod", edited: true });
    expect(state.rows[1]).toMatchObject({ kind: "user", text: "sobe pra dev" });
    expect((state.rows[1] as { edited?: boolean }).edited).toBeUndefined();
  });

  it("message_edited without originalText changes nothing", () => {
    const state = appendUserRow(INITIAL_SDK_STATE, "oi");
    expect(applySdkEvent(state, { type: "message_edited" })).toBe(state);
  });
});

describe("mensagem no meio do turno (turn_absorbed — streaming input)", () => {
  it("marks the LAST user row as absorbed — bookkeeping, no label on screen", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "faz a tarefa");
    state = feed([{ type: "ready" }], state);
    state = appendUserRow(state, "aproveita e ajusta o título", undefined, { awaiting: true });
    state = feed([{ type: "turn_absorbed" }], state);
    const users = state.rows.filter((r) => r.kind === "user");
    expect(users[0]).toMatchObject({ text: "faz a tarefa" });
    expect((users[0] as { absorbed?: boolean }).absorbed).toBeUndefined();
    expect(users[1]).toMatchObject({ text: "aproveita e ajusta o título", absorbed: true });
    // The driver reacted AND the turn keeps running: the ladder settles into plain "Trabalhando…".
    expect(state.awaiting).toBe(false);
    expect(state.turnActive).toBe(true);
  });

  it("two absorbed sends each get their own mark (newest first, never re-marking)", () => {
    let state = feed([{ type: "ready" }], appendUserRow(INITIAL_SDK_STATE, "um"));
    state = appendUserRow(state, "dois");
    state = feed([{ type: "turn_absorbed" }], state);
    state = appendUserRow(state, "três");
    state = feed([{ type: "turn_absorbed" }], state);
    const users = state.rows.filter((r) => r.kind === "user") as Array<{ text: string; absorbed?: boolean }>;
    expect(users.map((u) => !!u.absorbed)).toEqual([false, true, true]);
  });

  it("a duplicated turn_absorbed with nothing newer to label changes nothing", () => {
    let state = feed([{ type: "ready" }], appendUserRow(INITIAL_SDK_STATE, "um"));
    state = appendUserRow(state, "dois");
    state = feed([{ type: "turn_absorbed" }], state);
    const again = feed([{ type: "turn_absorbed" }], state);
    expect(again.rows).toEqual(state.rows);
  });

  it("with no user row at all it is a no-op", () => {
    const state = feed([{ type: "ready" }, { type: "turn_absorbed" }]);
    expect(state.rows).toEqual([]);
  });
});

describe("escada de estados — awaiting (Preparando/Pensando antes do primeiro token)", () => {
  it("one's own live send lights `awaiting`; a replayed user event never does", () => {
    const live = appendUserRow(INITIAL_SDK_STATE, "oi", undefined, { awaiting: true });
    expect(live.awaiting).toBe(true);
    const replayed = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "oi" });
    expect(replayed.awaiting).toBe(false);
  });

  it("mensagem do painel ou de outra pessoa ao vivo abre o turno na tela, antes da primeira palavra do modelo", () => {
    const injected = feed([{ type: "ready" }, { type: "user", text: "corrija os achados", from: { kind: "agent", name: "vibehub" } }]);
    expect(injected.awaiting).toBe(true);
    expect(turnHasRoomForMore(injected)).toBe(false);
    expect(feed([{ type: "turn_absorbed" }], injected)).toMatchObject({ awaiting: false, turnActive: true });
  });

  it("comando guardado não vira abertura do turno que o guardou quando esse turno acaba", () => {
    const afterTurnEnd = feed([
      { type: "catalog", commands: [{ name: "compact", source: "command" }] },
      { type: "ready" },
      { type: "user", text: "revisa" },
      { type: "user", text: "/compact" },
      { type: "turn_absorbed", heldCommand: true },
      { type: "result", isError: false },
    ]);
    expect(afterTurnEnd.rows.filter(opensTurn).map((row) => (row.kind === "user" ? row.text : row.kind))).toEqual(["revisa"]);
  });

  it("mensagem espelhada da aba Terminal não abre turno no chat", () => {
    expect(feed([{ type: "ready" }, { type: "user", text: "oi", source: "terminal" }]).awaiting).toBe(false);
  });

  it("`ready` does NOT clear it (that is the Preparando→Pensando transition)", () => {
    const state = feed([{ type: "ready" }], appendUserRow(INITIAL_SDK_STATE, "oi", undefined, { awaiting: true }));
    expect(state.awaiting).toBe(true);
    expect(state.ready).toBe(true);
  });

  it("the first delta clears it and the plain turn spinner takes over", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "oi", undefined, { awaiting: true });
    state = feed([{ type: "ready" }, { type: "assistant_delta", text: "olá" }], state);
    expect(state.awaiting).toBe(false);
    expect(state.turnActive).toBe(true);
  });

  it("a tool call, a result and an error all clear it", () => {
    const base = appendUserRow(INITIAL_SDK_STATE, "oi", undefined, { awaiting: true });
    expect(feed([{ type: "tool_use", id: "t1", name: "Bash" }], base).awaiting).toBe(false);
    expect(feed([{ type: "result", isError: false }], base).awaiting).toBe(false);
    expect(feed([{ type: "error", message: "boom" }], base).awaiting).toBe(false);
  });
});

/**
 * THE REASONING ON SCREEN (César's request, 2026-09-17): "só fica um loading escrito 'Trabalhando…' e
 * eu não sei o que está acontecendo. Se ela estiver pensando, mostra o pensamento ali."
 *
 * The thought is the only thing the model produces BEFORE the answer, so it is what turns the
 * wait into following along. Core rule: thought and answer are TWO streams — one never
 * writes into the other's row.
 */
describe("raciocínio ao vivo (o que a espera mostra)", () => {
  it("deltas de raciocínio se acumulam numa linha própria, marcada como em curso", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "Vou ler o " },
      { type: "thinking_delta", text: "arquivo primeiro" },
    ]);
    expect(state.rows).toEqual([
      { kind: "thinking", id: "t:1", text: "Vou ler o arquivo primeiro", streaming: true },
    ]);
    expect(state.turnActive).toBe(true);
  });

  it("o bloco consolidado FECHA a linha e substitui os deltas (mesmas palavras, sem duplicar)", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "Vou ler o " },
      { type: "thinking", text: "Vou ler o arquivo primeiro." },
    ]);
    expect(state.rows).toEqual([
      { kind: "thinking", id: "t:1", text: "Vou ler o arquivo primeiro.", streaming: false },
    ]);
  });

  it("a RESPOSTA não é escrita na linha do raciocínio (as duas correntes não se misturam)", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "preciso checar o teste" },
      { type: "assistant_delta", text: "Claro! " },
      { type: "assistant_delta", text: "Já vou." },
    ]);
    expect(state.rows).toEqual([
      { kind: "thinking", id: "t:1", text: "preciso checar o teste", streaming: false },
      { kind: "assistant", id: "a:2", text: "Claro! Já vou.", streaming: true },
    ]);
  });

  it("voltar a pensar depois de responder abre OUTRA linha, e fecha o parágrafo anterior", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "Vou verificar." },
      { type: "thinking_delta", text: "o teste falhou, então…" },
    ]);
    expect(state.rows.map((r) => [r.kind, "streaming" in r ? r.streaming : null])).toEqual([
      ["assistant", false],
      ["thinking", true],
    ]);
  });

  it("raciocínio vazio não vira linha nenhuma (bloco redigido/omitido não polui a conversa)", () => {
    const state = feed([{ type: "ready" }, { type: "thinking", text: "" }, { type: "thinking_delta", text: "" }]);
    expect(state.rows).toEqual([]);
  });

  it("pensar é sinal de trabalho: a escada de status sai de 'Pensando…' para o pensamento real", () => {
    const after = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "hmm" },
    ], { ...INITIAL_SDK_STATE, awaiting: true });
    expect(after.awaiting).toBe(false); // the text on screen replaces the spinner's promise
    expect(after.turnActive).toBe(true);
  });

  it("o fim do turno fecha um raciocínio que ficou aberto (nada fica 'pensando' para sempre)", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "pensando alto" },
      { type: "result", isError: false },
    ]);
    expect(state.turnActive).toBe(false);
    expect(state.rows.every((r) => !("streaming" in r) || r.streaming === false)).toBe(true);
  });
});

/**
 * "MANDEI A MENSAGEM E NADA ACONTECE, FICA PRESO NESSA TELA" (production, 2026-09-17): with a plan of
 * options on screen, whoever did not like the plan wrote in the chat to change course — and the turn
 * stayed stopped, waiting for a click that would never come, until the 30-minute timeout.
 *
 * The rule now: speaking IS answering. The card resolves as SUPERSEDED — which is not the same as
 * "no answer": the person answered, just not through the card, and the screen cannot say otherwise.
 */
describe("a mensagem substitui o cartão de pergunta", () => {
  const question: SdkEvent = {
    type: "user_question",
    id: "q1",
    questions: [{ question: "Abro PR ou commito direto?", options: [{ label: "PR" }, { label: "direto" }] }],
  };

  it("question_result com superseded resolve o cartão como substituído", () => {
    const state = feed([{ type: "ready" }, question, { type: "question_result", id: "q1", superseded: true }]);
    const card = state.rows.find((r) => r.kind === "question");
    expect(card).toMatchObject({ kind: "question", outcome: "superseded" });
  });

  it("substituído NÃO é 'sem resposta' (o timeout continua dizendo o que é)", () => {
    const superseded = feed([{ type: "ready" }, question, { type: "question_result", id: "q1", superseded: true }]);
    const gaveUp = feed([{ type: "ready" }, question, { type: "question_result", id: "q1" }]);
    expect((superseded.rows.find((r) => r.kind === "question") as { outcome: string }).outcome).toBe("superseded");
    expect((gaveUp.rows.find((r) => r.kind === "question") as { outcome: string }).outcome).toBe("unanswered");
  });

  it("o cartão sai da bandeja de decisões pendentes — nada mais fica cobrando um clique", () => {
    const before = feed([{ type: "ready" }, question]);
    expect(pendingDecisions(before.rows)).toHaveLength(1);
    const after = applySdkEvent(before, { type: "question_result", id: "q1", superseded: true });
    expect(pendingDecisions(after.rows)).toHaveLength(0);
  });

  it("um clique que chegou primeiro ganha: a resposta real não é rebaixada a 'substituída'", () => {
    const answered = feed([
      { type: "ready" },
      question,
      { type: "question_result", id: "q1", answers: [{ selected: ["PR"] }] },
      { type: "question_result", id: "q1", superseded: true },
    ]);
    expect((answered.rows.find((r) => r.kind === "question") as { outcome: string }).outcome).toBe("answered");
  });
});

describe("the session's command catalogue", () => {
  const commands = [
    { name: "code-review", description: "Review the diff", source: "skill" as const },
    { name: "compact", source: "command" as const },
  ];

  it("keeps the catalogue as state, out of the conversation", () => {
    const state = feed([{ type: "catalog", commands }]);
    expect(state.commands).toEqual(commands);
    expect(state.rows).toEqual([]);
  });

  it("REPLACES it when it changes — a refreshed catalogue is the whole truth", () => {
    const state = feed([
      { type: "catalog", commands },
      { type: "catalog", commands: [{ name: "simplify", source: "skill" as const }] },
    ]);
    expect(state.commands.map((c) => c.name)).toEqual(["simplify"]);
  });

  it("ignores a frame with no list rather than emptying the menu", () => {
    const state = feed([{ type: "catalog", commands }, { type: "catalog" }]);
    expect(state.commands).toEqual(commands);
  });

  it("draws a local command's answer as its own row, not as something Claude said", () => {
    const state = feed([{ type: "local_output", text: "Session cost: $0.42" }]);
    expect(state.rows).toEqual([{ kind: "command_output", id: expect.any(String), text: "Session cost: $0.42" }]);
    // It also ends the waiting ladder: the command WAS answered, there is nothing to wait for.
    expect(state.awaiting).toBe(false);
  });
});


/**
 * REWINDING ON SCREEN. When the edit rewinds the session, the model loses the original, the half
 * answer and the tools in between — and the screen has to lose them too, or it keeps showing a
 * conversation the model does not have.
 *
 * The two errors here have VERY different costs: erasing too little leaves a stale row on screen
 * (ugly); erasing too much makes the message the person just wrote disappear (loss). That is why
 * most of what is below tries to make the function erase too much.
 */
describe("dropRewoundRows — apagar de menos é feio, apagar de mais é perda", () => {
  const edited = (text: string) => markUserEdited(appendUserRow(INITIAL_SDK_STATE, text), text);

  it("tira o original, a meia resposta e a nota, e mantém a mensagem nova", () => {
    let state = edited("errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia resposta" });
    state = applySdkEvent(state, { type: "system_note", text: "turn-interrupted-edit" });
    state = appendUserRow(state, "certa");

    const after = dropRewoundRows(state);
    expect(after.rows.map((r) => r.kind)).toEqual(["user"]);
    expect(after.rows[0]).toMatchObject({ kind: "user", text: "certa" });
  });

  it("com o texto do original, corta da mensagem DESTA edição — não de uma editada (supersede) mais abaixo", () => {
    // A, B, C; C was edited by supersede (stays on screen, "editada") and became C'. Now B is edited and
    // the driver rewinds to before B: B, the answer, C, C' — all gone; A and the new B remain.
    let state = appendUserRow(INITIAL_SDK_STATE, "A");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta A" });
    state = appendUserRow(state, "B");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta B" });
    state = markUserEdited(appendUserRow(state, "C"), "C");
    state = appendUserRow(state, "C'");
    state = markUserEdited(state, "B");
    state = appendUserRow(state, "B nova");

    const after = applySdkEvent(state, { type: "rewound", ok: true, originalText: "B" });
    expect(after.rows.map((r) => (r.kind === "user" || r.kind === "assistant" ? r.text : r.kind)))
      .toEqual(["A", "resposta A", "B nova"]);
  });

  it("o que veio DEPOIS da mensagem nova sobrevive — é mais novo que o rebobinar", () => {
    let state = edited("errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    state = appendUserRow(state, "certa");
    state = applySdkEvent(state, { type: "assistant_text", text: "já respondendo a nova" });

    const after = dropRewoundRows(state);
    expect(after.rows.map((r) => (r.kind === "user" ? r.text : r.kind === "assistant" ? r.text : r.kind)))
      .toEqual(["certa", "já respondendo a nova"]);
  });

  it("sem linha marcada como editada, devolve o MESMO objeto — nada é tocado por engano", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "só uma mensagem");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta" });
    expect(dropRewoundRows(state)).toBe(state);
  });

  it("a conversa ANTES da mensagem editada fica intacta", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "primeira");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta da primeira" });
    state = markUserEdited(appendUserRow(state, "errada"), "errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    state = appendUserRow(state, "certa");

    const after = dropRewoundRows(state);
    expect(after.rows.map((r) => (r.kind === "user" ? `u:${r.text}` : r.kind === "assistant" ? `a:${r.text}` : r.kind)))
      .toEqual(["u:primeira", "a:resposta da primeira", "u:certa"]);
  });

  it("com DUAS edições no histórico, corta só a mais recente", () => {
    let state = markUserEdited(appendUserRow(INITIAL_SDK_STATE, "errada 1"), "errada 1");
    state = appendUserRow(state, "certa 1");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta da certa 1" });
    state = markUserEdited(appendUserRow(state, "errada 2"), "errada 2");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia 2" });
    state = appendUserRow(state, "certa 2");

    const after = dropRewoundRows(state);
    const texts = after.rows.map((r) => (r.kind === "user" ? `u:${r.text}` : r.kind === "assistant" ? `a:${r.text}` : r.kind));
    // the old edit and its answer are still there; only the middle of the second one goes
    expect(texts).toEqual(["u:errada 1", "u:certa 1", "a:resposta da certa 1", "u:certa 2"]);
  });

  it("a linha editada sendo a ÚLTIMA mensagem, nada é cortado — nunca some a mensagem de quem escreveu", () => {
    // An order the real flow does not produce (the new message is always appended afterwards). If it ever
    // does, the worst acceptable result is to cut NOTHING.
    let state = edited("errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    expect(dropRewoundRows(state)).toBe(state);
    expect(dropRewoundRows(state).rows.some((r) => r.kind === "user" && r.text === "errada")).toBe(true);
  });

  /**
   * THE ORPHAN NOTE. "Turno interrompido para você editar a mensagem — a resposta acima ficou pela
   * metade" arrives AFTER the new bubble: the bubble is drawn the instant Enter is pressed, while the
   * note still has to come back from the driver. The rewind erases the half answer it narrates — and
   * the note survived, hanging under the corrected message, pointing at a COMPLETE answer.
   * The back's log already cuts that note (it sits between the original and the marker), so keeping
   * it on screen also disagreed with what an F5 would show.
   */
  it("a nota que narrava o turno cortado sai junto, mesmo tendo chegado depois da bolha nova", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "primeira");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta da primeira" });
    state = markUserEdited(appendUserRow(state, "errada"), "errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia resposta" });
    state = appendUserRow(state, "certa");
    // REAL order: the back's note arrives after the corrected bubble is already on screen
    state = applySdkEvent(state, { type: "system_note", text: "turn-interrupted-edit" });

    const after = dropRewoundRows(state);
    expect(after.rows.map((r) => (r.kind === "user" ? `u:${r.text}` : r.kind === "assistant" ? `a:${r.text}` : r.kind)))
      .toEqual(["u:primeira", "a:resposta da primeira", "u:certa"]);
  });

  it("o mesmo vale pro `turn-interrupted` simples — é a mesma meia resposta que sumiu", () => {
    let state = markUserEdited(appendUserRow(INITIAL_SDK_STATE, "errada"), "errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    state = appendUserRow(state, "certa");
    state = applySdkEvent(state, { type: "system_note", text: "turn-interrupted" });

    expect(dropRewoundRows(state).rows.map((r) => r.kind)).toEqual(["user"]);
  });

  it("mas as OUTRAS notas ficam — só a que narrava o turno cortado é que mentiria", () => {
    let state = markUserEdited(appendUserRow(INITIAL_SDK_STATE, "errada"), "errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    state = appendUserRow(state, "certa");
    state = applySdkEvent(state, { type: "system_note", text: "terminal-activity" });
    state = applySdkEvent(state, { type: "system_note", text: "O painel foi atualizado." });

    const after = dropRewoundRows(state);
    expect(after.rows.map((r) => (r.kind === "note" ? `n:${r.text}` : r.kind))).toEqual([
      "user", "n:terminal-activity", "n:O painel foi atualizado.",
    ]);
  });

  it("uma tela vazia não vira erro", () => {
    expect(dropRewoundRows(INITIAL_SDK_STATE)).toBe(INITIAL_SDK_STATE);
  });

  /**
   * The order lock (`editedAt >= lastUserAt`) is defended TWICE in the code — by the check itself
   * and by the "nothing was cut" one —, so no single case can prove it exists. Instead of
   * pretending to prove it, this test attacks the CLASS of the error: it builds hundreds of
   * different (deterministic) conversations and enforces the two invariants that, if they break,
   * cost a person's message.
   */
  it("invariante, em centenas de conversas: a última mensagem do usuário e tudo antes da editada sobrevivem", () => {
    let seed = 20260926;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const KINDS = ["user", "assistant", "note", "tool"] as const;

    for (let round = 0; round < 400; round += 1) {
      let state = INITIAL_SDK_STATE;
      const length = 1 + rnd(9);
      for (let i = 0; i < length; i += 1) {
        const kind = KINDS[rnd(KINDS.length)] as (typeof KINDS)[number];
        if (kind === "user") {
          state = appendUserRow(state, `u${round}-${i}`);
          if (rnd(3) === 0) state = markUserEdited(state, `u${round}-${i}`);
        } else if (kind === "assistant") {
          state = applySdkEvent(state, { type: "assistant_text", text: `a${round}-${i}` });
        } else if (kind === "note") {
          state = applySdkEvent(state, { type: "system_note", text: "turn-interrupted-edit" });
        } else {
          state = applySdkEvent(state, { type: "tool_use", id: `t${i}`, name: "Bash", input: {} });
        }
      }
      const before = state.rows;
      const lastUser = [...before].reverse().find((r) => r.kind === "user");
      const editedAt = before.map((r) => r.kind === "user" && r.edited === true).lastIndexOf(true);
      const after = dropRewoundRows(state).rows;

      // 1. the message the person just wrote NEVER disappears
      if (lastUser) expect(after).toContain(lastUser);
      // 2. everything before the edited row is conversation the model still has — it stays the same
      if (editedAt > 0) expect(after.slice(0, editedAt)).toEqual(before.slice(0, editedAt));
      // 3. nothing is invented or duplicated
      expect(after.length).toBeLessThanOrEqual(before.length);
      expect(new Set(after).size).toBe(after.length);
      for (const row of after) expect(before).toContain(row);
    }
  });
});

describe("evento `rewound` — a tela só esquece quando o modelo esqueceu", () => {
  function conversaEditada(): SdkChatState {
    let state = appendUserRow(INITIAL_SDK_STATE, "primeira");
    state = applySdkEvent(state, { type: "assistant_text", text: "resposta" });
    state = markUserEdited(appendUserRow(state, "errada"), "errada");
    state = applySdkEvent(state, { type: "assistant_text", text: "meia" });
    return appendUserRow(state, "certa");
  }

  it("ok: true corta as linhas que o modelo perdeu", () => {
    const after = applySdkEvent(conversaEditada(), { type: "rewound", ok: true, uuid: "u1" } as SdkEvent);
    expect(after.rows.some((r) => r.kind === "user" && r.text === "errada")).toBe(false);
    expect(after.rows.some((r) => r.kind === "assistant" && r.text === "meia")).toBe(false);
    expect(after.rows.some((r) => r.kind === "user" && r.text === "certa")).toBe(true);
  });

  it("ok: false NÃO corta nada — o driver mandou um supersede, tudo na tela ainda vale", () => {
    const state = conversaEditada();
    for (const reason of ["absorbed", "no-fork-point"] as const) {
      const after = applySdkEvent(state, { type: "rewound", ok: false, reason } as SdkEvent);
      expect(after).toBe(state);
    }
  });

  it("um `rewound` sem `ok` (versão antiga, frame truncado) não corta nada", () => {
    const state = conversaEditada();
    expect(applySdkEvent(state, { type: "rewound" } as SdkEvent)).toBe(state);
    expect(applySdkEvent(state, { type: "rewound", ok: "sim" } as unknown as SdkEvent)).toBe(state);
  });

  it("`rewound` é aceito pelo parser de frames — o back emite, a tela não pode chamar de lixo", () => {
    expect(parseSdkFrame(`{"type":"rewound","ok":true,"uuid":"abc"}`)).toEqual({ type: "rewound", ok: true, uuid: "abc" });
  });
});

/**
 * THE FLOW OF THE AGENT, as the terminal shows it. A tool call used to read `Bash` plus a
 * truncated blob of its input: the agent's own headline for what it was doing was IN that input
 * and never reached the screen, and a skill that goes off to run in the background looked exactly
 * like a file being read.
 */
describe("toolHeadline", () => {
  it("Bash: the agent's description is the headline, the command is the detail", () => {
    expect(toolHeadline("Bash", { description: "Measuring PDV module size", command: "ls && find src" })).toEqual({
      title: "Measuring PDV module size",
      detail: "$ ls && find src",
    });
    // No description: the tool's name is the headline, never an empty line.
    expect(toolHeadline("Bash", { command: "npm test" })).toEqual({ title: "Bash", detail: "$ npm test" });
    expect(toolHeadline("Bash", {})).toEqual({ title: "Bash" });
  });

  it("files: the basename in the headline, the full path underneath", () => {
    expect(toolHeadline("Read", { file_path: "/work/repo/src/registry.ts" })).toEqual({
      title: "Read(registry.ts)",
      detail: "/work/repo/src/registry.ts",
    });
    // A bare name has nothing to add on the second line.
    expect(toolHeadline("Write", { file_path: "notes.md" })).toEqual({ title: "Write(notes.md)" });
  });

  it("search and fetch name what they are looking for", () => {
    expect(toolHeadline("Grep", { pattern: "purgeCard", path: "back/src" })).toEqual({
      title: "Grep(purgeCard)",
      detail: "back/src",
    });
    expect(toolHeadline("WebFetch", { url: "https://docs.anthropic.com/x" })).toEqual({
      title: "Fetch(docs.anthropic.com)",
      detail: "https://docs.anthropic.com/x",
    });
    expect(toolHeadline("WebSearch", { query: "vibehub" })).toEqual({ title: "Search(vibehub)" });
  });

  it("a SKILL and a TASK say they are running in the background — that is the point of the line", () => {
    expect(toolHeadline("Skill", { skill: "code-review", args: "high backend/src" })).toEqual({
      title: "Skill(code-review)",
      detail: "high backend/src",
      background: true,
    });
    expect(toolHeadline("Task", { description: "audita o pdv", subagent_type: "Explore" })).toEqual({
      title: "Task(audita o pdv)",
      detail: "Explore",
      background: true,
    });
    expect(toolHeadline("Workflow", { name: "review-changes" }).background).toBe(true);
  });

  it("AGENT (o nome atual da tool de subagente) tem o mesmo tratamento do Task", () => {
    expect(toolHeadline("Agent", { description: "audita o pdv", subagent_type: "Explore", prompt: "..." })).toEqual({
      title: "Agent(audita o pdv)",
      detail: "Explore",
      background: true,
    });
    expect(toolHeadline("Agent", { subagent_type: "Explore" })).toEqual({ title: "Agent(Explore)", background: true });
  });

  it("MultiEdit é edição de arquivo: o nome do arquivo na manchete", () => {
    expect(toolHeadline("MultiEdit", { file_path: "/w/src/sdkChat.ts", edits: [] })).toEqual({
      title: "MultiEdit(sdkChat.ts)",
      detail: "/w/src/sdkChat.ts",
    });
  });

  it("Workflow: o input real é {script} — o nome e a descrição saem do `meta` do script", () => {
    const script = [
      "export const meta = {",
      "  name: 'review-changes',",
      "  description: 'Revisa o diff em paralelo',",
      "  phases: [{ title: 'Ler' }, { title: 'Revisar' }],",
      "};",
    ].join("\n");
    expect(toolHeadline("Workflow", { script })).toEqual({
      title: "Workflow(review-changes)",
      detail: "Revisa o diff em paralelo",
      background: true,
    });
    const noDescription = "export const meta = { name: 'x', phases: [{ title: 'A' }, { title: 'B' }] };";
    expect(toolHeadline("Workflow", { script: noDescription })).toEqual({
      title: "Workflow(x)",
      detail: "2 phases",
      background: true,
    });
  });

  it("TodoWrite: quantas tarefas já foram feitas, e a que está em andamento", () => {
    const todos = [
      { content: "Ler o código", activeForm: "Lendo o código", status: "completed" },
      { content: "Escrever o teste", activeForm: "Escrevendo o teste", status: "in_progress" },
      { content: "Implementar", activeForm: "Implementando", status: "pending" },
    ];
    expect(toolHeadline("TodoWrite", { todos })).toEqual({ title: "Tasks 1/3", detail: "Escrevendo o teste" });
    // Nothing in progress: only the count.
    expect(toolHeadline("TodoWrite", { todos: [{ content: "a", activeForm: "A", status: "pending" }] })).toEqual({
      title: "Tasks 0/1",
    });
    // Malformed input does not bring the headline down.
    expect(toolHeadline("TodoWrite", { todos: "x" })).toEqual({ title: "TodoWrite" });
  });

  it("an unknown tool keeps the old behaviour: its name and the one-line summary", () => {
    expect(toolHeadline("SomeNewTool", { prompt: "faz  isso\naqui" })).toEqual({
      title: "SomeNewTool",
      detail: "faz isso aqui",
    });
    expect(toolHeadline("", null)).toEqual({ title: "?" });
  });

  it("caps a long line instead of letting it push the layout", () => {
    const headline = toolHeadline("Bash", { command: "x".repeat(400) });
    expect((headline.detail ?? "").length).toBeLessThanOrEqual(120);
    expect(headline.detail?.endsWith("…")).toBe(true);
  });
});

describe("currentActivity (what the sticky bar reports)", () => {
  const ready = (): SdkChatState => applySdkEvent(INITIAL_SDK_STATE, { type: "ready" });

  it("names the newest tool call of the turn", () => {
    let state = ready();
    state = appendUserRow(state, "faz a coisa", undefined, { awaiting: true });
    state = applySdkEvent(state, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a/b.ts" } });
    state = applySdkEvent(state, {
      type: "tool_use", id: "t2", name: "Skill", input: { skill: "code-review" },
    });
    expect(currentActivity(state)).toEqual({
      kind: "tool", label: "Skill(code-review)", rowId: "t2", background: true,
    });
  });

  it("reports the reasoning while it streams and the answer while it is being written", () => {
    let state = ready();
    state = appendUserRow(state, "pensa", undefined, { awaiting: true });
    state = applySdkEvent(state, { type: "thinking_delta", text: "hmm" });
    expect(currentActivity(state)?.kind).toBe("thinking");
    state = applySdkEvent(state, { type: "assistant_delta", text: "então" });
    expect(currentActivity(state)?.kind).toBe("answering");
    // A settled answer is not activity any more — the turn produced it.
    state = applySdkEvent(state, { type: "assistant_text", text: "então: isso." });
    expect(currentActivity(state)).toBeNull();
  });

  it("never reports work from a turn that is over (it stops at the last message)", () => {
    let state = ready();
    state = applySdkEvent(state, { type: "tool_use", id: "t1", name: "Bash", input: { command: "old" } });
    state = appendUserRow(state, "outra pergunta", undefined, { awaiting: true });
    expect(currentActivity(state)).toBeNull();
  });

  /* Production, 19/10/2026: the model had been running the test suite for 9 minutes and the screen said
     "Executando… 27m · turno longo, ainda trabalhando" — because the person sent messages in the middle
     of the turn, and the bar stopped at their bubble as if it were the one that OPENED the turn. */
  it("a mensagem ABSORVIDA no turno em curso não esconde a ferramenta que segue rodando", () => {
    let state = ready();
    state = appendUserRow(state, "roda os testes", undefined, { awaiting: true });
    state = applySdkEvent(state, {
      type: "tool_use", id: "t1", name: "Bash", input: { description: "Rodando a suíte do back", command: "npx vitest run" },
    });
    state = appendUserRow(state, "conforme for terminando, vai commitando");
    state = applySdkEvent(state, { type: "turn_absorbed" });
    state = appendUserRow(state, "um commit por trabalho");
    state = applySdkEvent(state, { type: "turn_absorbed" });
    expect(currentActivity(state)).toEqual({ kind: "tool", label: "Rodando a suíte do back", rowId: "t1" });
    expect(liveActivityDetail(state)).toBe("Rodando a suíte do back");
  });

  it("a mensagem que ABRE um turno novo segue sendo o limite (não herda a ferramenta do anterior)", () => {
    let state = ready();
    state = applySdkEvent(state, { type: "tool_use", id: "t1", name: "Bash", input: { command: "old" } });
    state = applySdkEvent(state, { type: "result", subtype: "success", isError: false });
    state = appendUserRow(state, "nova", undefined, { awaiting: true });
    expect(currentActivity(state)).toBeNull();
    expect(liveActivityDetail(state)).toBeNull();
  });
});

/**
 * The RECONCILIATION is about what was left over from BEFORE: the messages a previous browser (or a
 * previous connection) sent and whose fate this screen does not know. A send that THIS connection is
 * still waiting on is none of its business — it has a bubble on screen and its own clock in the watchdog.
 *
 * Without this boundary the reconciliation condemned exactly the in-flight sends: the `ready` arrives
 * BEFORE the server answers the frames that were buffered during setup (back/routes/cardSdk.ts
 * sends `ready` on attach and only afterwards processes the buffer), so the replay could not contain the
 * message — and it became a SECOND bubble, marked "não entregue" (production, 2026-09-28).
 */
describe("liveUserCids — o que esta conexão ainda está esperando", () => {
  it("lista os cids que já têm bolha na tela, entregues ou não", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "em voo", undefined, { cid: "c1", state: "sending" });
    state = appendUserRow(state, "marcada", undefined, { cid: "c2", state: "undelivered" });
    expect(liveUserCids(state.rows)).toEqual(new Set(["c1", "c2"]));
  });

  it("uma linha do replay não tem cid — é justamente ela que a reconciliação compara por texto", () => {
    const state = appendUserRow(INITIAL_SDK_STATE, "veio do histórico");
    expect(liveUserCids(state.rows)).toEqual(new Set());
  });
});

/**
 * THE TURN'S BREATHER (César's request, 2026-09-28): "no Cursor e no Claude Code as mensagens ficam
 * lá enquanto ele tá trabalhando, mas quando ele tiver tranquilo ele puxa as mensagens da fila".
 *
 * The queue used to wait for the turn to CLOSE — and a fifteen-minute turn held a "para, tá errado"
 * for fifteen minutes. But a turn is not a solid block: between one tool and the next the model
 * CLOSES an answer block, and that instant is the right place to deliver. A message delivered there
 * enters the running turn through streaming input, exactly as in Claude Code.
 *
 * What counts as a breather: nothing in progress. Tool running, no; text or reasoning still
 * streaming, no; "Preparando…" (the turn has not even started), no. Closed block, yes.
 */
describe("turnHasRoomForMore — o respiro em que a fila anda", () => {
  const ready = (): SdkChatState => applySdkEvent(INITIAL_SDK_STATE, { type: "ready" });

  it("conversa parada, sem turno: a fila anda como sempre andou", () => {
    expect(turnHasRoomForMore(ready())).toBe(true);
  });

  it("'Preparando…' (a mensagem saiu, o modelo não reagiu): ninguém respira ainda", () => {
    const state = appendUserRow(ready(), "primeira", undefined, { awaiting: true });
    expect(turnHasRoomForMore(state)).toBe(false);
  });

  /**
   * A RUNNING TOOL IS THE MOST COMMON BREATHER THERE IS (production, 13/10/2026: "passo uma tarefa e
   * vejo que ela demora um pouco").
   *
   * The old rule read "tool in progress" as "not settled" and held the message — but that is
   * precisely where the turn SPENDS its time, and the newest row of a working turn is almost always
   * a tool. Measured on the transcript of a real session of this panel: from a tool call to the next
   * closed block is 11s at the median, 31s at p90 and 71s at worst — the time the message sat
   * stopped on screen with the wire up and the CLI ready to receive it. And a tool is not a
   * half-finished sentence: the message delivered here enters through streaming input and the CLI
   * folds it into the model's next step (the `turn_absorbed`), which is exactly what would happen at
   * a "closed block". The one-at-a-time rhythm does not come from here — it comes from the
   * `user` row rule right below.
   */
  it("ferramenta rodando: a fila ANDA — a mensagem é dobrada no próximo passo do modelo", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "vou olhar" },
      { type: "assistant_text", text: "vou olhar" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
    ]);
    expect(state.turnActive).toBe(true);
    expect(turnHasRoomForMore(state)).toBe(true);
  });

  /**
   * And the case where the wait had no end: the turn ENDED with a tool as its last row (a turn
   * interrupted in the middle of one, a `result` that arrives with no final text). Nothing was running,
   * nobody was going to draw another row, and the queued message sat there until the person sent
   * something again — the queue stuck with the agent idle.
   */
  it("turno fechado com uma ferramenta como última linha: a fila NÃO fica travada", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking", text: "vou olhar" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
      { type: "result", isError: false },
    ]);
    expect(state.turnActive).toBe(false);
    expect(turnHasRoomForMore(state)).toBe(true);
  });

  it("texto ainda escorrendo: espera — ele está no meio de uma frase", () => {
    const state = feed([{ type: "ready" }, { type: "assistant_delta", text: "estou vendo" }]);
    expect(turnHasRoomForMore(state)).toBe(false);
  });

  it("raciocínio ainda aberto: espera", () => {
    const state = feed([{ type: "ready" }, { type: "thinking_delta", text: "hmm" }]);
    expect(turnHasRoomForMore(state)).toBe(false);
  });

  it("BLOCO FECHADO com o turno ainda rodando: é o respiro — a fila anda AQUI", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "vou olhar" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
      { type: "assistant_text", text: "os testes passaram" },
    ]);
    expect(state.turnActive).toBe(true); // the turn has NOT ended…
    expect(turnHasRoomForMore(state)).toBe(true); // …and still there is room
  });

  it("mensagem recém-entregue no meio do turno: o respiro foi dela, a próxima espera a próxima", () => {
    const base = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "vou olhar" },
      { type: "assistant_text", text: "os testes passaram" },
    ]);
    // we delivered one from the queue and the driver confirmed the fold (`awaiting` drops with turn_absorbed)
    const sent = applySdkEvent(appendUserRow(base, "o que você tá fazendo ?", undefined, { awaiting: true }), {
      type: "turn_absorbed",
    });
    expect(sent.turnActive).toBe(true);
    expect(sent.awaiting).toBe(false); // no longer "preparando"…
    expect(turnHasRoomForMore(sent)).toBe(false); // …but the model has not reacted to it yet

    // And this is the rhythm: ONE model step, ONE message. The tool it calls next is
    // the reaction to the one that just went up — and it opens the next one's breather.
    const reacted = applySdkEvent(sent, { type: "tool_use", id: "t9", name: "Read", input: { file_path: "a.ts" } });
    expect(turnHasRoomForMore(reacted)).toBe(true);
  });
});

/**
 * CÉSAR'S REQUEST (2026-09-28): "fica 'ferramenta demorada, ainda rodando' — parece mensagem
 * genérica. Eu consigo ver o raciocínio dela; poderia mostrar o que a IA tá dizendo mesmo ali.
 * Confere se não é pré-setada e sim dinâmica da IA."
 *
 * The indicator used to say only verb + clock + a canned tail, picked from a table based on the
 * elapsed time. And the real material was right there all along: the description the agent
 * ITSELF wrote for the command ("Measuring PDV module size", via `toolHeadline`) and the
 * reasoning it is writing now. None of it needs to be invented — it needs to be read.
 *
 * The rule: when there are words from the model, they are what shows up. The canned sentence becomes
 * what it always should have been — the fallback for when there is nothing to say.
 */
describe("liveActivityDetail — a palavra do modelo, não a frase pronta", () => {
  it("ferramenta rodando: aparece a descrição que o AGENTE escreveu para o comando", () => {
    const state = feed([
      { type: "ready" },
      {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { description: "Medindo o tamanho do módulo PDV", command: "du -sh src/pdv" },
      },
    ]);
    expect(liveActivityDetail(state)).toBe("Medindo o tamanho do módulo PDV");
  });

  it("raciocínio ao vivo: aparece a ÚLTIMA linha do que ele está pensando agora", () => {
    const state = feed([
      { type: "ready" },
      { type: "thinking_delta", text: "Primeiro vou ler o teste que falhou.\n" },
      { type: "thinking_delta", text: "Agora vou conferir se o índice existe" },
    ]);
    expect(liveActivityDetail(state)).toBe("Agora vou conferir se o índice existe");
  });

  it("resposta sendo escrita: aparece a última linha dela", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "Achei o problema.\nO $inc é incondicional" },
    ]);
    expect(liveActivityDetail(state)).toBe("O $inc é incondicional");
  });

  it("bloco FECHADO não é atividade: nada a dizer, e a frase enlatada volta a valer", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "Achei o problema." },
      { type: "assistant_text", text: "Achei o problema." },
    ]);
    expect(liveActivityDetail(state)).toBeNull();
  });

  it("ferramenta sem descrição do agente: o título dela serve, e nunca uma string vazia", () => {
    const state = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/app/src/estoque/service.js" } },
    ]);
    expect(liveActivityDetail(state)).toBe("Read(service.js)");
  });

  it("só espaços em branco no ar não viram detalhe — seria uma linha piscando vazia", () => {
    const state = feed([{ type: "ready" }, { type: "thinking_delta", text: "   \n  " }]);
    expect(liveActivityDetail(state)).toBeNull();
  });

  it("'Preparando…' (nada aconteceu ainda): não há palavra do modelo para mostrar", () => {
    const state = appendUserRow(applySdkEvent(INITIAL_SDK_STATE, { type: "ready" }), "sobe pra prod", undefined, {
      awaiting: true,
    });
    expect(liveActivityDetail(state)).toBeNull();
  });
});

describe("workflow — a frota visível no chat", () => {
  const SCRIPT = [
    "export const meta = {",
    "  name: 'golden-image-vm-local',",
    "  description: 'Como gerar a ISO e o que bloqueia o embarque',",
    "  phases: [",
    "    { title: 'Mapear', detail: 'leitores paralelos' },",
    "    { title: 'Verificar', detail: \"céticos tentando refutar\" },",
    "    { title: 'Montar' },",
    "  ],",
    "}",
    "phase('Mapear')",
  ].join("\n");

  const call = (script: string): SdkEvent => ({ type: "tool_use", id: "t1", name: "Workflow", input: { script } });
  const progress = (over: Partial<SdkEvent> = {}): SdkEvent => ({
    type: "workflow_progress",
    runId: "wf_abc",
    name: "golden-image-vm-local",
    at: 10,
    finished: false,
    agents: [{ id: "a1", label: "ler o build da ISO", status: "done", result: "está em devices.ts" }],
    ...over,
  });

  describe("parseWorkflowScriptMeta", () => {
    it("reads the plan the script declares — nome, descrição e fases", () => {
      expect(parseWorkflowScriptMeta(SCRIPT)).toEqual({
        name: "golden-image-vm-local",
        description: "Como gerar a ISO e o que bloqueia o embarque",
        phases: [
          { title: "Mapear", detail: "leitores paralelos" },
          { title: "Verificar", detail: "céticos tentando refutar" },
          { title: "Montar" },
        ],
      });
    });

    it("um script sem meta (ou sem nome) não vira plano nenhum — e nada explode", () => {
      expect(parseWorkflowScriptMeta("const x = 1")).toBeNull();
      expect(parseWorkflowScriptMeta("export const meta = { description: 'sem nome' }")).toBeNull();
      expect(parseWorkflowScriptMeta(undefined)).toBeNull();
      expect(parseWorkflowScriptMeta(42)).toBeNull();
    });

    it("aspas escapadas dentro do texto não cortam a leitura", () => {
      const meta = parseWorkflowScriptMeta("export const meta = { name: 'o\\'script', description: \"diz \\\"oi\\\"\" }");
      expect(meta).toEqual({ name: "o'script", description: 'diz "oi"' });
    });
  });

  it("o desfecho da rodada (killed/completed/failed) chega ao quadro; lixo some", () => {
    const killed = feed([call(SCRIPT), progress({ finished: true, outcome: "killed" })]).rows.find((r) => r.kind === "workflow");
    expect(killed).toMatchObject({ finished: true, outcome: "killed" });
    const junk = feed([call(SCRIPT), progress({ outcome: "<b>" as never })]).rows.find((r) => r.kind === "workflow");
    expect(junk).not.toHaveProperty("outcome");
  });

  it("o progresso vira UMA linha, com o plano da chamada da tool grudado nela", () => {
    const state = feed([call(SCRIPT), progress()]);
    const row = state.rows.find((r) => r.kind === "workflow");
    expect(row).toMatchObject({
      kind: "workflow",
      runId: "wf_abc",
      name: "golden-image-vm-local",
      description: "Como gerar a ISO e o que bloqueia o embarque",
      finished: false,
    });
    expect((row as { phases?: unknown[] }).phases).toHaveLength(3);
    expect((row as { agents: unknown[] }).agents).toHaveLength(1);
  });

  it("quadro novo da MESMA rodada substitui o anterior, no lugar dele — nunca empilha", () => {
    let state = feed([call(SCRIPT), progress()]);
    state = feed([{ type: "assistant_text", text: "sigo quando voltar" }], state);
    const before = state.rows.length;
    state = feed([progress({ at: 20, agents: [
      { id: "a1", label: "ler o build da ISO", status: "done", result: "está em devices.ts" },
      { id: "a2", label: "refutar a afirmação", status: "running" },
    ] })], state);
    expect(state.rows.length).toBe(before);
    expect(state.rows.filter((r) => r.kind === "workflow")).toHaveLength(1);
    // and it stays BEFORE the assistant's speech: the row stays where it was born, it does not jump to the end
    expect(state.rows.findIndex((r) => r.kind === "workflow")).toBeLessThan(
      state.rows.findIndex((r) => r.kind === "assistant"),
    );
    const row = state.rows.find((r) => r.kind === "workflow") as { agents: unknown[] };
    expect(row.agents).toHaveLength(2);
  });

  it("não acende o spinner do turno: o turno que disparou a frota JÁ acabou", () => {
    const state = feed([call(SCRIPT), { type: "result" }, progress()]);
    expect(state.turnActive).toBe(false);
    expect(state.awaiting).toBe(false);
  });

  it("sem o nome, mas com um único workflow nesta sessão, o plano ainda é encontrado", () => {
    const state = feed([call(SCRIPT), progress({ name: "" })]);
    expect(state.rows.find((r) => r.kind === "workflow")).toMatchObject({
      description: "Como gerar a ISO e o que bloqueia o embarque",
    });
  });

  it("as fases e o início da rodada vêm do quadro do back (o script lido no runner)", () => {
    // Without the tool call in this session (tab opened after the launch): only the back knows the plan.
    const state = feed([progress({ phases: ["Varredura", "Síntese"], startedAt: 1_000 })]);
    expect(state.rows.find((r) => r.kind === "workflow")).toMatchObject({
      phases: [{ title: "Varredura" }, { title: "Síntese" }],
      startedAt: 1_000,
    });
  });

  it("as fases do back mandam na ordem; o detalhe do plano da chamada vem junto quando o título bate", () => {
    const state = feed([call(SCRIPT), progress({ phases: ["Mapear", "Montar"] })]);
    expect((state.rows.find((r) => r.kind === "workflow") as { phases?: unknown }).phases).toEqual([
      { title: "Mapear", detail: "leitores paralelos" },
      { title: "Montar" },
    ]);
  });

  it("um back antigo (sem phases/startedAt no quadro) mantém o plano da chamada e não inventa início", () => {
    const state = feed([call(SCRIPT), progress()]);
    const row = state.rows.find((r) => r.kind === "workflow") as { phases?: unknown[]; startedAt?: number };
    expect(row.phases).toHaveLength(3);
    expect(row.startedAt).toBeUndefined();
  });

  it("um quadro sem rodada é descartado em silêncio", () => {
    const state = feed([progress({ runId: undefined })]);
    expect(state.rows).toHaveLength(0);
  });

  it("um quadro que cai em cima de uma resposta em streaming não duplica a frase", () => {
    // The panel arrives outside the turn and may land between the last delta and the consolidated block.
    // Closing the open row there, the block became a SECOND row with the same text.
    let state = feed([call(SCRIPT), { type: "assistant_delta", text: "Disparei a " }]);
    state = feed([progress()], state);
    state = feed([{ type: "assistant_delta", text: "frota." }], state);
    state = feed([{ type: "assistant_text", text: "Disparei a frota." }], state);
    const falas = state.rows.filter((r) => r.kind === "assistant");
    expect(falas).toHaveLength(1);
    expect(falas[0]).toMatchObject({ text: "Disparei a frota.", streaming: false });
    expect(state.rows.filter((r) => r.kind === "workflow")).toHaveLength(1);
  });

  it("a contagem vem do diário inteiro, não da lista desenhada", () => {
    const state = feed([call(SCRIPT), progress({ total: 260, done: 200 })]);
    expect(state.rows.find((r) => r.kind === "workflow")).toMatchObject({ total: 260, done: 200 });
  });

  describe("formatAgentResult", () => {
    it("um resultado com schema vira chave: valor, uma por linha", () => {
      const raw = JSON.stringify({ resumo: "o ticket mora em devices.ts", bloqueios: ["ISO não está em cache", "agente velho"] });
      expect(formatAgentResult(raw)).toBe(
        "resumo: o ticket mora em devices.ts\nbloqueios: ISO não está em cache · agente velho",
      );
    });

    it("texto puro passa intacto, e um JSON cortado volta cru em vez de sumir", () => {
      expect(formatAgentResult("achei 3 bugs")).toBe("achei 3 bugs");
      expect(formatAgentResult('{"resumo":"cortado no meio')).toBe('{"resumo":"cortado no meio');
      expect(formatAgentResult("")).toBe("");
    });
  });

  it("a linha da frota corta a dobra das ferramentas — ela não é mais uma ferramenta na pilha", () => {
    const state = feed([
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
      { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b.ts" } },
      progress(),
    ]);
    const rendered = groupSdkRows(state.rows);
    expect(rendered.at(-1)).toMatchObject({ kind: "row" });
    expect((rendered.at(-1) as { row: { kind: string } }).row.kind).toBe("workflow");
  });
});

describe("command_agent — o ajudante que um comando de barra roda", () => {
  const started = { type: "command_agent", agentId: "a884f7406c90b251c", status: "running", description: "/code-review", startedAt: 1_000 } as const;
  const progressed = { ...started, toolCount: 3, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } } } as const;
  const ended = { type: "command_agent", agentId: "a884f7406c90b251c", status: "completed", description: "/code-review" } as const;

  it("o início vira o ajudante em execução, e cada progresso do servidor o substitui inteiro", () => {
    expect(feed([{ type: "ready" }, started]).commandAgent).toEqual({ agentId: "a884f7406c90b251c", status: "running", description: "/code-review", startedAt: 1_000 });
    expect(feed([{ type: "ready" }, started, progressed]).commandAgent).toEqual({
      agentId: "a884f7406c90b251c", status: "running", description: "/code-review", startedAt: 1_000, toolCount: 3, currentTool: { name: "Read", input: { file_path: "/w/a.ts" } },
    });
  });

  it("o fim do mesmo ajudante guarda como ele terminou, com o nome, para a linha do tempo aberta", () => {
    expect(feed([{ type: "ready" }, progressed, { ...ended, status: "stopped" }]).commandAgent).toMatchObject({ status: "stopped", description: "/code-review", toolCount: 3 });
  });

  it("o fim de outro ajudante não mexe no que está rodando", () => {
    expect(feed([{ type: "ready" }, started, { ...ended, agentId: "outro0000000" }]).commandAgent).toMatchObject({ agentId: "a884f7406c90b251c", status: "running" });
  });

  it("um ready (driver novo ou reconexão) zera — o back reenvia o vigente logo atrás", () => {
    expect(feed([{ type: "ready" }, started, { type: "ready" }]).commandAgent).toBeNull();
  });

  it.each([
    ["sem agentId", { ...started, agentId: undefined }],
    ["sem o comando", { ...started, description: undefined }],
    ["sem o instante do início", { ...started, startedAt: undefined }],
    ["com um status que não existe", { ...started, status: "paused" }],
  ])("início %s não entra", (_case, event) => {
    expect(feed([{ type: "ready" }, event as never]).commandAgent).toBeNull();
  });

  it("ação atual sem os campos não entra; o ajudante sim", () => {
    const state = feed([{ type: "ready" }, { ...started, currentTool: { name: "Read" } } as never]);
    expect(state.commandAgent).toMatchObject({ agentId: "a884f7406c90b251c", status: "running" });
    expect(state.commandAgent?.currentTool).toBeUndefined();
  });

  it("o aviso de que o acompanhamento parou entra no ajudante", () => {
    expect(feed([{ type: "ready" }, { ...progressed, updatesStopped: true }]).commandAgent).toMatchObject({ updatesStopped: true, toolCount: 3 });
  });

  it("terminado, o ajudante vira a linha de subagente logo depois do comando, e o que ele fez fica debaixo dele", () => {
    const state = feed([
      { type: "ready" },
      { type: "user", text: "/code-review high 30" },
      started,
      ended,
      { type: "tool_use", id: "c1", name: "Bash", input: { command: "git diff" }, parentToolUseId: "a884f7406c90b251c" },
    ]);
    expect(state.rows.map((row) => [row.kind, row.id, row.kind === "tool" ? row.parent : undefined])).toEqual([
      ["user", expect.any(String), undefined],
      ["tool", "a884f7406c90b251c", undefined],
      ["tool", "c1", "a884f7406c90b251c"],
    ]);
    expect(state.rows[1]).toMatchObject({ name: "Agent", input: { description: "/code-review" } });
    expect(state.agentTasks["a884f7406c90b251c"]).toEqual({ toolUseId: "a884f7406c90b251c", taskId: "a884f7406c90b251c", status: "completed", description: "/code-review" });
  });

  it("no F5, o fim gravado sozinho redesenha o ajudante terminado na conversa", () => {
    const state = feed([{ type: "user", text: "/code-review high 30" }, { ...ended, status: "stopped" }]);
    expect(state.rows.map((row) => [row.kind, row.kind === "tool" ? row.name : undefined])).toEqual([["user", undefined], ["tool", "Agent"]]);
    expect(state.agentTasks["a884f7406c90b251c"]).toMatchObject({ status: "stopped" });
  });

  it("no F5 sem as ações do ajudante, que saíram da janela do replay, o total contado no fim do turno vale", () => {
    const state = feed([{ type: "user", text: "/code-review high 30" }, ended, { ...ended, toolCount: 41 }]);
    expect(state.rows.filter((row) => row.kind === "tool")).toHaveLength(1);
    expect(state.agentTasks["a884f7406c90b251c"]).toMatchObject({ status: "completed", toolUses: 41 });
  });

  it("o fim que chega duas vezes não desenha o ajudante duas vezes", () => {
    expect(feed([{ type: "ready" }, ended, ended]).rows.filter((row) => row.kind === "tool")).toHaveLength(1);
  });

  it("fim sem o comando não entra", () => {
    expect(feed([{ type: "ready" }, { ...ended, description: undefined } as never]).rows).toEqual([]);
  });
});

describe("background_tasks — o trabalho que segue depois do turno", () => {
  const bash = { id: "b1", type: "local_bash", description: "Aguarda o deploy" };

  it("guarda o conjunto vivo, SUBSTITUINDO o anterior a cada aviso", () => {
    let state = feed([{ type: "ready" }, { type: "background_tasks", tasks: [bash] }]);
    expect(state.backgroundTasks).toEqual([bash]);
    state = applySdkEvent(state, { type: "background_tasks", tasks: [] });
    expect(state.backgroundTasks).toEqual([]);
  });

  it("sobrevive ao fim do turno: o result fecha o turno, não a tarefa", () => {
    const state = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 200", run_in_background: true } },
      { type: "background_tasks", tasks: [bash] },
      { type: "result", isError: false },
    ]);
    expect(state.turnActive).toBe(false);
    expect(state.backgroundTasks).toEqual([bash]);
  });

  it("um ready (driver novo ou reconexão) zera o conjunto — o back reenvia o vigente logo atrás", () => {
    const state = feed([{ type: "ready" }, { type: "background_tasks", tasks: [bash] }, { type: "ready" }]);
    expect(state.backgroundTasks).toEqual([]);
  });

  it("normaliza campos que faltam: uma tarefa sem description/type não chega torta à tela", () => {
    const state = feed([{ type: "ready" }, { type: "background_tasks", tasks: [{ id: "b1" } as never] }]);
    expect(state.backgroundTasks).toEqual([{ id: "b1", type: "", description: "" }]);
  });

  it("descarta entradas malformadas e não acende o spinner do turno", () => {
    const state = feed([
      { type: "ready" },
      { type: "background_tasks", tasks: [bash, { id: 7 } as never, null as never] },
    ]);
    expect(state.backgroundTasks).toEqual([bash]);
    expect(state.turnActive).toBe(false);
    expect(state.rows).toEqual([]);
  });
});

describe("conversation_reset — /clear", () => {
  it("limpa a conversa da tela e esquece a sessão antiga, mantendo o menu e as tarefas vivas", () => {
    const bash = { id: "b1", type: "local_bash", description: "Aguarda o deploy" };
    const before = feed([
      { type: "ready" },
      { type: "catalog", commands: [{ name: "clear", source: "command" } as never] },
      { type: "background_tasks", tasks: [bash] },
      { type: "assistant_text", text: "conversa antiga" },
      { type: "result", isError: false, sessionId: "0d1b3864-4870-4141-8451-79d73de0bd96" },
    ]);
    const state = applySdkEvent(before, { type: "conversation_reset", trigger: "clear" });
    expect(state.rows).toEqual([]);
    expect(state.sessionId).toBeUndefined();
    expect(state.commands).toEqual(before.commands);
    expect(state.backgroundTasks).toEqual([bash]);
  });

  it("mantém o /clear e o que foi enviado DEPOIS dele (fila do CLI); só sai o que veio antes", () => {
    let state = feed([{ type: "ready" }, { type: "assistant_text", text: "conversa antiga" }]);
    state = appendUserRow(state, "/clear", undefined, { cid: "c1", state: "sent" });
    state = appendUserRow(state, "agora roda os testes", undefined, { cid: "c2", state: "sending" });
    state = applySdkEvent(state, { type: "conversation_reset", trigger: "clear" });
    expect(state.rows.map((r) => (r.kind === "user" ? r.text : r.kind))).toEqual(["/clear", "agora roda os testes"]);
  });

  it("um reset que não veio de /clear não apaga a tela", () => {
    const before = feed([{ type: "ready" }, { type: "assistant_text", text: "plano aprovado" }]);
    const state = applySdkEvent(before, { type: "conversation_reset", trigger: "plan_exit" });
    expect(state.rows).toEqual(before.rows);
  });
});

/**
 * OTHER PEOPLE'S MESSAGES LIVE (2026-10-08): the back started relaying one tab's send to the card's
 * other tabs. The screen had rules written for a world where only replay rows and one's own sends
 * existed — these are the ones someone else's live message broke.
 */
describe("mensagem de outra pessoa chegando ao vivo", () => {
  const BOB = { kind: "user" as const, name: "bob" };
  const ALICE = { kind: "owner" as const, name: "alice" };

  it("o rebobinar não apaga a edição quando outra pessoa mandou algo antes do `rewound`", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "sobe pra prod");
    state = applySdkEvent(state, { type: "assistant_text", text: "subindo..." });
    state = appendUserRow(markUserEdited(state, "sobe pra prod"), "sobe pra dev", undefined, { cid: "c2", state: "sending" });
    state = applySdkEvent(state, { type: "user", text: "e o banco?", at: 1000, from: BOB });
    state = applySdkEvent(state, { type: "rewound", ok: true, originalText: "sobe pra prod", text: "sobe pra dev" } as SdkEvent);
    const users = state.rows.filter((r) => r.kind === "user").map((r) => (r as { text: string }).text);
    expect(users).toEqual(["sobe pra dev", "e o banco?"]);
    expect(state.rows.some((r) => r.kind === "assistant" && r.text === "subindo...")).toBe(false);
  });

  it("o mesmo texto vindo de OUTRA pessoa não prova que o MEU envio pendente chegou", () => {
    const mine = { cid: "c9", text: "sim", at: 100, since: 50, seenBefore: 0 };
    let state = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "sim", at: 40, from: ALICE });
    state = applySdkEvent(state, { type: "user", text: "sim", at: 200, from: BOB });
    const { missing } = reconcileOutbox(deliveredUserTexts(state.rows, "alice"), [mine as never]);
    expect(missing.map((m) => m.cid)).toEqual(["c9"]);
  });

  it("a mensagem alheia desenhada depois da minha não vira a âncora do meu próximo envio", () => {
    let state = appendUserRow(INITIAL_SDK_STATE, "ok", undefined, { cid: "c1", state: "sent" });
    state = applySdkEvent(state, { type: "user", text: "valeu", at: 1500, from: BOB });
    const entry = { cid: "c2", text: "ok", at: 3000, ...sendMark(deliveredUserTexts(state.rows, "alice"), "ok") };
    // The reconnect: the replay brings the first "ok" (saved at 2000) — and it is the same screen that filters.
    let replay = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "valeu", at: 1500, from: BOB });
    replay = applySdkEvent(replay, { type: "user", text: "ok", at: 2000, from: ALICE });
    const { missing } = reconcileOutbox(deliveredUserTexts(replay.rows, "alice"), [entry as never]);
    expect(missing.map((m) => m.cid)).toEqual(["c2"]);
  });

  it("sem saber quem está vendo, tudo conta (o comportamento de antes)", () => {
    const state = applySdkEvent(INITIAL_SDK_STATE, { type: "user", text: "valeu", at: 1500, from: BOB });
    expect(deliveredUserTexts(state.rows)).toEqual([{ text: "valeu", at: 1500 }]);
  });
});

/**
 * THE SUBAGENT DOES NOT SPEAK FOR THE MAIN AGENT. The driver now marks with `parentToolUseId` what an
 * Agent/Task did; the screen keeps the mark on the row (`parent`) to draw it under the parent's card,
 * and the activity bar says it is the subagent working — not the main agent.
 */
describe("subagentes (parentToolUseId)", () => {
  const ready = (): SdkChatState => applySdkEvent(INITIAL_SDK_STATE, { type: "ready" });
  const agentCall: SdkEvent = {
    type: "tool_use", id: "t1", name: "Agent", input: { description: "explora o chat", subagent_type: "Explore" },
  };

  it("a ferramenta e o texto do subagente viram linhas com `parent`", () => {
    const state = feed([
      agentCall,
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/sdkChat.ts" }, parentToolUseId: "t1" },
      { type: "assistant_text", text: "achei", parentToolUseId: "t1" },
    ], ready());
    expect(state.rows.map((r) => [r.kind, r.id, "parent" in r ? r.parent : undefined])).toEqual([
      ["tool", "t1", undefined],
      ["tool", "c1", "t1"],
      ["assistant", expect.stringMatching(/^a:/), "t1"],
    ]);
  });

  it("o texto do subagente não fecha nem substitui a resposta do principal que está escorrendo", () => {
    const state = feed([
      agentCall,
      { type: "assistant_delta", text: "Enquanto isso, " },
      { type: "assistant_text", text: "achei", parentToolUseId: "t1" },
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/a.ts" }, parentToolUseId: "t1" },
      { type: "assistant_delta", text: "sigo aqui." },
      { type: "assistant_text", text: "Enquanto isso, sigo aqui." },
    ], ready());
    const main = state.rows.filter((r) => r.kind === "assistant" && !r.parent);
    expect(main).toEqual([{ kind: "assistant", id: expect.any(String), text: "Enquanto isso, sigo aqui.", streaming: false }]);
    const child = state.rows.filter((r) => r.kind === "assistant" && r.parent === "t1");
    expect(child.map((r) => r.kind === "assistant" && r.text)).toEqual(["achei"]);
  });

  it("a barra diz que é o SUBAGENTE trabalhando, com o tipo dele e a ação", () => {
    let state = appendUserRow(ready(), "investiga", undefined, { awaiting: true });
    state = feed([
      agentCall,
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/sdkChat.ts" }, parentToolUseId: "t1" },
    ], state);
    expect(currentActivity(state)).toEqual({ kind: "tool", label: "Subagent Explore: Read(sdkChat.ts)", rowId: "c1" });
    expect(liveActivityDetail(state)).toBe("Subagent Explore: Read(sdkChat.ts)");
    state = applySdkEvent(state, { type: "assistant_text", text: "olhei o reducer\nagora o view", parentToolUseId: "t1" });
    expect(currentActivity(state)?.label).toBe("Subagent Explore: agora o view");
    expect(liveActivityDetail(state)).toBe("Subagent Explore: agora o view");
  });

  it("um subagente em segundo plano que fala DEPOIS do fim do turno não religa o 'Trabalhando…'", () => {
    let state = feed([agentCall, { type: "result", isError: false, sessionId: "s-1" }], ready());
    expect(state.turnActive).toBe(false);
    state = feed([
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/a.ts" }, parentToolUseId: "t1" },
      { type: "assistant_text", text: "achei", parentToolUseId: "t1" },
    ], state);
    expect(state.turnActive).toBe(false);
    expect(state.rows.filter((r) => "parent" in r && r.parent === "t1")).toHaveLength(2);
  });

  it("um envio esperando o principal continua esperando quando o subagente em segundo plano fala", () => {
    let state = feed([agentCall, { type: "result", isError: false, sessionId: "s-1" }], ready());
    state = appendUserRow(state, "e agora?", undefined, { awaiting: true });
    state = applySdkEvent(state, { type: "tool_use", id: "c2", name: "Read", input: { file_path: "/w/b.ts" }, parentToolUseId: "t1" });
    expect(state.awaiting).toBe(true);
    expect(state.turnActive).toBe(false);
  });
});

/**
 * THE TOOL BEING GENERATED. The `tool_use` only arrives when the model finishes the whole input — on a
 * 400-line Write, tens of seconds of "Trabalhando…" in which the AI seemed to be choking. The
 * driver now reports the start (`tool_use_start`), the size generated so far (`tool_input_progress`)
 * and how long the tool has been running (`tool_progress`). The provisional row shows that, and the
 * complete `tool_use` REPLACES it in place: a single card.
 */
describe("ferramenta sendo gerada (tool_use_start → progresso → tool_use)", () => {
  const ready = (): SdkChatState => applySdkEvent(INITIAL_SDK_STATE, { type: "ready" });
  const started = (): SdkChatState =>
    feed([
      { type: "user", text: "cria o arquivo" },
      { type: "assistant_text", text: "Vou criar." },
      { type: "tool_use_start", id: "w1", name: "Write" },
    ], ready());

  it("o começo cria a linha PROVISÓRIA, sem input, e acende o turno", () => {
    const state = started();
    expect(state.rows.at(-1)).toEqual({ kind: "tool", id: "w1", name: "Write", summary: "", pending: true });
    expect(state.turnActive).toBe(true);
  });

  it("o progresso atualiza só a linha provisória; as outras linhas mantêm a referência", () => {
    const before = started();
    const after = applySdkEvent(before, { type: "tool_input_progress", id: "w1", bytes: 12_288, filePath: "/w/src/sdkChat.ts" });
    expect(after.rows.at(-1)).toMatchObject({ id: "w1", pending: true, inputBytes: 12_288, filePath: "/w/src/sdkChat.ts" });
    expect(after.rows.slice(0, -1).every((row, i) => row === before.rows[i])).toBe(true);
    // The same progress again changes nothing: the same state, no render.
    expect(applySdkEvent(after, { type: "tool_input_progress", id: "w1", bytes: 12_288, filePath: "/w/src/sdkChat.ts" })).toBe(after);
  });

  it("o tool_use completo SUBSTITUI a provisória no lugar: uma linha só, com o input final", () => {
    const generating = feed([
      { type: "tool_input_progress", id: "w1", bytes: 4_000, filePath: "/w/a.ts" },
      // A row that lands AFTER the provisional one (the workflow panel) cannot push the card to the end.
      { type: "workflow_progress", runId: "r1", name: "x", agents: [] },
    ], started());
    const input = { file_path: "/w/a.ts", content: "linha\n" };
    const done = applySdkEvent(generating, { type: "tool_use", id: "w1", name: "Write", input });
    expect(done.rows.filter((row) => row.kind === "tool")).toEqual([
      { kind: "tool", id: "w1", name: "Write", summary: toolSummary(input), input, live: true },
    ]);
    const at = generating.rows.findIndex((row) => row.id === "w1");
    expect(done.rows.findIndex((row) => row.id === "w1")).toBe(at);
    expect(done.rows.length).toBe(generating.rows.length);
    expect(done.rows.every((row, i) => i === at || row === generating.rows[i])).toBe(true);
  });

  it("o bloco consolidado que chega DEPOIS do começo da ferramenta não duplica a fala nem o raciocínio", () => {
    // The `tool_use_start` closes the row that was streaming; if the CLI sends the text block's `assistant`
    // only after it, the consolidated block has to land on the SAME row, not on a second bubble.
    const state = feed([
      { type: "user", text: "cria" },
      { type: "thinking_delta", text: "vou pensar" },
      { type: "assistant_delta", text: "Vou " },
      { type: "assistant_delta", text: "criar." },
      { type: "tool_use_start", id: "w1", name: "Write" },
      { type: "assistant_text", text: "Vou criar." },
      { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/w/a.ts", content: "x" } },
    ], ready());
    expect(state.rows.map((row) => row.kind)).toEqual(["user", "thinking", "assistant", "tool"]);
    expect(state.rows[2]).toMatchObject({ text: "Vou criar.", streaming: false });

    const thought = feed([
      { type: "user", text: "cria" },
      { type: "thinking_delta", text: "vou pensar" },
      { type: "tool_use_start", id: "w1", name: "Write" },
      { type: "thinking", text: "vou pensar" },
    ], ready());
    expect(thought.rows.map((row) => row.kind)).toEqual(["user", "thinking", "tool"]);
  });

  it("progresso de uma ferramenta que já chegou completa (ou que nunca começou) é ignorado", () => {
    const done = applySdkEvent(started(), { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/w/a.ts", content: "" } });
    expect(applySdkEvent(done, { type: "tool_input_progress", id: "w1", bytes: 99 })).toBe(done);
    expect(applySdkEvent(done, { type: "tool_input_progress", id: "nunca", bytes: 99 })).toBe(done);
  });

  it("o relógio da ferramenta (tool_progress) entra na linha dela", () => {
    const state = feed([
      { type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test", description: "Rodando a suíte" } },
      { type: "tool_progress", id: "b1", elapsedSeconds: 42 },
    ], started());
    expect(state.rows.find((row) => row.id === "b1")).toMatchObject({ elapsedSeconds: 42 });
  });

  it("um turno que acaba com a linha ainda provisória (interrompido) não a deixa girando para sempre", () => {
    const cut = applySdkEvent(started(), { type: "result", isError: false, subtype: "aborted" });
    expect(cut.rows.some((row) => row.kind === "tool" && row.pending)).toBe(false);
    const crashed = applySdkEvent(started(), { type: "error", message: "o CLI caiu" });
    expect(crashed.rows.some((row) => row.kind === "tool" && row.pending)).toBe(false);
    // A new driver, with no turn in flight: the half-finished tool died with the previous one.
    const rebooted = applySdkEvent(started(), { type: "ready" });
    expect(rebooted.rows.some((row) => row.kind === "tool" && row.pending)).toBe(false);
  });

  it("a linha provisória não dobra num grupo de ferramentas: ela é o que está acontecendo agora", () => {
    const state = feed([
      { type: "tool_use", id: "r1", name: "Read", input: { file_path: "/w/1.ts" } },
      { type: "tool_use", id: "r2", name: "Read", input: { file_path: "/w/2.ts" } },
      { type: "tool_use", id: "r3", name: "Read", input: { file_path: "/w/3.ts" } },
      { type: "tool_use_start", id: "w1", name: "Write" },
    ], ready());
    expect(groupSdkRows(state.rows).at(-1)).toEqual({ kind: "row", id: "w1", row: state.rows.at(-1) });
  });

  it("a barra e o indicador dizem o que a IA está fazendo AGORA", () => {
    let state = applySdkEvent(started(), { type: "tool_input_progress", id: "w1", bytes: 12_288, filePath: "/w/src/sdkChat.ts" });
    expect(currentActivity(state)).toEqual({ kind: "tool", label: "Writing sdkChat.ts… 12 KB", rowId: "w1" });
    expect(liveActivityDetail(state)).toBe("Writing sdkChat.ts… 12 KB");
    state = feed([
      { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/w/src/sdkChat.ts", content: "x" } },
      { type: "tool_use_start", id: "e1", name: "Edit" },
    ], state);
    expect(currentActivity(state)?.label).toBe("Editing a file…");
    state = feed([
      { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" } },
      { type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test", description: "Rodando a suíte" } },
      { type: "tool_progress", id: "b1", elapsedSeconds: 42 },
    ], state);
    expect(currentActivity(state)?.label).toBe("Running: Rodando a suíte… 42s");
    expect(liveActivityDetail(state)).toBe("Running: Rodando a suíte… 42s");
  });

  it("toolLiveLabel: a frase de cada caso, em pt-BR também", () => {
    const pending = (name: string, extra: Partial<Extract<SdkRow, { kind: "tool" }>> = {}): SdkRow =>
      ({ kind: "tool", id: "x", name, summary: "", pending: true, ...extra });
    expect(toolLiveLabel(pending("Edit", { filePath: "/w/a.ts", inputBytes: 300 }))).toBe("Editing a.ts… 1 KB");
    expect(toolLiveLabel(pending("Grep"))).toBe("Preparing Grep…");
    expect(toolLiveLabel({ kind: "tool", id: "x", name: "Read", summary: "", input: { file_path: "/w/a.ts" } })).toBeNull();
    setLanguage("pt-BR");
    try {
      expect(toolLiveLabel(pending("Write", { filePath: "/w/sdkChat.ts", inputBytes: 12_288 }))).toBe("Escrevendo sdkChat.ts… 12 KB");
      expect(toolLiveLabel(pending("Edit"))).toBe("Editando um arquivo…");
      expect(toolLiveLabel({ kind: "tool", id: "x", name: "Bash", summary: "", input: { command: "ls -la" }, elapsedSeconds: 75 }))
        .toBe("Rodando: ls -la… 1m 15s");
    } finally {
      resetLanguage();
    }
  });
});

/**
 * One socket frame per token: applying each one with its own setState was one conversation render
 * per token. The view batches what arrived in the same animation frame — and batching can only change
 * HOW MANY times it draws, never WHAT ends up on screen.
 */
describe("coalesceDeltas — os tokens de um frame viram um evento só", () => {
  const replay = (events: SdkEvent[]) => events.reduce(applySdkEvent, INITIAL_SDK_STATE);

  it("junta deltas consecutivos do mesmo tipo, na ordem", () => {
    expect(
      coalesceDeltas([
        { type: "assistant_delta", text: "Rodando " },
        { type: "assistant_delta", text: "os " },
        { type: "assistant_delta", text: "testes" },
      ]),
    ).toEqual([{ type: "assistant_delta", text: "Rodando os testes" }]);
  });

  it("não atravessa um evento de outro tipo: o raciocínio e a resposta seguem separados e em ordem", () => {
    const events: SdkEvent[] = [
      { type: "thinking_delta", text: "vou " },
      { type: "thinking_delta", text: "ler" },
      { type: "assistant_delta", text: "Lendo " },
      { type: "assistant_delta", text: "o arquivo." },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
      { type: "assistant_delta", text: "Pronto." },
    ];
    expect(coalesceDeltas(events)).toEqual([
      { type: "thinking_delta", text: "vou ler" },
      { type: "assistant_delta", text: "Lendo o arquivo." },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
      { type: "assistant_delta", text: "Pronto." },
    ]);
  });

  it("um delta com qualquer campo além do texto não é fundido (não sabemos o que ele significa)", () => {
    const events: SdkEvent[] = [
      { type: "assistant_delta", text: "a" },
      { type: "assistant_delta", text: "b", source: "terminal" },
    ];
    expect(coalesceDeltas(events)).toEqual(events);
  });

  it("o estado final é o mesmo de aplicar evento a evento", () => {
    const events: SdkEvent[] = [
      { type: "ready" },
      { type: "thinking_delta", text: "hmm " },
      { type: "thinking_delta", text: "certo" },
      { type: "assistant_delta", text: "Com" },
      { type: "assistant_delta", text: "eçando" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      { type: "assistant_delta", text: "Fim" },
      { type: "assistant_delta", text: "." },
    ];
    expect(replay(coalesceDeltas(events)).rows).toEqual(replay(events).rows);
  });
});

/**
 * The /btw: a SIDE question, answered by a separate lookup while the turn goes on. It is a row of
 * its own — pending when it goes out, filled in when the answer arrives — and never the turn: it does not
 * light the "Preparando…", does not hold the queue and does not erase what the activity bar is showing.
 */
describe("/btw na tela", () => {
  it("reconhece o comando: a mensagem inteira começa por ele, e precisa de pergunta", () => {
    expect(btwQuestion("/btw o que falta?")).toBe("o que falta?");
    expect(btwQuestion("  /btw   x ")).toBe("x");
    expect(btwQuestion("/btw linha 1\nlinha 2")).toBe("linha 1\nlinha 2");
    expect(btwQuestion("/btw")).toBeNull();
    expect(btwQuestion("/btwx y")).toBeNull();
    expect(btwQuestion("fala do /btw")).toBeNull();
  });

  it("a pergunta vira linha pendente e a resposta a preenche, sem mexer no turno", () => {
    const busy = feed([{ type: "ready", turnActive: true }]);
    const asked = appendBtwRow(busy, "b1", "o que falta?", 1_000);
    expect(asked.rows).toEqual([{ kind: "btw", id: expect.any(String), btwId: "b1", question: "o que falta?", askedAt: 1_000 }]);
    const answered = feed([{ type: "btw_answer", id: "b1", question: "o que falta?", text: "falta o PR" }], asked);
    expect(answered.rows).toEqual([{ kind: "btw", id: asked.rows[0]!.id, btwId: "b1", question: "o que falta?", askedAt: 1_000, text: "falta o PR" }]);
    expect(answered.turnActive).toBe(true);
    expect(answered.awaiting).toBe(busy.awaiting);
  });

  it("resposta de pergunta feita em outra aba (ou no replay): linha nova, com o erro quando falhou", () => {
    const state = feed([{ type: "btw_answer", id: "b2", question: "q", error: "CLI caiu" }]);
    expect(state.rows).toEqual([{ kind: "btw", id: expect.any(String), btwId: "b2", question: "q", error: "CLI caiu" }]);
  });

  it("com o turno escrevendo, a linha entra ANTES do texto em curso — que segue na mesma bolha", () => {
    const streaming = feed([{ type: "ready" }, { type: "assistant_delta", text: "Estou rod" }]);
    const asked = appendBtwRow(streaming, "b1", "q", 1_000);
    const other = feed([{ type: "btw_answer", id: "b9", question: "de outra aba", text: "r" }], asked);
    const after = feed([{ type: "assistant_delta", text: "ando os testes" }], other);
    expect(after.rows.map((r) => r.kind)).toEqual(["btw", "btw", "assistant"]);
    const bubble = after.rows[2] as Extract<SdkRow, { kind: "assistant" }>;
    expect(bubble.text).toBe("Estou rodando os testes");
    expect(bubble.streaming).toBe(true);
  });

  it("pergunta sem resposta além do prazo vira erro (driver morto, deploy) — nunca pendente para sempre", () => {
    const asked = appendBtwRow(INITIAL_SDK_STATE, "b1", "q", 1_000);
    expect(expireBtwRows(asked, 1_000 + BTW_EXPIRE_MS - 1)).toBe(asked);
    const expired = expireBtwRows(asked, 1_000 + BTW_EXPIRE_MS);
    expect(expired.rows[0]).toMatchObject({ kind: "btw", btwId: "b1", error: expect.any(String) });
    // the answer that arrives late is still worth more than the warning
    const late = feed([{ type: "btw_answer", id: "b1", question: "q", text: "veio" }], expired);
    expect(late.rows[0]).toMatchObject({ text: "veio" });
    expect((late.rows[0] as { error?: string }).error).toBeUndefined();
  });

  it("a linha do /btw não segura a fila nem esconde a ferramenta em curso", () => {
    let state = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test", description: "Roda os testes" } },
    ], appendUserRow(INITIAL_SDK_STATE, "roda os testes", undefined, { awaiting: true }));
    state = appendBtwRow({ ...state, turnActive: true }, "b1", "o que falta?", 1_000);
    expect(turnHasRoomForMore(state)).toBe(true);
    expect(currentActivity(state)).toMatchObject({ kind: "tool" });
  });
});

describe("/btw — prazo da tela", () => {
  it("cobre a fila inteira do driver: 3 perguntas de 3 min cada nunca expiram antes da vez delas", () => {
    expect(BTW_EXPIRE_MS).toBeGreaterThan(3 * 3 * 60_000);
  });
});

/**
 * THE COMPACTION: the /compact (or the automatic one) is a row of its own — the bar running while the CLI
 * summarises the conversation, and the divider with how much it took up before and after when it ends.
 */
describe("compactação na tela", () => {
  type CompactionRow = Extract<SdkRow, { kind: "compaction" }>;
  const rowsOf = (state: SdkChatState) => state.rows.filter((r): r is CompactionRow => r.kind === "compaction");

  it("o início abre a linha rodando, com a hora em que começou", () => {
    const state = feed([{ type: "ready" }, { type: "compaction", phase: "started", startedAt: 5_000 }]);
    expect(rowsOf(state)).toEqual([{ kind: "compaction", id: expect.any(String), status: "running", startedAt: 5_000 }]);
  });

  it("o fim fecha a MESMA linha com os números", () => {
    const state = feed([
      { type: "compaction", phase: "started", startedAt: 5_000 },
      { type: "compaction", phase: "done", trigger: "manual", preTokens: 180_000, postTokens: 22_000, durationMs: 14_000 },
    ]);
    expect(rowsOf(state)).toEqual([{
      kind: "compaction", id: expect.any(String), status: "done", startedAt: 5_000,
      trigger: "manual", preTokens: 180_000, postTokens: 22_000, durationMs: 14_000,
    }]);
  });

  it("o início já traz o gatilho: o /compact da pessoa ou a automática", () => {
    const state = feed([{ type: "compaction", phase: "started", trigger: "auto", startedAt: 5_000 }]);
    expect(rowsOf(state)[0]).toMatchObject({ status: "running", trigger: "auto" });
    expect(rowsOf(feed([{ type: "compaction", phase: "started", trigger: "x" }]))[0]!.trigger).toBeUndefined();
  });

  it("o início repetido (a aba que reconecta no meio) não abre uma segunda barra", () => {
    const state = feed([
      { type: "compaction", phase: "started", startedAt: 5_000 },
      { type: "compaction", phase: "started", startedAt: 5_000 },
    ]);
    expect(rowsOf(state)).toHaveLength(1);
  });

  it("a falha fecha a linha com o motivo", () => {
    const state = feed([
      { type: "compaction", phase: "started", startedAt: 5_000 },
      { type: "compaction", phase: "failed", error: "Not enough messages to compact." },
    ]);
    expect(rowsOf(state)[0]).toMatchObject({ status: "failed", error: "Not enough messages to compact." });
  });

  it("o replay (só o desfecho no log) desenha o divisor sem barra antes", () => {
    const state = feed([{ type: "compaction", phase: "done", trigger: "auto", preTokens: 190_000 }]);
    expect(rowsOf(state)).toEqual([{ kind: "compaction", id: expect.any(String), status: "done", trigger: "auto", preTokens: 190_000 }]);
  });

  it("o turno que fecha com a barra aberta a encerra: nunca rodando para sempre", () => {
    const state = feed([
      { type: "ready", turnActive: true },
      { type: "compaction", phase: "started", startedAt: 5_000 },
      { type: "result", subtype: "success" },
    ]);
    expect(rowsOf(state)[0]).toMatchObject({ status: "failed" });
  });

  it("um desfecho sem a compactação aberta nem números não vira linha", () => {
    expect(rowsOf(feed([{ type: "compaction", phase: "failed" }]))).toEqual([{ kind: "compaction", id: expect.any(String), status: "failed" }]);
    expect(rowsOf(feed([{ type: "compaction" } as SdkEvent]))).toEqual([]);
  });

  it("com o turno escrevendo, a linha entra antes do texto em curso", () => {
    const state = feed([
      { type: "ready" },
      { type: "assistant_delta", text: "Vou " },
      { type: "compaction", phase: "started", startedAt: 1 },
      { type: "assistant_delta", text: "seguir" },
    ]);
    expect(state.rows.map((r) => r.kind)).toEqual(["compaction", "assistant"]);
  });
});

describe("compactação — o medidor de contexto", () => {
  it("o fim com postTokens já baixa o medidor, sem esperar a leitura do fim do turno", () => {
    const state = feed([
      { type: "context_usage", usedTokens: 180_000, maxTokens: 200_000, percent: 90 },
      { type: "compaction", phase: "started", startedAt: 1 },
      { type: "compaction", phase: "done", preTokens: 180_000, postTokens: 20_000 },
    ]);
    expect(state.contextUsage).toMatchObject({ usedTokens: 20_000, maxTokens: 200_000, percent: 10 });
  });

  it("sem postTokens, ou sem leitura anterior, o medidor fica como estava", () => {
    const before = feed([{ type: "context_usage", usedTokens: 180_000, maxTokens: 200_000, percent: 90 }]);
    expect(feed([{ type: "compaction", phase: "done", preTokens: 180_000 }], before).contextUsage).toEqual(before.contextUsage);
    expect(feed([{ type: "compaction", phase: "done", postTokens: 5 }]).contextUsage).toBeNull();
  });
});

describe.each([
  { accessLossType: "login_failed", scenario: "o login da conta do card morreu" },
  { accessLossType: "subscription_disabled", scenario: "a organização da conta desativou o acesso por assinatura" },
] as const)("$accessLossType — $scenario", ({ accessLossType }) => {
  it("liga com o evento e desliga com login_restored, sem virar linha da conversa", () => {
    const lost = feed([{ type: "ready" }, { type: accessLossType }]);
    expect(lost.accountAccessLoss).toBe(accessLossType);
    expect(lost.rows).toEqual([]);
    expect(feed([{ type: "login_restored" }], lost).accountAccessLoss).toBeNull();
  });

  it("um driver novo (ready) começa sem o aviso", () => {
    const lost = feed([{ type: "ready" }, { type: accessLossType }]);
    expect(feed([{ type: "ready" }], lost).accountAccessLoss).toBeNull();
    expect(INITIAL_SDK_STATE.accountAccessLoss).toBeNull();
  });
});

describe("lastLiveToolResult — o resultado de ferramenta que chegou ao vivo", () => {
  const REPORT_TOOL = "mcp__vibehub__vibehub_analysis_report";

  it.each([
    ["que deu certo", {}],
    ["que voltou com erro", { isError: true }],
    ["que a ferramenta recusou com { error }", { error: "out of order" }],
  ])("um resultado %s, depois do ready, fica como o último resultado ao vivo, com o nome da ferramenta", (_scenario, toolResult) => {
    const state = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: REPORT_TOOL, input: {} },
      { type: "tool_result", id: "t1", toolResult },
    ]);
    expect(state.lastLiveToolResult).toEqual({ name: REPORT_TOOL });
  });

  it("o replay (antes do ready) nunca vira resultado ao vivo", () => {
    const state = feed([
      { type: "tool_use", id: "t1", name: REPORT_TOOL, input: {} },
      { type: "tool_result", id: "t1", toolResult: {} },
      { type: "ready" },
    ]);
    expect(state.lastLiveToolResult).toBeUndefined();
  });

  it("a reconexão no meio da chamada: a chamada veio no replay, o resultado chega depois do ready e conta como ao vivo", () => {
    const state = feed([
      { type: "tool_use", id: "t1", name: REPORT_TOOL, input: {} },
      { type: "ready" },
      { type: "tool_result", id: "t1", toolResult: {} },
    ]);
    expect(state.lastLiveToolResult).toEqual({ name: REPORT_TOOL });
  });

  it("os tokens de uma resposta depois do resultado não trocam o último resultado ao vivo", () => {
    const settled = feed([
      { type: "ready" },
      { type: "tool_use", id: "t1", name: REPORT_TOOL, input: {} },
      { type: "tool_result", id: "t1", toolResult: {} },
    ]);
    const streaming = feed([{ type: "assistant_delta", text: "Relatório " }, { type: "assistant_delta", text: "gravado." }], settled);
    expect(streaming.lastLiveToolResult).toBe(settled.lastLiveToolResult);
  });
});

describe("avisos de falha do vibehub no chat do card", () => {
  const notice = (id: string, status: string, firstSeenAt = 1_000) => ({
    id, source: "agent_report", status, explanation: `explicação ${id}`, occurrences: 1, firstSeenAt, lastSeenAt: firstSeenAt,
  });

  it("o retrato do attach substitui os avisos que a aba tinha", () => {
    const before = feed([{ type: "platform_failures", notices: [notice("velho", "open")] }]);
    const after = feed([{ type: "platform_failures", notices: [notice("novo", "open")] }], before);
    expect(after.platformFailures.map((failure) => failure.id)).toEqual(["novo"]);
    expect(after.rows).toEqual([]);
  });

  it("a mudança de status atualiza o aviso, e falha resolvida ou descartada sai", () => {
    const shown = feed([{ type: "platform_failures", notices: [notice("f1", "open"), notice("f2", "open")] }]);
    const investigating = feed([{ type: "platform_failure", notice: notice("f1", "investigating") }], shown);
    expect(investigating.platformFailures.find((failure) => failure.id === "f1")?.status).toBe("investigating");
    const settled = feed([
      { type: "platform_failure", notice: notice("f1", "resolved") },
      { type: "platform_failure", notice: notice("f2", "dismissed") },
    ], investigating);
    expect(settled.platformFailures).toEqual([]);
  });

  it("falha nova para o card entra na lista", () => {
    const state = feed([{ type: "platform_failure", notice: notice("f9", "open") }]);
    expect(state.platformFailures).toEqual([expect.objectContaining({ id: "f9", explanation: "explicação f9" })]);
  });

  it("o ready de um driver que sobe depois do retrato não apaga os avisos", () => {
    const shown = feed([{ type: "platform_failures", notices: [notice("f1", "open")] }]);
    expect(feed([{ type: "ready" }], shown).platformFailures).toHaveLength(1);
  });

  it("aviso malformado não entra nem apaga os que valem", () => {
    const shown = feed([{ type: "platform_failures", notices: [notice("f1", "open")] }]);
    expect(feed([{ type: "platform_failure", notice: { id: 3 } }], shown).platformFailures).toHaveLength(1);
    expect(feed([{ type: "platform_failures", notices: [{ id: "x" }, notice("f2", "open")] }]).platformFailures.map((failure) => failure.id)).toEqual(["f2"]);
  });
});

describe("findLongToolWait (o agente preso esperando um comando)", () => {
  function turnRunning(tool: { name: string; input: unknown; parentToolUseId?: string }, elapsedSeconds: number): SdkChatState {
    const turnStarted = appendUserRow(applySdkEvent(INITIAL_SDK_STATE, { type: "ready" }), "checa os testes", undefined, { awaiting: true });
    return feed([
      { type: "tool_use", id: "t1", ...tool },
      { type: "tool_progress", id: "t1", elapsedSeconds },
    ], turnStarted);
  }

  it("avisa quando o comando do agente principal roda há mais que o limite, com a descrição dele", () => {
    const state = turnRunning({ name: "Bash", input: { command: "timeout 400 sh -c 'until grep -q EXIT x.log; do sleep 5; done'", description: "Espera o fim da bateria" } }, LONG_TOOL_WAIT_SECONDS);
    expect(findLongToolWait(state)).toEqual({ rowId: "t1", what: "Espera o fim da bateria", elapsedSeconds: LONG_TOOL_WAIT_SECONDS });
  });

  it("sem descrição, nomeia o comando", () => {
    const state = turnRunning({ name: "Bash", input: { command: "sleep 300; echo done" } }, LONG_TOOL_WAIT_SECONDS + 5);
    expect(findLongToolWait(state)?.what).toBe("sleep 300; echo done");
  });

  it("abaixo do limite não avisa", () => {
    expect(findLongToolWait(turnRunning({ name: "Bash", input: { command: "npm test" } }, LONG_TOOL_WAIT_SECONDS - 1))).toBeNull();
  });

  it("comando que já devolveu resultado não avisa", () => {
    const state = applySdkEvent(turnRunning({ name: "Bash", input: { command: "npm test" } }, LONG_TOOL_WAIT_SECONDS), { type: "tool_result", id: "t1", toolResult: {} });
    expect(findLongToolWait(state)).toBeNull();
  });

  it.each([
    ["subagente", { name: "Agent", input: { description: "revisa", prompt: "p" } }],
    ["skill em segundo plano", { name: "Skill", input: { skill: "code-review" } }],
  ])("delegação para %s não é comando preso: ela tem o próprio progresso", (_case, tool) => {
    expect(findLongToolWait(turnRunning(tool, 10 * LONG_TOOL_WAIT_SECONDS))).toBeNull();
  });

  it("comando preso continua avisado quando um comando paralelo mais novo já terminou", () => {
    const state = feed([
      { type: "tool_use", id: "t2", name: "Read", input: { file_path: "a/b.ts" } },
      { type: "tool_result", id: "t2", toolResult: {} },
    ], turnRunning({ name: "Bash", input: { command: "sleep 300; echo done" } }, LONG_TOOL_WAIT_SECONDS));
    expect(findLongToolWait(state)).toEqual({ rowId: "t1", what: "sleep 300; echo done", elapsedSeconds: LONG_TOOL_WAIT_SECONDS });
  });

  it("mensagem absorvida no turno não esconde o comando preso", () => {
    const withMessage = appendUserRow(turnRunning({ name: "Bash", input: { command: "npm test" } }, LONG_TOOL_WAIT_SECONDS), "e aí?", undefined, { awaiting: true });
    const state = applySdkEvent(withMessage, { type: "turn_absorbed" });
    expect(findLongToolWait(state)?.rowId).toBe("t1");
  });

  it("comando de um turno que já acabou não avisa", () => {
    const state = appendUserRow(turnRunning({ name: "Bash", input: { command: "npm test" } }, LONG_TOOL_WAIT_SECONDS), "outra coisa", undefined, { awaiting: true });
    expect(findLongToolWait(state)).toBeNull();
  });
});
