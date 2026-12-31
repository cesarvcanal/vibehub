import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * THE REAL DRIVER, RUNNING. `driver.test.ts` cuts pure functions out of the .mjs; what lives in the stream
 * loop and in the teardown (`runStream`, `endStream`, `rewindAndSend`) only exists with live state and
 * time passing. Here the .mjs runs as in the runner — a node process speaking NDJSON over stdin/stdout
 * — against a FAKE SDK planted in the `node_modules` next to it (the same place where the runner has the
 * real one). The fake SDK does the worst the CLI does: a stream that does not let go, an interruption that
 * waits on a hook, an interruption that never answers.
 */

/**
 * The fake `@anthropic-ai/claude-agent-sdk`. Each user message's TEXT picks the CLI behaviour.
 *
 * It never decides by the clock what the test has to observe: it says where it is with a `fake:` line
 * on stderr (the driver's stdout is the protocol), and the turn that must stay running waits on a
 * GATE the test opens — a file in the sandbox. Fixed sleeps here made the tests a bet on the CI's load.
 */
const FAKE_SDK = String.raw`
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
let created = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mark = (name) => process.stderr.write("fake:" + name + "\n");
const SESSION = "11111111-2222-3333-4444-555555555555";
const CLEARED = "99999999-2222-3333-4444-555555555555";
const ORG_DISABLED_TEXT = "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";

export function query({ prompt, options }) {
  const index = ++created;
  mark("effort:" + (options.effort ?? "none"));
  mark("disallowed:" + JSON.stringify(options.disallowedTools ?? []));
  // Which sign-in this CLI was born with (the warm catalogue's throwaway CLI says so too).
  mark("auth:" + ((options.env ?? process.env).CLAUDE_CODE_OAUTH_TOKEN ?? "login"));
  let onInterrupt = () => {};
  let interruptAnswer = Promise.resolve();
  const interrupted = () => new Promise((resolve) => { onInterrupt = resolve; });
  if (options.forkSession) {
    // O /btw: uma consulta LATERAL, que bifurca a sessão e nunca escreve nela. Diz com que opções
    // nasceu, e responde com o que leu — "btwfail" simula o CLI caindo no meio.
    mark("btw:" + JSON.stringify({
      resume: options.resume ?? null,
      persist: options.persistSession,
      tools: options.tools,
      mcp: options.mcpServers,
      strict: options.strictMcpConfig,
      status: (options.env ?? {}).VIBEHUB_STATUS_URL,
      hooks: options.hooks ?? null,
    }));
    const handle = (async function* () {
      if (prompt.includes("btwfail")) throw new Error("CLI caiu");
      if (prompt.includes("btwslow")) while (!existsSync(join(options.cwd, "release-btw"))) await sleep(20);
      yield { type: "assistant", uuid: "a-btw", message: { content: [{ type: "text", text: "btw-reply:" + prompt }] } };
      yield { type: "result", subtype: "success", session_id: "fork-" + index, result: "ok" };
    })();
    handle.interrupt = async () => {};
    return handle;
  }
  async function* run() {
    // O SDK de verdade sobe o binário com spawn(cwd): pasta inexistente vira ENOENT, que ele relata
    // como "binário existe mas não subiu" e culpa a libc (produção, 2026-10-19).
    if (!existsSync(options.cwd)) {
      throw new ReferenceError("Claude Code native binary at /root/.vibehub-sdk/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude exists but failed to launch. This usually means the binary does not match this system's libc.");
    }
    for await (const m of prompt) {
      const text = m.message.content;
      yield { type: "system", subtype: "init", session_id: SESSION, agents: ["general-purpose", "claude", ...Object.keys(options.agents ?? {})] };
      if (text.startsWith("dispatch:")) {
        const hookAnswer = await options.hooks.PreToolUse[0].hooks[0](JSON.parse(text.slice("dispatch:".length)));
        mark("dispatch:" + JSON.stringify(hookAnswer));
        yield { type: "result", subtype: "success", session_id: SESSION, result: "" };
        continue;
      }
      if (text === "registered-agents") {
        mark("agents:" + JSON.stringify(options.agents ?? null));
        yield { type: "result", subtype: "success", session_id: SESSION, result: "" };
        continue;
      }
      if (text === "stubborn") {
        // Ignores the interrupt AND the closed channel; speaks again only after a NEWER stream exists.
        mark("stubborn:running");
        while (created === index) await sleep(20);
        yield { type: "assistant", uuid: "a-stale", message: { content: [{ type: "text", text: "STALE" }] } };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "stale" };
        // Reached only when the driver pulls past the stale result: it has seen all of it.
        mark("stubborn:drained");
        return;
      }
      if (text === "perm" || text === "deaf") {
        const stop = interrupted();
        if (text === "perm") {
          // The CLI is parked on the PreToolUse hook: it answers an interrupt only after the hook does.
          let hookDone = () => {};
          interruptAnswer = new Promise((resolve) => { hookDone = resolve; });
          await options.hooks.PreToolUse[0].hooks[0]({ tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } });
          hookDone();
        } else {
          interruptAnswer = new Promise(() => {}); // a CLI that never answers the interrupt
          mark("deaf:running");
        }
        await stop;
        yield { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", session_id: SESSION };
        continue;
      }
      if (text === "/clear") {
        // O que o CLI de verdade faz (verificado com o SDK 0.3.246 em streaming, 2026-10-09): anuncia
        // o reset SEM campo "trigger" e ainda com o session_id ANTIGO, abre uma sessão NOVA (cujo id
        // não é o "new_conversation_id") e fecha o turno do comando com um result vazio.
        yield { type: "conversation_reset", new_conversation_id: "c4cc72ac-b5c3-4442-bc47-09159c6a1527", uuid: "8719ab21-dad0-493d-9e09-a26261eb6708", session_id: SESSION };
        yield { type: "system", subtype: "init", session_id: CLEARED };
        yield { type: "result", subtype: "success", session_id: CLEARED, result: "" };
        continue;
      }
      if (text === "/compact" || text === "/compact fail" || text === "compact-cut" || text === "autocompact") {
        // A COMPACTAÇÃO como o SDK 0.3.300 a anuncia: status "compacting" (repetido, como o CLI faz),
        // o status de volta a null com o resultado, e o compact_boundary com os tokens.
        const status = (extra) => ({ type: "system", subtype: "status", status: "compacting", session_id: SESSION, uuid: "u-st", ...extra });
        yield status({});
        yield status({});
        if (text === "/compact fail") {
          yield { type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Not enough messages to compact.", session_id: SESSION, uuid: "u-st2" };
          yield { type: "result", subtype: "success", session_id: SESSION, result: "" };
          continue;
        }
        if (text === "compact-cut") {
          // O turno fecha sem nunca dizer como a compactação acabou.
          yield { type: "result", subtype: "success", session_id: SESSION, result: "" };
          continue;
        }
        yield { type: "system", subtype: "status", status: null, compact_result: "success", session_id: SESSION, uuid: "u-st2" };
        yield {
          type: "system", subtype: "compact_boundary", session_id: SESSION, uuid: "u-cb",
          compact_metadata: text === "autocompact"
            ? { trigger: "auto", pre_tokens: 190000 }
            : { trigger: "manual", pre_tokens: 180000, post_tokens: 22000, duration_ms: 14000 },
        };
        if (text === "autocompact") yield { type: "assistant", uuid: "a-ac", message: { content: [{ type: "text", text: "segui" }] } };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "" };
        continue;
      }
      if (text === "bgstubborn") {
        // O stream DESERDADO que era dono do conjunto: anuncia uma tarefa, ignora interrupt e EOF, e
        // só depois de existir um stream mais novo anuncia o conjunto vazio — e fica pendurado.
        yield { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "x" }], session_id: SESSION, uuid: "u-bgs" };
        mark("bgstubborn:running");
        while (created === index) await sleep(20);
        yield { type: "system", subtype: "background_tasks_changed", tasks: [], session_id: SESSION, uuid: "u-bgs-off" };
        mark("bgstubborn:cleared");
        await new Promise(() => {});
      }
      if (text === "bg" || text === "bg-off" || text === "bg-die" || text === "bg-off-die") {
        // TAREFAS EM SEGUNDO PLANO: o CLI anuncia o conjunto vivo inteiro a cada mudança
        // (system/background_tasks_changed, semântica de SUBSTITUIR).
        const tasks = text.startsWith("bg-off") ? [] : [{ task_id: "b1", task_type: "local_bash", description: "Aguarda o deploy" }];
        yield { type: "system", subtype: "background_tasks_changed", tasks, session_id: SESSION, uuid: "u-" + text };
        if (text === "bg-die") throw new Error("CLI process exited with code 1");
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        if (text === "bg-off-die") throw new Error("CLI process exited with code 1");
        continue;
      }
      if (text === "quota") {
        // A CONTA SEM LIMITE DE USO (CLI 0.3.300; o binário descreve api_error_params.rate_limit_info como "which and
        // when it resets"): mensagem SINTÉTICA com error: "rate_limit", e o turno fecha com erro.
        yield { type: "assistant", uuid: "a-quota", parent_tool_use_id: null, session_id: SESSION, error: "rate_limit",
          api_error_params: { rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1795119000 } },
          message: { content: [{ type: "text", text: "You've hit your session limit · resets 8:10pm (UTC)" }] } };
        yield { type: "result", subtype: "success", is_error: true, session_id: SESSION, result: "You've hit your session limit · resets 8:10pm (UTC)" };
        continue;
      }
      if (text === "authfail") {
        // O LOGIN DA CONTA MORREU (formas do CLI 0.3.300, lidas no binário): a renovação do OAuth falha e
        // o CLI responde com uma mensagem SINTÉTICA marcada error: "authentication_failed", e fecha o turno com erro.
        yield { type: "assistant", uuid: "a-auth", parent_tool_use_id: null, session_id: SESSION, error: "authentication_failed",
          message: { content: [{ type: "text", text: "Failed to authenticate: OAuth session expired and could not be refreshed" }] } };
        yield { type: "result", subtype: "success", is_error: true, session_id: SESSION, result: "Failed to authenticate: OAuth session expired and could not be refreshed" };
        continue;
      }
      if (text === "authfail-sub") {
        yield { type: "assistant", uuid: "a-auth-sub", parent_tool_use_id: "task-sub", session_id: SESSION, error: "authentication_failed",
          message: { content: [{ type: "text", text: "Failed to authenticate: OAuth session expired and could not be refreshed" }] } };
        yield { type: "result", subtype: "success", is_error: true, session_id: SESSION, result: "Failed to authenticate" };
        continue;
      }
      if (text === "org-disabled-sub") {
        yield { type: "assistant", uuid: "a-org-sub", parent_tool_use_id: "task-sub", session_id: SESSION, error: "oauth_org_not_allowed",
          message: { content: [{ type: "text", text: ORG_DISABLED_TEXT }] } };
        yield { type: "result", subtype: "success", is_error: true, session_id: SESSION, result: ORG_DISABLED_TEXT };
        continue;
      }
      if (text === "org-disabled") {
        yield { type: "assistant", uuid: "a-org", parent_tool_use_id: null, session_id: SESSION, error: "oauth_org_not_allowed",
          message: { content: [{ type: "text", text: ORG_DISABLED_TEXT }] } };
        yield { type: "result", subtype: "success", is_error: true, session_id: SESSION, result: ORG_DISABLED_TEXT };
        continue;
      }
      if (text === "wake-die") {
        // O TURNO QUE O CLI ABRE SOZINHO: o turno da pessoa fecha, uma tarefa em segundo plano
        // termina e o CLI acorda o modelo sem mensagem nenhuma — e o processo cai no meio desse turno.
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        yield { type: "assistant", uuid: "a-wake", parent_tool_use_id: null, session_id: SESSION, message: { content: [{ type: "text", text: "acordei" }] } };
        throw new Error("CLI process exited with code 1");
      }
      if (text === "subslow") {
        // O CASO DO CARD e9146043 (29/10): um subagente em PRIMEIRO PLANO rodando — a chamada Agent
        // aberta, o turno parado nela — quando a inteligência é trocada. O gate é o mesmo do "slow".
        yield { type: "assistant", uuid: "a-subslow", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_use", id: "task-fg", name: "Agent", input: { description: "Implement Task 1", subagent_type: "general-purpose" } },
        ] } };
        mark("subslow:running");
        while (!existsSync(join(options.cwd, "release-slow"))) await sleep(20);
        yield { type: "user", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_result", tool_use_id: "task-fg", content: "Task 1 pronta" },
        ] } };
        yield { type: "assistant", uuid: "a-subslow-end", parent_tool_use_id: null, session_id: SESSION, message: { content: [{ type: "text", text: "etapa 1 aprovada" }] } };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        continue;
      }
      if (text === "sub") {
        // UM SUBAGENTE (Agent/Task) TRABALHANDO: o CLI repassa o stream e as mensagens dele com
        // parent_tool_use_id = o id da chamada que o disparou. A ÚLTIMA mensagem antes do result é
        // dele (uuid de sidechain) — o ponto de volta de um rebobinar não pode ser ela.
        yield { type: "assistant", uuid: "a-sub", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_use", id: "task1", name: "Agent", input: { description: "explora", subagent_type: "Explore" } },
        ] } };
        yield { type: "stream_event", parent_tool_use_id: "task1", session_id: SESSION, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "SUBTHINK" } } };
        yield { type: "stream_event", parent_tool_use_id: "task1", session_id: SESSION, event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBDELTA" } } };
        yield { type: "assistant", uuid: "a-sub-child", parent_tool_use_id: "task1", session_id: SESSION, message: { content: [
          { type: "thinking", thinking: "SUBTHINKBLOCK" },
          { type: "text", text: "achei o arquivo" },
          { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/sdkChat.ts" } },
        ] } };
        yield { type: "stream_event", parent_tool_use_id: null, session_id: SESSION, event: { type: "content_block_delta", delta: { type: "text_delta", text: "MAINDELTA" } } };
        yield { type: "system", subtype: "background_tasks_changed", parent_tool_use_id: "task1", tasks: [], session_id: SESSION, uuid: "u-sub" };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        continue;
      }
      if (text === "/forky 7") {
        // external: CLI 2.1.300 (SDK 0.3.300), measured 2026-12-11: a forked slash command's messages arrive after its task_notification, with parent_tool_use_id "forked-command-<name>".
        yield { type: "system", subtype: "task_started", task_id: "a09fbdb6c48e2a951", description: "/forky", subagent_type: "general-purpose", task_type: "local_agent", skip_transcript: true, ambient: true, session_id: SESSION };
        yield { type: "system", subtype: "task_notification", task_id: "a09fbdb6c48e2a951", status: "completed", summary: "/forky", skip_transcript: true, ambient: true, session_id: SESSION };
        yield { type: "assistant", uuid: "a-fork-child", parent_tool_use_id: "forked-command-forky", session_id: SESSION, message: { content: [
          { type: "tool_use", id: "toolu_fork1", name: "Bash", input: { command: "echo hi" } },
        ] } };
        yield { type: "user", parent_tool_use_id: "forked-command-forky", session_id: SESSION, message: { content: [
          { type: "tool_result", tool_use_id: "toolu_fork1", content: "hi" },
        ] } };
        yield { type: "assistant", uuid: "a-fork-main", parent_tool_use_id: null, session_id: SESSION, message: { content: [{ type: "text", text: "done 7" }] } };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        continue;
      }
      if (text === "/forky stopped" || text === "/forky cut") {
        yield { type: "system", subtype: "task_started", task_id: "a5c0ffee5c0ffee51", description: "/forky", subagent_type: "general-purpose", task_type: "local_agent", skip_transcript: true, ambient: true, session_id: SESSION };
        yield { type: "system", subtype: "task_notification", task_id: "a5c0ffee5c0ffee51", status: "stopped", summary: "/forky", skip_transcript: true, ambient: true, session_id: SESSION };
        if (text === "/forky cut") {
          yield { type: "assistant", uuid: "a-cut-child", parent_tool_use_id: "forked-command-forky", session_id: SESSION, message: { content: [
            { type: "tool_use", id: "toolu_cut1", name: "Read", input: { file_path: "/w/a.ts" } },
          ] } };
          throw new Error("CLI process exited with code 1");
        }
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        continue;
      }
      if (text === "toolgen") {
        // UM WRITE GRANDE SENDO GERADO (formas do SDK 0.3.246, includePartialMessages): o bloco
        // tool_use abre, o input escorre em input_json_delta, e o turno PARA no gate — o tempo em
        // que o modelo ainda está escrevendo o arquivo. Um subagente faz o mesmo ao lado.
        const ev = (event, parent = null) => ({ type: "stream_event", parent_tool_use_id: parent, session_id: SESSION, event });
        yield ev({ type: "message_start", message: {} });
        yield ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Write", input: {} } });
        yield ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "sub_1", name: "Write", input: {} } }, "task9");
        yield ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file_path": "/w/sub.ts"' } }, "task9");
        yield ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file_path": "/w/sdkChat.ts", "content": "' } });
        yield ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "x".repeat(4000) } });
        mark("toolgen:generating");
        while (!existsSync(join(options.cwd, "release-tool"))) await sleep(20);
        yield ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"}' } });
        yield ev({ type: "content_block_stop", index: 1 });
        yield { type: "assistant", uuid: "a-toolgen", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: "/w/sdkChat.ts", content: "x".repeat(4000) } },
        ] } };
        yield { type: "tool_progress", tool_use_id: "toolu_1", tool_name: "Write", parent_tool_use_id: null, elapsed_time_seconds: 3, uuid: "u-tp1", session_id: SESSION };
        yield { type: "tool_progress", tool_use_id: "sub_1", tool_name: "Write", parent_tool_use_id: "task9", elapsed_time_seconds: 5, uuid: "u-tp2", session_id: SESSION };
        yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
        continue;
      }
      if (text === "hangtool") {
        // UMA FERRAMENTA PRESA (o vibehub_deliver de 24 min): o CLI só lê a próxima mensagem quando
        // ela devolve — este laço nem puxa o prompt seguinte antes disso, como o CLI de verdade
        // (medido no SDK, 2026-10-20). Só um interrupt a solta, com o "rejected" que o CLI escreve.
        const stop = interrupted();
        yield { type: "assistant", uuid: "a-hang", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_use", id: "toolu_hang", name: "mcp__vibehub__vibehub_deliver", input: {} },
        ] } };
        mark("hangtool:running");
        await stop;
        yield { type: "user", parent_tool_use_id: null, session_id: SESSION, message: { content: [
          { type: "tool_result", tool_use_id: "toolu_hang", is_error: true, content: "The user doesn't want to proceed with this tool use." },
        ] } };
        yield { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", session_id: SESSION };
        continue;
      }
      if (text.includes("slow")) {
        mark("slow:running");
        while (!existsSync(join(options.cwd, "release-slow"))) await sleep(20);
      }
      yield { type: "assistant", uuid: "a-" + text, message: { content: [{ type: "text", text: "reply:" + text }] } };
      yield { type: "result", subtype: "success", session_id: SESSION, result: "ok" };
    }
  }
  const handle = run();
  handle.interrupt = () => { mark("interrupt"); onInterrupt(); return interruptAnswer; };
  handle.supportedCommands = async () => [];
  // "init-gate": a CLI that has not finished starting until "release-init" exists.
  handle.initializationResult = async () => {
    if (existsSync(join(options.cwd, "init-gate"))) {
      mark("init:waiting");
      while (!existsSync(join(options.cwd, "release-init"))) await sleep(20);
      mark("init:answered");
    }
    return {};
  };
  // The level in the flag layer: undefined = none; null = cleared, and the real CLI falls to the
  // MODEL's default. "flags-fail" in the sandbox is the session refusing the switch; "flags-hang", a
  // control request written into a CLI that is not listening (it never answers); "flags-gate-once",
  // the first write that sees it answers only once "release-flags" exists (a slow CLI).
  let flagEffort;
  handle.applyFlagSettings = async (settings) => {
    mark("flags:" + JSON.stringify(settings));
    const once = join(options.cwd, "flags-gate-once");
    if (existsSync(once)) {
      rmSync(once);
      mark("flags-gate:waiting");
      while (!existsSync(join(options.cwd, "release-flags"))) await sleep(20);
    }
    if (existsSync(join(options.cwd, "flags-fail"))) throw new Error("control request failed");
    if (existsSync(join(options.cwd, "flags-hang"))) return new Promise(() => {});
    if ("effortLevel" in settings) flagEffort = settings.effortLevel;
  };
  // O nível que a CONTA define (o effortLevel dos settings) vem de um arquivo no sandbox; sem ele, o
  // padrão do modelo ("medium", como o CLI de verdade para o Opus). \`applied\` is what the real CLI
  // says the next call uses: the flag, else --effort, else the settings, else the model's default.
  // "settings-hang": the read never answers. "settings-gate": it waits for "release-settings";
  // "settings-gate-once": only the first read that sees it waits.
  handle.getSettings = async () => {
    if (existsSync(join(options.cwd, "settings-hang"))) return new Promise(() => {});
    const once = join(options.cwd, "settings-gate-once");
    const gatedOnce = existsSync(once);
    if (gatedOnce) rmSync(once);
    if (gatedOnce || existsSync(join(options.cwd, "settings-gate"))) {
      mark("settings:waiting");
      while (!existsSync(join(options.cwd, "release-settings"))) await sleep(20);
      mark("settings:answered");
    }
    const file = join(options.cwd, "account-effort");
    const own = existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
    const applied = flagEffort === undefined ? (options.effort ?? own ?? "medium") : (flagEffort ?? "medium");
    return { applied: { effort: applied }, effective: own ? { effortLevel: own } : {} };
  };
  // O /context: "nocontext" simula um SDK que falha na consulta (o medidor só não anda).
  let contextReads = 0;
  handle.getContextUsage = async (opts) => {
    contextReads++;
    mark("context:" + JSON.stringify(opts ?? null));
    if (existsSync(join(options.cwd, "context-fail"))) throw new Error("control request failed");
    if (existsSync(join(options.cwd, "context-hang"))) return new Promise(() => {});
    return { totalTokens: 1000 * contextReads, maxTokens: 167000, rawMaxTokens: 200000, percentage: contextReads * 0.5, model: "claude-opus-5-5", categories: [] };
  };
  return handle;
}
`;

type DriverEvent = { type: string } & Record<string, unknown>;

/**
 * Every wait below is for something the processes SAY, never for time to pass. The timeout is only
 * a ceiling for a hang: generous, because a loaded CI is slow, and nothing proves anything by
 * landing inside it.
 */
const CEILING_MS = 15_000;

interface RunningDriver {
  events: DriverEvent[];
  send(control: Record<string, unknown>): void;
  /** Resolves with the first event (from `from` on) that matches; rejects after {@link CEILING_MS}. */
  waitFor(match: (e: DriverEvent) => boolean, from?: number): Promise<DriverEvent>;
  /** Resolves once the fake SDK has printed `fake:<name>` (see FAKE_SDK). */
  waitMark(name: string): Promise<void>;
  /** Every `fake:` mark so far, in order. */
  marks: string[];
}

let sandbox = "";
let driverPath = "";
const children: ChildProcessWithoutNullStreams[] = [];

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "vibehub-sdk-driver-"));
  driverPath = join(sandbox, "sdk-driver.mjs");
  await copyFile(fileURLToPath(new URL("./sdk-driver.mjs", import.meta.url)), driverPath);
  const pkg = join(sandbox, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", type: "module", exports: "./index.mjs" }));
  await writeFile(join(pkg, "index.mjs"), FAKE_SDK);
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await rm(join(sandbox, "release-slow"), { force: true });
  await rm(join(sandbox, "release-tool"), { force: true });
  await rm(join(sandbox, "release-btw"), { force: true });
  await rm(join(sandbox, "account-effort"), { force: true });
  await rm(join(sandbox, "flags-fail"), { force: true });
  for (const gate of [
    "flags-hang", "flags-gate-once", "release-flags", "init-gate", "release-init",
    "settings-hang", "settings-gate", "settings-gate-once", "release-settings",
  ]) await rm(join(sandbox, gate), { force: true });
  await rm(join(sandbox, "context-fail"), { force: true });
  await rm(join(sandbox, "context-hang"), { force: true });
});

afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

/** Opens the gate the fake SDK's "slow" turn is parked on. */
async function releaseSlowTurn(): Promise<void> {
  await writeFile(join(sandbox, "release-slow"), "");
}

/**
 * The marks starting with `prefix`, once there are `count` of them. The marks (stderr) and the events
 * (stdout) are separate pipes: a mark the fake wrote BEFORE an event can still reach the test after it.
 */
async function marksOnceThere(driver: RunningDriver, prefix: string, count: number): Promise<string[]> {
  for (;;) {
    const found = driver.marks.filter((m) => m.startsWith(prefix));
    if (found.length >= count) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A line-fed list that can be waited on: `wait` resolves with the first item (from `from` on) that matches. */
function waitableLines<T>(stream: NodeJS.ReadableStream, parse: (line: string) => T | null) {
  const items: T[] = [];
  const listeners = new Set<() => void>();
  createInterface({ input: stream }).on("line", (line) => {
    const item = parse(line);
    if (item === null) return;
    items.push(item);
    for (const notify of [...listeners]) notify();
  });
  const wait = (match: (item: T) => boolean, from: number, describeMiss: () => string): Promise<T> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const hit = items.slice(from).find(match);
        if (hit === undefined) return;
        listeners.delete(check);
        clearTimeout(timer);
        resolve(hit);
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`nothing matched within ${CEILING_MS}ms; ${describeMiss()}`));
      }, CEILING_MS);
      listeners.add(check);
      check();
    });
  return { items, wait };
}

function startDriver(extraArgs: string[] = [], cwd = sandbox, configDir = sandbox): RunningDriver {
  // CLAUDE_CONFIG_DIR with no `projects/`: the disk has no fork point, the memory one decides.
  const child = spawn(process.execPath, [driverPath, "--cwd", cwd, ...extraArgs], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const events = waitableLines(child.stdout, (line) => JSON.parse(line) as DriverEvent);
  // stderr also carries the driver's own trace: only the fake SDK's `fake:` lines are marks.
  const marks = waitableLines(child.stderr, (line) => (line.startsWith("fake:") ? line.slice("fake:".length) : null));
  return {
    events: events.items,
    send: (control) => { child.stdin.write(JSON.stringify(control) + "\n"); },
    waitFor: (match, from = 0) =>
      events.wait(match, from, () => `got: ${events.items.map((e) => e.type).join(", ")}`),
    waitMark: async (name) => {
      await marks.wait((mark) => mark === name, 0, () => `marks: ${marks.items.join(", ")}`);
    },
    marks: marks.items,
  };
}

/** startDriver with extra environment for the driver process (its timeouts are read at boot). */
function startDriverWithEnv(env: Record<string, string>, extraArgs: string[] = []): RunningDriver {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return startDriver(extraArgs);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Boots a driver and finishes one ordinary turn — the memory fork point a rewind needs. */
async function driverAfterOneTurn(): Promise<RunningDriver> {
  const driver = startDriver();
  await driver.waitFor((e) => e.type === "ready");
  driver.send({ type: "user", text: "hello" });
  await driver.waitFor((e) => e.type === "result");
  return driver;
}

/**
 * THE MESSAGE THAT NEVER ARRIVED (production, 2026-10-19): the turn died before the CLI wrote it, the
 * person edits, and the model received "[correção do usuário — desconsidere a mensagem anterior…]" about
 * a message it never read. With the transcript saying it is not on the live branch, the edit IS the
 * message: clean text, normal turn, no rewind.
 */
describe("sdk-driver.mjs — editar uma mensagem que o modelo nunca leu", () => {
  it("vai o texto LIMPO, como mensagem normal, e o driver diz `not-delivered`", async () => {
    const config = join(sandbox, "profile-not-delivered");
    const projects = join(config, "projects", sandbox.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(projects, { recursive: true });
    const entry = (o: Record<string, unknown>) => JSON.stringify({ isSidechain: false, sessionId: "s", ...o });
    await writeFile(join(projects, "11111111-2222-3333-4444-555555555555.jsonl"), [
      entry({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hello" } }),
      entry({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "oi" }] } }),
    ].join("\n") + "\n");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    const from = driver.events.length;

    driver.send({ type: "edit_user", original: "nunca chegou", text: "certa", fallback: "WRAPPED" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound).toEqual({ type: "rewound", ok: false, reason: "not-delivered" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:certa", from);
    const texts = driver.events.slice(from).filter((e) => e.type === "assistant_text").map((e) => e.text);
    expect(texts).not.toContain("reply:WRAPPED");
  }, 60_000);
});

/**
 * THE RESEND BUG (production, 2026-10-19): the first message died on an authentication error and was
 * resent with the SAME words. Editing the first bubble searched by the words, found the
 * newest copy and rewound to after the first answer — "ficou como se eu tivesse editado a
 * segunda". With `first`, there is nothing to search for: nothing before it stays, the conversation starts over.
 */
/**
 * THE LOGIN THAT ONLY TOOK EFFECT AFTER "REINICIAR" (production, 2026-10-19): the CLI is born with the
 * spawn's environment and stays alive between messages; the person ran `/login` and the chat kept on the revoked token
 * until someone clicked Reiniciar. The driver re-reads the profile before each send and reopens the CLI when
 * the login changed — in the background, in the same session.
 */
describe("sdk-driver.mjs — um login novo vale na próxima mensagem, sem Reiniciar", () => {
  const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r-1", expiresAt: 1 } });
  const authMarks = (driver: RunningDriver): string[] => driver.marks.filter((m) => m.startsWith("auth:"));

  async function profileWithToken(name: string): Promise<string> {
    const config = join(sandbox, name);
    await mkdir(config, { recursive: true });
    await writeFile(join(config, ".oauth-token"), "sk-revogado");
    const old = Date.now() / 1000 - 86_400;
    await utimes(join(config, ".oauth-token"), old, old);
    return config;
  }

  it("um /login feito com o driver de pé: a mensagem seguinte sobe um CLI novo, já no login", async () => {
    const config = await profileWithToken("profile-relogin");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    expect(authMarks(driver).at(-1)).toBe("auth:sk-revogado");
    const before = authMarks(driver).length;

    await writeFile(join(config, ".credentials.json"), LOGIN); // the /login, now
    const from = driver.events.length;
    driver.send({ type: "user", text: "de novo" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:de novo", from);
    expect(authMarks(driver).length).toBe(before + 1);
    expect(authMarks(driver).at(-1)).toBe("auth:login");
    // In the same conversation: the new CLI resumes the session, it does not open another.
    expect(driver.events.slice(from).some((e) => e.type === "error")).toBe(false);
  }, 60_000);

  /**
   * THE LOGIN THAT DIED UNDER A BACKGROUND TASK (production, 2026-11-17): the card had reviewers running in the
   * background when the account's OAuth stopped renewing. The person logged in again and the chat kept answering
   * "OAuth session expired" — the reopen is skipped while a background task lives, to not kill it. But a CLI whose
   * login is dead cannot carry that task anywhere: it has nothing left to protect.
   */
  it.each([
    ["o login do CLI morreu", "authfail", "profile-relogin-bg"],
    ["a organização da conta desativou o acesso por assinatura", "org-disabled", "profile-relogin-bg-org"],
  ])("%s com uma tarefa em segundo plano viva: o /login novo ainda vale na mensagem seguinte", async (_case, refusalText, profile) => {
    const config = await profileWithToken(profile);
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg" });
    await driver.waitFor((e) => e.type === "result");
    driver.send({ type: "user", text: refusalText });
    await driver.waitFor((e) => e.type === "result" && e.isError === true);
    const before = authMarks(driver).length;

    await writeFile(join(config, ".credentials.json"), LOGIN); // the /login, now
    const from = driver.events.length;
    driver.send({ type: "user", text: "de novo" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:de novo", from);
    expect(authMarks(driver).length).toBe(before + 1);
    expect(authMarks(driver).at(-1)).toBe("auth:login");
  }, 60_000);

  it("a recusa por limite de uso sai como usage_limited, com o horário de volta, antes do result", async () => {
    const config = await profileWithToken("profile-usage-limited");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "quota" });
    await driver.waitFor((e) => e.type === "result");
    const types = driver.events.map((e) => e.type);
    expect(driver.events.filter((e) => e.type === "usage_limited")).toEqual([
      { type: "usage_limited", rateLimit: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1795119000 } },
    ]);
    expect(types.indexOf("usage_limited")).toBeLessThan(types.indexOf("result"));
  }, 60_000);

  it("o login que morreu é DITO à tela (login_failed), antes do result do turno — e só ele", async () => {
    const config = await profileWithToken("profile-login-failed");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    expect(driver.events.some((e) => e.type === "login_failed")).toBe(false);

    const from = driver.events.length;
    driver.send({ type: "user", text: "authfail" });
    await driver.waitFor((e) => e.type === "result", from);
    const types = driver.events.slice(from).map((e) => e.type);
    expect(types.filter((t) => t === "login_failed")).toHaveLength(1);
    expect(types.indexOf("login_failed")).toBeLessThan(types.indexOf("result"));
  }, 60_000);

  it("a organização que desativou o acesso por assinatura é DITA à tela (subscription_disabled), antes do result, e não vira login caído", async () => {
    const config = await profileWithToken("profile-org-disabled");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "org-disabled" });
    await driver.waitFor((e) => e.type === "result");
    const types = driver.events.map((e) => e.type);
    expect(types.filter((t) => t === "subscription_disabled")).toHaveLength(1);
    expect(types.indexOf("subscription_disabled")).toBeLessThan(types.indexOf("result"));
    expect(types).not.toContain("login_failed");
  }, 60_000);

  it.each([
    { scenario: "authfail-sub", type: "login_failed" },
    { scenario: "org-disabled-sub", type: "subscription_disabled" },
  ])("a perda de acesso recusada a um ajudante sai como $type marcada com o ajudante; a do agente principal sai sem marca", async ({ scenario, type }) => {
    const config = await profileWithToken(`profile-${scenario}`);
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: scenario });
    await driver.waitFor((e) => e.type === "result");
    expect(driver.events.filter((e) => e.type === type)).toEqual([{ type, parentToolUseId: "task-sub" }]);

    const from = driver.events.length;
    driver.send({ type: "user", text: type === "login_failed" ? "authfail" : "org-disabled" });
    await driver.waitFor((e) => e.type === "result", from);
    expect(driver.events.slice(from).filter((e) => e.type === type)).toEqual([{ type }]);
  }, 60_000);

  it("login mudou com uma tarefa em segundo plano viva e o login do CLI SÃO: a tarefa segue (o CLI não é reaberto)", async () => {
    const config = await profileWithToken("profile-relogin-bg-ok");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg" });
    await driver.waitFor((e) => e.type === "result");
    const before = authMarks(driver).length;

    await writeFile(join(config, ".credentials.json"), LOGIN);
    const from = driver.events.length;
    driver.send({ type: "user", text: "de novo" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:de novo", from);
    expect(authMarks(driver).length).toBe(before);
  }, 60_000);

  it("nada mudou no perfil: o mesmo CLI segue, sem reabrir", async () => {
    const config = await profileWithToken("profile-same");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    const before = authMarks(driver).length;
    const from = driver.events.length;
    driver.send({ type: "user", text: "de novo" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:de novo", from);
    expect(authMarks(driver).length).toBe(before);
  }, 60_000);
});

describe("sdk-driver.mjs — editar a PRIMEIRA mensagem com uma cópia igual mais abaixo", () => {
  async function driverOnDuplicates(name: string) {
    const config = join(sandbox, name);
    const projects = join(config, "projects", sandbox.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(projects, { recursive: true });
    const entry = (o: Record<string, unknown>) => JSON.stringify({ isSidechain: false, sessionId: "s", ...o });
    await writeFile(join(projects, "11111111-2222-3333-4444-555555555555.jsonl"), [
      entry({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "dup" } }),
      entry({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "erro" }] } }),
      entry({ type: "user", uuid: "u2", parentUuid: "a1", message: { role: "user", content: "dup" } }),
      entry({ type: "assistant", uuid: "a2", parentUuid: "u2", message: { role: "assistant", content: [{ type: "text", text: "erro" }] } }),
    ].join("\n") + "\n");
    const driver = startDriver([], sandbox, config);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    return driver;
  }

  it("com `first`, recomeça a conversa (rewound ok SEM uuid) em vez de voltar para a segunda cópia", async () => {
    const driver = await driverOnDuplicates("profile-first-dup");
    const from = driver.events.length;
    driver.send({ type: "edit_user", original: "dup", text: "nova", fallback: "WRAPPED", first: true });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound).toEqual({ type: "rewound", ok: true, originalText: "dup" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:nova", from);
  }, 60_000);

  it("sem `first`, as palavras continuam achando a cópia mais nova (a regra de sempre, inalterada)", async () => {
    const driver = await driverOnDuplicates("profile-not-first-dup");
    const from = driver.events.length;
    driver.send({ type: "edit_user", original: "dup", text: "nova", fallback: "WRAPPED" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound).toEqual({ type: "rewound", ok: true, uuid: "a1", originalText: "dup" });
  }, 60_000);
});

describe("sdk-driver.mjs — o stream que não soltou não manda mais em nada", () => {
  it("depois do teardown desistir, o stream velho só é drenado: nada de texto, de result nem de turno fechado no stream novo", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "stubborn" });
    await driver.waitMark("stubborn:running");
    driver.send({ type: "edit_user", original: "stubborn", text: "fixed slow", fallback: "fallback slow" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound.ok).toBe(true);
    // The new stream's turn is running (parked on the gate) and the old one has spoken and been
    // drained. A message now JOINS that turn — unless the stale result closed it behind the new
    // stream's back.
    await driver.waitMark("slow:running");
    await driver.waitMark("stubborn:drained");
    driver.send({ type: "user", text: "extra" });
    await driver.waitFor((e) => e.type === "turn_absorbed", from);
    await releaseSlowTurn();
    // stdout is one ordered pipe: a STALE text the driver let through would sit before this reply.
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:extra", from);

    const after = driver.events.slice(from);
    expect(after.filter((e) => e.type === "assistant_text").map((e) => e.text)).not.toContain("STALE");
    // The abandoned turn still owes the manager ONE result — paid when the teardown gave up, as an
    // abort, BEFORE the rewind: the manager counts turns by results, and a debt never paid leaves
    // the driver "busy" forever (no idle stop, the in-flight marker never cleared).
    const rewoundAt = after.findIndex((e) => e.type === "rewound");
    const owed = after.slice(0, rewoundAt).filter((e) => e.type === "result");
    expect(owed).toEqual([{ type: "result", subtype: "aborted", isError: false, sessionId: "11111111-2222-3333-4444-555555555555" }]);
  }, 60_000);
});

describe("sdk-driver.mjs — editar com um turno parado não espera minutos", () => {
  it("o rebobinar NEGA a permissão pendente antes de interromper — o CLI preso no hook não responde ao interrupt", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "perm" });
    await driver.waitFor((e) => e.type === "permission_request", from);
    driver.send({ type: "edit_user", original: "perm", text: "fixed", fallback: "fallback" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound.ok).toBe(true);
    // ORDER, not a stopwatch: the card was denied (not timed out) BEFORE the rewind — so the hook
    // returned and the CLI could answer the interrupt. Without the denial the rewind still lands,
    // but only after the teardown gives up on the interrupt, with the card left pending behind it
    // (and the 5-minute permission timeout is what would have released it).
    const after = driver.events.slice(from);
    const deniedAt = after.findIndex((e) => e.type === "permission" && e.decision === "deny");
    expect(deniedAt).toBeGreaterThanOrEqual(0);
    expect(deniedAt).toBeLessThan(after.findIndex((e) => e.type === "rewound"));
    expect(after[deniedAt]?.timedOut).toBe(false);
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:fixed", from);
  }, 60_000);

  it("um interrupt que nunca responde não segura o rebobinar (nem a fila de mensagens atrás dele)", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "deaf" });
    await driver.waitMark("deaf:running");
    driver.send({ type: "edit_user", original: "deaf", text: "fixed", fallback: "fallback" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound.ok).toBe(true);
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:fixed", from);
  }, 60_000);
});

describe("sdk-driver.mjs — enviar agora", () => {
  it("com uma ferramenta presa, interrompe e o modelo responde à mensagem num turno próprio", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "hangtool" });
    await driver.waitMark("hangtool:running");
    await driver.waitFor((e) => e.type === "tool_use" && e.id === "toolu_hang", from);
    driver.send({ type: "user", text: "urgent", now: true });
    const reply = await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:urgent", from);
    await driver.waitFor((e) => e.type === "result", driver.events.indexOf(reply));
    const after = driver.events.slice(from);
    // A turn of its own: two results (the interrupted one and the message's), no `turn_absorbed` —
    // the manager counts the send's +1 and closes on the two results, no eternal spinner nor early close.
    expect(after.filter((e) => e.type === "turn_absorbed")).toHaveLength(0);
    expect(after.filter((e) => e.type === "result")).toHaveLength(2);
    expect(after.find((e) => e.type === "result")?.isError).toBe(false); // interrupted is not a failure
    await driver.waitMark("interrupt");
  }, 60_000);

  it("sem `now`, a mensagem continua esperando a ferramenta (nada é interrompido)", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "hangtool" });
    await driver.waitMark("hangtool:running");
    driver.send({ type: "user", text: "later" });
    await driver.waitFor((e) => e.type === "turn_absorbed", from);
    expect(driver.marks).not.toContain("interrupt");
  }, 60_000);

  it("com o modelo escrevendo (sem ferramenta rodando), `now` dobra no turno e não interrompe", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "user", text: "fold", now: true });
    await driver.waitFor((e) => e.type === "turn_absorbed", from);
    expect(driver.marks).not.toContain("interrupt");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:fold", from);
  }, 60_000);

  it("comando de barra com `now` interrompe mesmo sem ferramenta rodando: no meio do turno o CLI só o guardaria", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "user", text: "/compact", now: true });
    await driver.waitMark("interrupt");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "compaction" && e.phase === "done", from);
    expect(driver.events.slice(from).filter((e) => e.type === "turn_absorbed")).toHaveLength(0);
  }, 60_000);

  it.each([
    { text: "/simplify", heldCommand: true },
    { text: "Rode o code review desta branch", heldCommand: undefined },
  ])("mensagem encaixada no turno diz se é comando que o CLI guarda: $text", async ({ text, heldCommand }) => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "user", text });
    expect((await driver.waitFor((e) => e.type === "turn_absorbed", from)).heldCommand).toBe(heldCommand);
  }, 60_000);

  it("mensagem que começa com um caminho de arquivo não é comando: `now` dobra no turno e não interrompe", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "user", text: "/work/a.png olha isso", now: true });
    await driver.waitFor((e) => e.type === "turn_absorbed", from);
    expect(driver.marks).not.toContain("interrupt");
  }, 60_000);

  it("a ferramenta que DEVOLVEU deixa de contar: `now` depois disso não interrompe", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "hangtool" });
    await driver.waitMark("hangtool:running");
    driver.send({ type: "interrupt" });
    await driver.waitFor((e) => e.type === "result", from);
    await driver.waitMark("interrupt");
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "user", text: "fold", now: true });
    await driver.waitFor((e) => e.type === "turn_absorbed", from);
    expect(driver.marks.filter((m) => m === "interrupt")).toHaveLength(1);
  }, 60_000);
});

describe("sdk-driver.mjs — tarefas em segundo plano", () => {
  it("repassa o conjunto VIVO de tarefas em segundo plano que o CLI anuncia, inclusive quando ele esvazia", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg" });
    const on = await driver.waitFor((e) => e.type === "background_tasks");
    expect(on.tasks).toEqual([{ id: "b1", type: "local_bash", description: "Aguarda o deploy" }]);
    const from = driver.events.length;
    driver.send({ type: "user", text: "bg-off" });
    const off = await driver.waitFor((e) => e.type === "background_tasks", from);
    expect(off.tasks).toEqual([]);
  });

  it("o teardown que DESISTE de um stream dono das tarefas zera o conjunto: o [] dele é só drenado, e ele pode nunca morrer", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "bgstubborn" });
    await driver.waitMark("bgstubborn:running");
    driver.send({ type: "edit_user", original: "bgstubborn", text: "fixed", fallback: "fallback" });
    await driver.waitMark("bgstubborn:cleared");
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:fixed", from);
    const sets = driver.events.slice(from).filter((e) => e.type === "background_tasks");
    expect(sets.at(-1)?.tasks).toEqual([]);
  }, 60_000);

  it("quando o processo do CLI morre, as tarefas morrem com ele: o conjunto volta vazio", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg-die" });
    await driver.waitFor((e) => e.type === "background_tasks" && Array.isArray(e.tasks) && e.tasks.length === 1);
    const off = await driver.waitFor((e) => e.type === "background_tasks" && Array.isArray(e.tasks) && e.tasks.length === 0);
    expect(off).toEqual({ type: "background_tasks", tasks: [], processEnded: true });
  });

  it("o processo do CLI que morre logo depois de a tarefa terminar também avisa que morreu", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg" });
    await driver.waitFor((e) => e.type === "result");
    driver.send({ type: "user", text: "bg-off-die" });
    const end = await driver.waitFor((e) => e.type === "background_tasks" && e.processEnded === true);
    expect(end.tasks).toEqual([]);
  });
});

describe("sdk-driver.mjs — o turno que o CLI abre sozinho", () => {
  // Production, 2026-10-20: after a post-deploy resume the CLI went on in a turn nobody
  // sent (the background task finished). The driver did not know about that turn: if the stream dropped
  // in the middle of it, no `result` closed it — and the manager saw the card "trabalhando" forever.
  it("o stream que cai no meio do turno autônomo fecha esse turno com o result `aborted` que ele deve", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    const from = driver.events.length;
    driver.send({ type: "user", text: "wake-die" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "acordei", from);
    const owed = await driver.waitFor((e) => e.type === "result" && e.subtype === "aborted", from);
    expect(owed).toEqual({ type: "result", subtype: "aborted", isError: false, sessionId: "11111111-2222-3333-4444-555555555555" });
  });
});

/**
 * THE SUBAGENT IS NOT THE MAIN AGENT. The driver ignored `parent_tool_use_id`: what an Agent/Task
 * did reached the screen as if it were the main agent, and its deltas got mixed into the main agent's
 * streaming line — the AI "seemed lost".
 */
describe("sdk-driver.mjs — subagentes", () => {
  it("marca tool_use e assistant_text de subagente com parentToolUseId e não repassa os deltas dele", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "sub" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);

    const tools = after.filter((e) => e.type === "tool_use");
    expect(tools).toEqual([
      { type: "tool_use", id: "task1", name: "Agent", input: { description: "explora", subagent_type: "Explore" } },
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "/w/sdkChat.ts" }, parentToolUseId: "task1" },
    ]);
    expect(after.filter((e) => e.type === "assistant_text")).toEqual([
      { type: "assistant_text", text: "achei o arquivo", parentToolUseId: "task1" },
    ]);
    // The subagent's deltas do not go out; the main agent's do.
    expect(after.filter((e) => e.type === "assistant_delta").map((e) => e.text)).toEqual(["MAINDELTA"]);
    expect(after.filter((e) => e.type === "thinking_delta" || e.type === "thinking")).toEqual([]);
    // SESSION (system) messages keep passing, even coming from inside the subagent.
    expect(after.some((e) => e.type === "background_tasks")).toBe(true);
  });

  it("o que o ajudante de um comando de barra fez, e que só chega no fim, sai pendurado no id dele", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/forky 7" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);

    expect(after.filter((e) => e.type === "tool_use")).toEqual([
      { type: "tool_use", id: "toolu_fork1", name: "Bash", input: { command: "echo hi" }, parentToolUseId: "a09fbdb6c48e2a951" },
    ]);
    expect(after.find((e) => e.type === "tool_result")).toMatchObject({ id: "toolu_fork1", parentToolUseId: "a09fbdb6c48e2a951" });
    expect(after.filter((e) => e.type === "assistant_text")).toEqual([{ type: "assistant_text", text: "done 7" }]);
  });

  it("o ajudante parado sem nenhuma ação contada não ganha um segundo fim dizendo zero ações", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/forky stopped" });
    await driver.waitFor((e) => e.type === "result", from);

    expect(driver.events.slice(from).filter((e) => e.type === "command_agent")).toEqual([
      { type: "command_agent", agentId: "a5c0ffee5c0ffee51", status: "running", description: "/forky" },
      { type: "command_agent", agentId: "a5c0ffee5c0ffee51", status: "stopped", description: "/forky" },
    ]);
  });

  it("o ajudante de um turno que caiu antes do result sai com o total no fim desse turno e não reaparece no seguinte", async () => {
    const driver = await driverAfterOneTurn();
    const cutFrom = driver.events.length;
    driver.send({ type: "user", text: "/forky cut" });
    await driver.waitFor((e) => e.type === "result" && e.subtype === "aborted", cutFrom);
    const cutTurn = driver.events.slice(cutFrom);
    const countedEnd = cutTurn.findIndex((e) => e.type === "command_agent" && "toolCount" in e);
    expect(cutTurn[countedEnd]).toEqual({ type: "command_agent", agentId: "a5c0ffee5c0ffee51", status: "stopped", description: "/forky", toolCount: 1 });
    expect(countedEnd).toBeLessThan(cutTurn.findIndex((e) => e.type === "result"));
    const nextFrom = driver.events.length;
    driver.send({ type: "user", text: "/forky 7" });
    await driver.waitFor((e) => e.type === "result", nextFrom);

    expect(driver.events.slice(nextFrom).filter((e) => e.type === "command_agent" && e.agentId === "a5c0ffee5c0ffee51")).toEqual([]);
  });

  it("o fim do ajudante de um comando de barra sai de novo antes do fim do turno, com o total de ações que ele fez", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/forky 7" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);

    expect(after.filter((e) => e.type === "command_agent")).toEqual([
      { type: "command_agent", agentId: "a09fbdb6c48e2a951", status: "running", description: "/forky" },
      { type: "command_agent", agentId: "a09fbdb6c48e2a951", status: "completed", description: "/forky" },
      { type: "command_agent", agentId: "a09fbdb6c48e2a951", status: "completed", description: "/forky", toolCount: 1 },
    ]);
    const countedEnd = after.findIndex((e) => e.type === "command_agent" && "toolCount" in e);
    expect(countedEnd).toBeGreaterThan(after.findIndex((e) => e.type === "tool_use"));
    expect(countedEnd).toBeLessThan(after.findIndex((e) => e.type === "result"));
  });

  it("o ponto de volta de um rebobinar é a última mensagem do PRINCIPAL, nunca a de um subagente", async () => {
    const driver = await driverAfterOneTurn();
    const subFrom = driver.events.length;
    driver.send({ type: "user", text: "sub" });
    await driver.waitFor((e) => e.type === "result", subFrom);
    const from = driver.events.length;
    driver.send({ type: "user", text: "next" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:next", from);
    await driver.waitFor((e) => e.type === "result", from);
    driver.send({ type: "edit_user", original: "next", text: "next fixed", fallback: "fallback" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound.ok).toBe(true);
    expect(rewound.uuid).toBe("a-sub");
  }, 30_000);
});

describe("sdk-driver.mjs — pedido de Code Review", () => {
  const reviewDispatch = {
    tool_name: "Agent",
    tool_input: { subagent_type: "general-purpose", description: "Code review · padrões", prompt: "Revise a branch atual" },
  };

  it("a sessão nasce com o perfil code-reviewer registrado, só leitura", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "registered-agents" });
    const [mark] = await marksOnceThere(driver, "agents:", 1);
    const agents = JSON.parse(mark!.slice("agents:".length)) as Record<string, { disallowedTools: string[] }>;
    expect(Object.keys(agents)).toEqual(["code-reviewer"]);
    expect(agents["code-reviewer"]!.disallowedTools).toContain("Edit");
  });

  it.each(["ask-sensitive", "same-as-terminal"])(
    "com o gate %s, o hook recusa a revisão despachada como general-purpose e diz ao modelo para usar o code-reviewer",
    async (gateMode) => {
      const driver = startDriver(["--permission-gate", gateMode]);
      await driver.waitFor((e) => e.type === "ready");
      const from = driver.events.length;
      driver.send({ type: "user", text: "dispatch:" + JSON.stringify(reviewDispatch) });
      const [mark] = await marksOnceThere(driver, "dispatch:", 1);
      const hookAnswer = JSON.parse(mark!.slice("dispatch:".length)) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
      expect(hookAnswer.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(hookAnswer.hookSpecificOutput.permissionDecisionReason).toContain('subagent_type "code-reviewer"');
      const denied = await driver.waitFor((e) => e.type === "permission" && e.decision === "deny", from);
      expect(denied).toMatchObject({ tool: "Agent", sensitive: false });
    },
  );

  it("a revisão despachada no code-reviewer segue sem recusa", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    const toReviewer = { ...reviewDispatch, tool_input: { ...reviewDispatch.tool_input, subagent_type: "code-reviewer" } };
    driver.send({ type: "user", text: "dispatch:" + JSON.stringify(toReviewer) });
    const [mark] = await marksOnceThere(driver, "dispatch:", 1);
    expect(JSON.parse(mark!.slice("dispatch:".length))).toEqual({});
  });
});

/**
 * THE CHAT SILENT ON THE LARGE WRITE. The `tool_use` only went out when the model finished generating the whole
 * input: on a 400-line file, tens of seconds of "Trabalhando…" without a frame. Now the
 * tool's start and the size of the input generated so far go out WHILE the model writes — and only for the
 * main agent, like the text deltas.
 */
describe("sdk-driver.mjs — ferramenta sendo gerada", () => {
  it("anuncia o tool_use e o progresso do input ANTES de o input inteiro chegar, só do principal", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "toolgen" });
    await driver.waitMark("toolgen:generating");
    // The gate holds the rest of the input: what arrived so far went out during generation.
    const started = await driver.waitFor((e) => e.type === "tool_use_start", from);
    expect(started).toEqual({ type: "tool_use_start", id: "toolu_1", name: "Write" });
    const progress = await driver.waitFor((e) => e.type === "tool_input_progress" && e.filePath !== undefined, from);
    expect(progress).toMatchObject({ type: "tool_input_progress", id: "toolu_1", filePath: "/w/sdkChat.ts" });
    expect(progress.bytes).toBeGreaterThan(0);
    expect(driver.events.slice(from).some((e) => e.type === "tool_use")).toBe(false);

    await writeFile(join(sandbox, "release-tool"), "");
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);
    // Nothing from the subagent: neither the start, nor the input progress, nor the tool's clock.
    expect(after.filter((e) => e.type === "tool_use_start").map((e) => e.id)).toEqual(["toolu_1"]);
    expect(after.filter((e) => e.type === "tool_input_progress").every((e) => e.id === "toolu_1")).toBe(true);
    expect(after.filter((e) => e.type === "tool_progress")).toEqual([{ type: "tool_progress", id: "toolu_1", elapsedSeconds: 3 }]);
    // The start comes before the complete tool_use, and no input progress comes after it.
    const full = after.findIndex((e) => e.type === "tool_use");
    expect(after.findIndex((e) => e.type === "tool_use_start")).toBeLessThan(full);
    expect(after.slice(full).some((e) => e.type === "tool_input_progress")).toBe(false);
  }, 30_000);
});

describe("sdk-driver.mjs — /clear", () => {
  it("repassa o reset da conversa e anuncia a sessão NOVA", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/clear" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);
    const reset = after.findIndex((e) => e.type === "conversation_reset");
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(after[reset]!.trigger).toBe("clear");
    // The FIRST `session` after the reset is already the new session's — neither the `new_conversation_id` nor the
    // old `session_id` the reset frame itself carries become the card's session.
    expect(after.slice(reset).find((e) => e.type === "session")?.sessionId).toBe("99999999-2222-3333-4444-555555555555");
  });

  it("depois do /clear, editar uma mensagem de ANTES não rebobina para a conversa apagada", async () => {
    const driver = await driverAfterOneTurn(); // "hello" -> fork point of the old session
    driver.send({ type: "user", text: "/clear" });
    await driver.waitFor((e) => e.type === "conversation_reset");
    await driver.waitFor((e) => e.type === "result" && e.sessionId === "99999999-2222-3333-4444-555555555555");
    const from = driver.events.length;
    driver.send({ type: "edit_user", original: "/clear", text: "/clear de novo", fallback: "fallback" });
    const rewound = await driver.waitFor((e) => e.type === "rewound", from);
    expect(rewound.ok).toBe(false);
  }, 30_000);
});

describe("sdk-driver.mjs — compactação", () => {
  const compactions = (events: Array<Record<string, unknown>>) => events.filter((e) => e.type === "compaction");

  it("o /compact abre a linha UMA vez e fecha com os tokens antes e depois", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/compact" });
    await driver.waitFor((e) => e.type === "result", from);
    expect(compactions(driver.events.slice(from))).toEqual([
      { type: "compaction", phase: "started", trigger: "manual" },
      { type: "compaction", phase: "done", trigger: "manual", preTokens: 180000, postTokens: 22000, durationMs: 14000 },
    ]);
  });

  it("a compactação automática no meio do turno também aparece, e o turno segue", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "autocompact" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);
    expect(compactions(after)).toEqual([
      { type: "compaction", phase: "started", trigger: "auto" },
      { type: "compaction", phase: "done", trigger: "auto", preTokens: 190000 },
    ]);
    expect(after.some((e) => e.type === "assistant_text" && e.text === "segui")).toBe(true);
  });

  it("o CLI que recusa compactar fecha a linha com o motivo dele", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "/compact fail" });
    await driver.waitFor((e) => e.type === "result", from);
    expect(compactions(driver.events.slice(from))).toEqual([
      { type: "compaction", phase: "started", trigger: "manual" },
      { type: "compaction", phase: "failed", error: "Not enough messages to compact." },
    ]);
  });

  it("o turno que fecha sem dizer como a compactação acabou não deixa a barra rodando para sempre", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "compact-cut" });
    await driver.waitFor((e) => e.type === "result", from);
    const after = driver.events.slice(from);
    const failed = after.findIndex((e) => e.type === "compaction" && e.phase === "failed");
    expect(failed).toBeGreaterThanOrEqual(0);
    // Before the result: whoever reads the result already finds the line closed.
    expect(failed).toBeLessThan(after.findIndex((e) => e.type === "result"));
    expect(after[failed]!.error).toBe("interrompida");
  });
});

describe("sdk-driver.mjs — MCPs do dono desligados no card", () => {
  it("a lista de --disallowed-tools chega ao SDK como disallowedTools", async () => {
    const driver = startDriver(["--disallowed-tools", "mcp__erp-multiverso__*,mcp__tech-multi__*"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "oi" });
    await driver.waitMark('disallowed:["mcp__erp-multiverso__*","mcp__tech-multi__*"]');
  }, 60_000);

  it("sem a flag, nenhuma ferramenta é tirada", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "oi" });
    await driver.waitFor((e) => e.type === "result");
    expect(driver.marks.filter((m) => m.startsWith("disallowed:")).every((m) => m === "disallowed:[]")).toBe(true);
  }, 60_000);
});

describe("sdk-driver.mjs — a inteligência do card sobrevive ao ultrathink", () => {
  it("o --effort do card vai para o SDK, e o fim de um turno ultrathink DEVOLVE esse nível, não o padrão", async () => {
    // Measured on the real CLI (SDK 0.3.300, 2026-10-14): --effort low, flag max on top and then
    // flag null left the session at `medium` — the card lost its choice on the first ultrathink.
    const driver = startDriver(["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink" });
    await driver.waitMark("effort:low");
    await driver.waitMark('flags:{"effortLevel":"max"}');
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('flags:{"effortLevel":"low"}');
  }, 60_000);

  it("sem inteligência no card, a devolução continua limpando a chave (o padrão da conta volta)", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink" });
    await driver.waitMark("effort:none");
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('flags:{"effortLevel":null}');
  }, 60_000);

  it("sem inteligência no card e com nível nos settings da CONTA, a devolução volta a ele, não ao padrão do modelo", async () => {
    // The null alone goes to the MODEL's default and ignores the settings (measured on SDK 0.3.300, 29/10):
    // an unpinned card on an account at `high` came out of an ultrathink turn at `medium`.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink" });
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('flags:{"effortLevel":"high"}');
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"high"}',
    ]);
  }, 60_000);
});

/**
 * THE INTELLIGENCE SWITCHED IN THE PILL WITH THE TURN RUNNING (production, 2026-10-27): it waited for a
 * restart that only came at the end of the turn, and the turn went on at the old level. `set_effort` goes into the
 * live session right away — measured on the real CLI (SDK 0.3.300, 2026-10-27): `applyFlagSettings` in the
 * middle of the turn and the following calls of the SAME turn came out stamped with the new level.
 */
describe("sdk-driver.mjs — a inteligência trocada com o turno rodando", () => {
  it("vai para a sessão viva NA HORA, sem esperar o turno acabar", async () => {
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e1", effort: "high" });
    await driver.waitMark('flags:{"effortLevel":"high"}');
    await driver.waitFor((e) => e.type === "effort_ack" && e.id === "e1");
    // Applied with the turn still open: no result so far, no new stream.
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    // With no word in the turn, there is no word level to replace: the screen is told nothing.
    expect(driver.events.some((e) => e.type === "keyword_effort_replaced")).toBe(false);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("sem stream de pé, o PRÓXIMO já nasce no nível novo", async () => {
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "set_effort", id: "e2", effort: "xhigh" });
    driver.send({ type: "user", text: "oi" });
    await driver.waitMark("effort:xhigh");
    await driver.waitFor((e) => e.type === "result");
    // (The boot's `effort:none` is the catalog's throwaway query, which the first message closes.)
    expect(driver.marks.filter((m) => m.startsWith("effort:")).at(-1)).toBe("effort:xhigh");
  }, 60_000);

  it("um subagente em PRIMEIRO PLANO rodando: o nível entra na hora e a chamada dele volta no mesmo turno", async () => {
    // Card e9146043's report (29/10): Extra high chosen with the Agent tool open. What
    // must not happen is the session dropping and the call coming back as "session ended before this call's
    // result was recorded".
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "subslow" });
    await driver.waitMark("subslow:running");
    driver.send({ type: "set_effort", id: "e3", effort: "xhigh" });
    await driver.waitMark('flags:{"effortLevel":"xhigh"}');
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    await releaseSlowTurn();
    const back = await driver.waitFor((e) => e.type === "tool_result" && e.id === "task-fg");
    expect(back.isError ?? false).toBe(false);
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "etapa 1 aprovada");
    await driver.waitFor((e) => e.type === "result");
    // A single stream (the conversation's) besides the catalog's throwaway one: nothing restarted.
    expect(driver.marks.filter((m) => m.startsWith("effort:"))).toEqual(["effort:none", "effort:medium"]);
  }, 60_000);

  it("voltar ao padrão da CONTA no meio do turno: limpa o flag e reaplica o nível dos settings, sem reiniciar", async () => {
    // applyFlagSettings's `null` goes to the MODEL's default and ignores the settings' effortLevel
    // (measured on the real CLI, SDK 0.3.300, 29/10: settings high → flag xhigh → null = medium).
    // The account's default is the settings' one: it comes back on top.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e4", effort: null });
    await driver.waitMark('flags:{"effortLevel":"high"}');
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual(['flags:{"effortLevel":null}', 'flags:{"effortLevel":"high"}']);
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("voltar ao padrão sem nível nos settings: fica no do modelo (só o null)", async () => {
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e5", effort: null });
    await driver.waitMark('flags:{"effortLevel":null}');
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual(['flags:{"effortLevel":null}']);
  }, 60_000);

  it("voltar ao padrão sem stream de pé: o próximo nasce sem --effort", async () => {
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "set_effort", id: "e6", effort: null });
    driver.send({ type: "user", text: "oi" });
    await driver.waitFor((e) => e.type === "result");
    expect(driver.marks.filter((m) => m.startsWith("effort:")).at(-1)).toBe("effort:none");
  }, 60_000);

  it("um turno ultrathink em voo: o nível escolhido no pill entra NA HORA e o fim do turno não o desfaz", async () => {
    // The choice in the pill is newer than the word. Holding max until the end of the turn left the pill
    // saying Alto with the session at max for the rest of the turn (analysis of 10/11/2026).
    const driver = startDriver(["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark('flags:{"effortLevel":"max"}');
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e7", effort: "high" });
    await driver.waitMark('flags:{"effortLevel":"high"}');
    // The screen learns, in the DRIVER's order, that the switch took the turn off max (review of #259, f5).
    await driver.waitFor((e) => e.type === "keyword_effort_replaced");
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    // One more turn is the barrier: the ultrathink's give-back would already have written before its result.
    const from = driver.events.length;
    driver.send({ type: "user", text: "depois" });
    await driver.waitFor((e) => e.type === "result", from);
    const flags = driver.marks.filter((m) => m.startsWith("flags:"));
    expect(flags).toEqual(['flags:{"effortLevel":"max"}', 'flags:{"effortLevel":"high"}']);
  }, 60_000);

  it("a troca que atravessa o fim de um turno ultrathink não apaga o esforço alto da mensagem ultrathink seguinte", async () => {
    // Review of PR #259 (f12): stuck in the queue during an ultrathink turn, the switch landed after its
    // end, still found that turn's max (the give-back was behind it in the queue) and warned the screen.
    // With the next message, also ultrathink, already sent, the bar cleared ITS "esforço alto",
    // which was running at max right after.
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "30000" }, ["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    // A stuck /btw read holds the level queue: the switch waits behind it.
    await writeFile(join(sandbox, "settings-gate"), "");
    driver.send({ type: "btw", id: "segura-fila", question: "em que nível você está?" });
    await driver.waitMark("settings:waiting");
    driver.send({ type: "set_effort", id: "atravessa", effort: "high" });
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    const afterFirstTurn = driver.events.length;
    await rm(join(sandbox, "release-slow"), { force: true });
    driver.send({ type: "user", text: "de novo ultrathink slow" });
    // The barrier proves the second message was read before the queue moved.
    driver.send({ type: "permission_decision", id: "barreira-palavra", allow: false });
    await driver.waitFor((e) => e.type === "error" && String(e.message).includes("barreira-palavra"));
    await writeFile(join(sandbox, "release-settings"), "");
    await driver.waitFor((e) => e.type === "effort_ack" && e.id === "atravessa");
    const raises = () => driver.marks.filter((m) => m === 'flags:{"effortLevel":"max"}').length;
    while (raises() < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(driver.events.slice(afterFirstTurn).some((e) => e.type === "keyword_effort_replaced")).toBe(false);
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":"high"}',
      'flags:{"effortLevel":"max"}',
    ]);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result", afterFirstTurn);
  }, 60_000);

  it("uma mensagem ultrathink absorvida cuja escalada falha herda o max já fixado: a troca do pill avisa a tela", async () => {
    // Review of PR #259 (round 3): numbering the messages with the word left max with the
    // previous message when the new one's escalation failed. The switch took max off without warning, and the bar,
    // lit for the new message, kept saying "esforço alto" with the session at the chosen level.
    const driver = startDriver(["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark('flags:{"effortLevel":"max"}');
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "flags-fail"), "");
    driver.send({ type: "user", text: "mais isso ultrathink" });
    await driver.waitMark('flags:{"effortLevel":"xhigh"}');
    await rm(join(sandbox, "flags-fail"), { force: true });
    driver.send({ type: "set_effort", id: "tira-o-max", effort: "high" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "tira-o-max"))
      .toEqual({ type: "effort_ack", id: "tira-o-max", effort: "high" });
    expect(driver.events.some((e) => e.type === "keyword_effort_replaced")).toBe(true);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("a escalada de uma mensagem ultrathink nova vence a volta atrasada ao nível da conta", async () => {
    // Review of PR #259 (round 3): the escalation also claims the turn (claimEffortWrite). Without it, the
    // previous give-back's late settings read came back and wrote high over max.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "300" });
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-gate-once"), "");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark("settings:waiting");
    await rm(join(sandbox, "release-slow"), { force: true });
    driver.send({ type: "user", text: "de novo ultrathink slow" });
    const raises = () => driver.marks.filter((m) => m === 'flags:{"effortLevel":"max"}').length;
    while (raises() < 2) await new Promise((resolve) => setTimeout(resolve, 20));

    await writeFile(join(sandbox, "release-settings"), "");
    await driver.waitMark("settings:answered");
    driver.send({ type: "btw", id: "no-max", question: "em que nível você está?" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "no-max");
    expect(String(answer.text)).toContain("sessão principal está agora: max");
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"max"}',
    ]);
    await releaseSlowTurn();
  }, 60_000);

  it("um turno ultracode em voo: o nível entra na hora e a devolução limpa só o ultracode", async () => {
    const driver = startDriver(["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "orquestra isso ultracode slow" });
    await driver.waitMark('flags:{"effortLevel":"max","ultracode":true}');
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e8", effort: "medium" });
    await driver.waitMark('flags:{"effortLevel":"medium"}');
    await driver.waitFor((e) => e.type === "keyword_effort_replaced");
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('flags:{"ultracode":null}');
    const flags = driver.marks.filter((m) => m.startsWith("flags:"));
    expect(flags).toEqual([
      'flags:{"effortLevel":"max","ultracode":true}',
      'flags:{"effortLevel":"medium"}',
      'flags:{"ultracode":null}',
    ]);
  }, 60_000);

  it("trocas em rajada aplicam na ordem: a última escolha é a que fica", async () => {
    // The return to the account's default is three trips to the CLI (null, settings read, account level).
    // A switch right behind it slipped through the middle and the third trip undid it: the pill said Alto and the
    // session stayed at the account's level.
    await writeFile(join(sandbox, "account-effort"), "low");
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e9", effort: null });
    driver.send({ type: "set_effort", id: "e10", effort: "high" });
    await driver.waitMark('flags:{"effortLevel":"high"}');
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"low"}',
      'flags:{"effortLevel":"high"}',
    ]);
  }, 60_000);

  it("confirma cada troca com o nível que a sessão diz que a próxima chamada vai usar", async () => {
    await writeFile(join(sandbox, "account-effort"), "low");
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "pra-medio", effort: "medium" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "pra-medio"))
      .toEqual({ type: "effort_ack", id: "pra-medio", effort: "medium" });
    driver.send({ type: "set_effort", id: "pra-conta", effort: null });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "pra-conta"))
      .toEqual({ type: "effort_ack", id: "pra-conta", effort: "low" });
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("a sessão recusou a troca: a confirmação traz o erro, não um nível", async () => {
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "flags-fail"), "");
    driver.send({ type: "set_effort", id: "recusada", effort: "medium" });
    const ack = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "recusada");
    expect(ack.effort).toBeUndefined();
    expect(String(ack.error)).toContain("control request failed");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("sem stream de pé, confirma o nível com que o próximo nasce", async () => {
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "set_effort", id: "sem-stream", effort: "xhigh" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "sem-stream"))
      .toEqual({ type: "effort_ack", id: "sem-stream", effort: "xhigh" });
  }, 60_000);

  it("um nível desconhecido é recusado na confirmação, sem esperar prazo nenhum", async () => {
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "set_effort", id: "turbo", effort: "turbo" });
    const ack = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "turbo");
    expect(String(ack.error)).toContain("turbo");
  }, 60_000);

  it("uma ida ao CLI que nunca responde vence o prazo: a confirmação traz o erro e a fila não trava", async () => {
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "200" }, ["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "flags-hang"), "");
    driver.send({ type: "set_effort", id: "presa", effort: "medium" });
    const stuck = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "presa");
    expect(stuck.effort).toBeUndefined();
    expect(String(stuck.error)).toMatch(/did not answer/);

    await rm(join(sandbox, "flags-hang"), { force: true });
    driver.send({ type: "set_effort", id: "seguinte", effort: "high" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "seguinte"))
      .toEqual({ type: "effort_ack", id: "seguinte", effort: "high" });
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("a devolução do ultrathink e a troca do pill passam pela MESMA fila: a troca feita logo depois do turno fica", async () => {
    // Card with no level, account at high: the give-back is three trips to the CLI (null, read, high). A
    // switch to low in the middle slipped between them, and the give-back's high undid it.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-gate"), "");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark("settings:waiting");
    driver.send({ type: "set_effort", id: "pra-low", effort: "low" });
    driver.send({ type: "permission_decision", id: "barreira-fila", allow: false });
    await driver.waitFor((e) => e.type === "error" && String(e.message).includes("barreira-fila"));
    await writeFile(join(sandbox, "release-settings"), "");
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "pra-low"))
      .toEqual({ type: "effort_ack", id: "pra-low", effort: "low" });
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"high"}',
      'flags:{"effortLevel":"low"}',
    ]);
  }, 60_000);

  it("uma devolução que estourou o prazo não escreve depois que a fila andou: a troca seguinte fica", async () => {
    // Review of PR #259 (f2): the deadline releases the queue, but the late trip to the CLI stayed alive. The return to the
    // account's level read the settings slowly, the switch to low came in and confirmed, and the late
    // read came back writing the account's level on top: the pill at Baixo, the session at high.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "300" });
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-gate"), "");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark("settings:waiting");
    driver.send({ type: "set_effort", id: "pra-low", effort: "low" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "pra-low"))
      .toEqual({ type: "effort_ack", id: "pra-low", effort: "low" });

    await writeFile(join(sandbox, "release-settings"), "");
    await driver.waitMark("settings:answered");
    // A late write would go out right after the read; the next switch, on the same stderr, comes after it.
    driver.send({ type: "set_effort", id: "pra-medio", effort: "medium" });
    await driver.waitMark('flags:{"effortLevel":"medium"}');
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"low"}',
      'flags:{"effortLevel":"medium"}',
    ]);
  }, 60_000);

  it("nem um /btw nem um turno comum no meio cancelam a volta atrasada ao nível da conta", async () => {
    // Review of PR #259 (f10): the guard counted ANY later task in the queue as the level's owner,
    // including the /btw read and an ordinary turn's empty give-back. Card with no level, account at high:
    // the give-back wrote the null, the settings read overran the deadline, a /btw entered the queue and the
    // write of high was silently skipped. The session stayed at the model's default (medium).
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "300" });
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-gate-once"), "");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark("settings:waiting");
    // The queue only reaches the /btw after the give-back overran the deadline: its answer is the proof.
    driver.send({ type: "btw", id: "no-meio", question: "em que nível você está?" });
    await driver.waitFor((e) => e.type === "btw_answer" && e.id === "no-meio");
    const from = driver.events.length;
    driver.send({ type: "user", text: "oi" });
    await driver.waitFor((e) => e.type === "result", from);

    await writeFile(join(sandbox, "release-settings"), "");
    await driver.waitMark("settings:answered");
    driver.send({ type: "btw", id: "depois", question: "e agora?" });
    const after = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "depois");
    expect(String(after.text)).toContain("sessão principal está agora: high");
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"high"}',
    ]);
  }, 60_000);

  it("uma troca presa na fila além do prazo de início é recusada NA HORA e nunca grava depois", async () => {
    // Review of PR #259 (f4): the back waits for the confirmation for a deadline counted from the write, and the switch
    // could sit behind a slow give-back. The back gave up (pending/restart) and the driver
    // applied the switch seconds later, without anyone knowing. Now the driver answers within the start
    // deadline, and a switch that did not start in time never writes again.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_SWITCH_START_DEADLINE_MS: "300" });
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-gate"), "");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark("settings:waiting");
    driver.send({ type: "set_effort", id: "atrasada", effort: "low" });
    const late = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "atrasada");
    expect(late.effort).toBeUndefined();
    expect(String(late.error)).toMatch(/did not start/);

    await writeFile(join(sandbox, "release-settings"), "");
    driver.send({ type: "set_effort", id: "seguinte", effort: "medium" });
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "seguinte"))
      .toEqual({ type: "effort_ack", id: "seguinte", effort: "medium" });
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([
      'flags:{"effortLevel":"max"}',
      'flags:{"effortLevel":null}',
      'flags:{"effortLevel":"high"}',
      'flags:{"effortLevel":"medium"}',
    ]);
  }, 60_000);

  it("uma troca que venceu o prazo de início não grava o nível nem quando o stream cai enquanto ela espera o CLI", async () => {
    // Review of PR #259 (f14): the switch already answered as an error still wrote currentEffort if the stream
    // dropped while waiting for the CLI, and the next stream was born at the level it did not apply.
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_SWITCH_START_DEADLINE_MS: "300" }, ["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await writeFile(join(sandbox, "init-gate"), "");
    driver.send({ type: "set_effort", id: "sem-cli", effort: "high" });
    await driver.waitMark("init:waiting");
    const refused = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "sem-cli");
    expect(String(refused.error)).toMatch(/did not start/);

    let from = driver.events.length;
    driver.send({ type: "user", text: "bg-die" });
    await driver.waitFor((e) => e.type === "result", from);
    await writeFile(join(sandbox, "release-init"), "");
    await driver.waitMark("init:answered");
    from = driver.events.length;
    driver.send({ type: "user", text: "depois" });
    await driver.waitFor((e) => e.type === "result", from);
    expect(await marksOnceThere(driver, "effort:", 3)).toEqual(["effort:none", "effort:low", "effort:low"]);
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual([]);
  }, 60_000);

  /** Card on low; a switch to high whose write waits on the CLI ("flags-gate-once") of a stream that dies under it. */
  async function switchStuckOnADyingStream(id: string): Promise<RunningDriver> {
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "30000" }, ["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await writeFile(join(sandbox, "flags-gate-once"), "");
    driver.send({ type: "set_effort", id, effort: "high" });
    await driver.waitMark("flags-gate:waiting");
    await runTurn(driver, "bg-die");
    return driver;
  }

  async function runTurn(driver: RunningDriver, text: string): Promise<void> {
    const from = driver.events.length;
    driver.send({ type: "user", text });
    await driver.waitFor((e) => e.type === "result", from);
  }

  it("um stream novo nasce enquanto a troca espera o CLI do que caiu: aceita pelo velho, ela não é confirmada", async () => {
    // Review of PR #259 (f11): the new stream reads currentEffort when it is born, outside the queue. The switch to high
    // waited for the old CLI, it dropped, the person sent another message and the new stream was born at low,
    // and the switch answered high: the screen said "já valendo" with the session at low until the next restart.
    const driver = await switchStuckOnADyingStream("aceita-no-velho");
    await runTurn(driver, "depois");
    await writeFile(join(sandbox, "release-flags"), "");
    const ack = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "aceita-no-velho");
    expect(ack.effort).toBeUndefined();
    expect(String(ack.error)).toMatch(/previous level/);
    expect(await marksOnceThere(driver, "effort:", 3)).toEqual(["effort:none", "effort:low", "effort:low"]);
  }, 60_000);

  it("um stream novo nasce enquanto a troca espera o CLI do que caiu: recusada pelo velho, ela também não é confirmada", async () => {
    const driver = await switchStuckOnADyingStream("recusada-no-velho");
    await runTurn(driver, "depois");
    await writeFile(join(sandbox, "flags-fail"), "");
    await writeFile(join(sandbox, "release-flags"), "");
    const ack = await driver.waitFor((e) => e.type === "effort_ack" && e.id === "recusada-no-velho");
    expect(ack.effort).toBeUndefined();
    expect(String(ack.error)).toMatch(/previous level/);
  }, 60_000);

  it("o stream cai enquanto a troca espera e nenhum outro nasceu: a troca vale e o próximo nasce nela", async () => {
    const driver = await switchStuckOnADyingStream("sem-sucessor");
    await writeFile(join(sandbox, "release-flags"), "");
    expect(await driver.waitFor((e) => e.type === "effort_ack" && e.id === "sem-sucessor"))
      .toEqual({ type: "effort_ack", id: "sem-sucessor", effort: "high" });
    await runTurn(driver, "depois");
    expect(await marksOnceThere(driver, "effort:", 3)).toEqual(["effort:none", "effort:low", "effort:high"]);
  }, 60_000);

  it("um nível que não existe não chega ao CLI", async () => {
    const driver = startDriver(["--effort", "medium"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "revisa slow" });
    await driver.waitMark("slow:running");
    driver.send({ type: "set_effort", id: "e11", effort: "turbo" });
    driver.send({ type: "set_effort", id: "e12", effort: "low" });
    await driver.waitMark('flags:{"effortLevel":"low"}');
    expect(driver.marks.filter((m) => m.startsWith("flags:"))).toEqual(['flags:{"effortLevel":"low"}']);
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);
});

/**
 * THE LEVEL BEFORE THE FIRST ANSWER (29/10): on a card with no pinned level, nothing said which one the session
 * would run at until the first answer stamped the transcript — the pill showed only "Opus". The CLI answers
 * that without any turn (`getSettings().applied.effort`, measured on SDK 0.3.300), so the catalog's
 * throwaway query already asks and the driver announces the account's default.
 */
describe("sdk-driver.mjs — o nível padrão da conta, anunciado no boot", () => {
  it("sai antes de qualquer mensagem, e é o da CONTA mesmo com o card fixado em outro", async () => {
    const driver = startDriver(["--effort", "xhigh"]);
    const def = await driver.waitFor((e) => e.type === "effort_default");
    expect(def.effort).toBe("medium");
    expect(driver.events.some((e) => e.type === "result")).toBe(false);
    // The throwaway query comes up without the card's level: it is the one that tells the default.
    await driver.waitMark("effort:none");
    expect(driver.marks.filter((m) => m.startsWith("effort:"))).toEqual(["effort:none"]);
  }, 60_000);

  it("o effortLevel dos settings da conta é o padrão", async () => {
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriver();
    const def = await driver.waitFor((e) => e.type === "effort_default");
    expect(def.effort).toBe("high");
  }, 60_000);
});

describe("sdk-driver.mjs — a pasta do card sumiu", () => {
  it("diz que a pasta de trabalho não existe mais, em vez do erro de libc do SDK", async () => {
    const gone = join(sandbox, "worktree-removida");
    const driver = startDriver([], gone);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    const error = await driver.waitFor((e) => e.type === "error");
    expect(error.message).toContain(gone);
    expect(error.message).toMatch(/não existe mais/);
    expect(error.message).not.toMatch(/libc/);
    // The turn closes: without it the "Trabalhando…" spun forever.
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);
});

/**
 * The /btw: the person asks something while the turn runs, and the answer comes from a SIDE query —
 * the forked session (the whole context), no tools, recording nothing in the real session and without
 * touching the turn in progress.
 */
describe("sdk-driver.mjs — /btw", () => {
  it("responde com o turno rodando, sem interrompê-lo, numa bifurcação sem ferramentas", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "user", text: "slow" });
    await driver.waitMark("slow:running");

    driver.send({ type: "btw", id: "b1", question: "o que falta?" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer", from);
    expect(answer.id).toBe("b1");
    expect(answer.question).toBe("o que falta?");
    expect(String(answer.text)).toContain("btw-reply:");
    expect(String(answer.text)).toContain("o que falta?");
    expect(answer.error).toBeUndefined();

    const opts = JSON.parse(driver.marks.find((m) => m.startsWith("btw:"))!.slice("btw:".length)) as Record<string, unknown>;
    expect(opts).toMatchObject({
      resume: "11111111-2222-3333-4444-555555555555",
      persist: false,
      tools: [],
      mcp: {},
      strict: true,
      status: "",
      hooks: null,
    });
    expect(driver.marks).not.toContain("interrupt");

    // The real turn goes on and closes on its own.
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:slow", from);
  }, 60_000);

  it("diz à pergunta lateral quais tarefas em segundo plano a sessão principal tem vivas: a cópia da conversa não as vê rodar", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg" });
    await driver.waitFor((e) => e.type === "result");
    driver.send({ type: "btw", id: "viva", question: "a frota está rodando?" });
    const alive = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "viva");
    expect(String(alive.text)).toContain("Tarefas em segundo plano vivas agora na sessão principal: Aguarda o deploy (local_bash, b1).");
    expect(String(alive.text)).toContain("isso vale só para esta cópia lateral");

    const from = driver.events.length;
    driver.send({ type: "user", text: "bg-off" });
    await driver.waitFor((e) => e.type === "result", from);
    driver.send({ type: "btw", id: "nenhuma", question: "e agora?" });
    const none = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "nenhuma");
    expect(String(none.text)).toContain("A sessão principal não tem tarefa em segundo plano viva agora; o que o turno em andamento roda em primeiro plano não entra nesta conta.");
    expect(String(none.text)).not.toContain("Aguarda o deploy");
  }, 60_000);

  it("depois que o processo do CLI morre com a tarefa viva, a pergunta lateral ouve que a sessão principal não tem tarefa em segundo plano", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "bg-die" });
    await driver.waitFor((e) => e.type === "background_tasks" && Array.isArray(e.tasks) && e.tasks.length === 1);
    await driver.waitFor((e) => e.type === "background_tasks" && Array.isArray(e.tasks) && e.tasks.length === 0);
    driver.send({ type: "btw", id: "morta", question: "a tarefa ainda roda?" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "morta");
    expect(String(answer.text)).toContain("A sessão principal não tem tarefa em segundo plano viva agora; o que o turno em andamento roda em primeiro plano não entra nesta conta.");
    expect(String(answer.text)).not.toContain("Aguarda o deploy");
  }, 60_000);

  it("diz à pergunta lateral o nível em que a sessão principal está AGORA", async () => {
    // Production, 10/11/2026: the level switched in the pill and a /btw "em que nível você está?" right after.
    // The level is not in the conversation, and the fork had no way to answer.
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    driver.send({ type: "btw", id: "nivel-1", question: "em que nível você está?" });
    const first = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "nivel-1");
    expect(String(first.text)).toContain("sessão principal está agora: xhigh");

    driver.send({ type: "set_effort", id: "pra-medio", effort: "medium" });
    await driver.waitFor((e) => e.type === "effort_ack" && e.id === "pra-medio");
    driver.send({ type: "btw", id: "nivel-2", question: "e agora?" });
    const second = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "nivel-2");
    expect(String(second.text)).toContain("sessão principal está agora: medium");
    expect(String(second.text)).not.toContain("xhigh");
  }, 60_000);

  it("uma sessão que não diz o nível não segura a pergunta lateral: ela responde com o nível que o driver escreveu", async () => {
    // Review of PR #259 (f8): with the session silent (an SDK without getSettings, a read past the deadline) the
    // /btw left out the level, even with the card's pin known.
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "200" }, ["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await writeFile(join(sandbox, "settings-hang"), "");
    driver.send({ type: "btw", id: "sem-nivel", question: "em que nível você está?" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "sem-nivel");
    expect(String(answer.text)).toContain("em que nível você está?");
    expect(String(answer.text)).toContain("sessão principal está agora: low");
  }, 60_000);

  it("num turno ultrathink com a sessão muda, o /btw diz o nível da palavra, não o pin do card", async () => {
    const driver = startDriverWithEnv({ VIBEHUB_EFFORT_STEP_TIMEOUT_MS: "200" }, ["--effort", "low"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "pensa nisso ultrathink slow" });
    await driver.waitMark('flags:{"effortLevel":"max"}');
    await driver.waitMark("slow:running");
    await writeFile(join(sandbox, "settings-hang"), "");
    driver.send({ type: "btw", id: "na-palavra", question: "em que nível você está?" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "na-palavra");
    expect(String(answer.text)).toContain("sessão principal está agora: max");
    await releaseSlowTurn();
    await driver.waitFor((e) => e.type === "result");
  }, 60_000);

  it("o /btw lê o nível na fila do nível: nunca no meio da volta ao nível da conta", async () => {
    // The return to the account's default goes through null (the MODEL's default) before the settings' level. A
    // read in the middle said the model's level; in the queue, it waits for the return to finish.
    await writeFile(join(sandbox, "account-effort"), "high");
    const driver = startDriver(["--effort", "xhigh"]);
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await writeFile(join(sandbox, "settings-gate-once"), "");
    driver.send({ type: "set_effort", id: "pra-conta", effort: null });
    await driver.waitMark("settings:waiting");
    driver.send({ type: "btw", id: "no-meio", question: "em que nível você está?" });
    // The barrier proves the /btw has already been read; its read outside the queue would answer now, at null.
    driver.send({ type: "permission_decision", id: "barreira-btw", allow: false });
    await driver.waitFor((e) => e.type === "error" && String(e.message).includes("barreira-btw"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(join(sandbox, "release-settings"), "");
    const answer = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "no-meio");
    expect(String(answer.text)).toContain("sessão principal está agora: high");
  }, 60_000);

  it("UMA pergunta lateral por vez: a segunda espera a primeira responder", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "btw", id: "lenta", question: "btwslow" });
    driver.send({ type: "btw", id: "rapida", question: "e esta?" });
    while (!driver.marks.some((m) => m.startsWith("btw:"))) await new Promise((resolve) => setTimeout(resolve, 20));
    // The absence has no event to wait for: a short slack, and the real proof is the order below.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(driver.marks.filter((m) => m.startsWith("btw:"))).toHaveLength(1);
    expect(driver.events.slice(from).some((e) => e.type === "btw_answer")).toBe(false);

    await writeFile(join(sandbox, "release-btw"), "");
    const second = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "rapida", from);
    const answers = driver.events.slice(from).filter((e) => e.type === "btw_answer").map((e) => e.id);
    expect(answers).toEqual(["lenta", "rapida"]);
    expect(String(second.text)).toContain("e esta?");
  }, 60_000);

  it("fila com teto: a pergunta além dele é recusada NA HORA, as outras seguem", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    for (const id of ["q1", "q2", "q3", "q4"]) driver.send({ type: "btw", id, question: "btwslow " + id });
    const refused = await driver.waitFor((e) => e.type === "btw_answer" && e.id === "q4", from);
    expect(String(refused.error)).toMatch(/fila/);
    expect(driver.events.slice(from).filter((e) => e.type === "btw_answer")).toHaveLength(1);

    await writeFile(join(sandbox, "release-btw"), "");
    await driver.waitFor((e) => e.type === "btw_answer" && e.id === "q3", from);
    const answered = driver.events.slice(from).filter((e) => e.type === "btw_answer" && e.text).map((e) => e.id);
    expect(answered).toEqual(["q1", "q2", "q3"]);
  }, 60_000);

  it("uma falha vira resposta com erro — nunca derruba o driver", async () => {
    const driver = await driverAfterOneTurn();
    const from = driver.events.length;
    driver.send({ type: "btw", id: "b2", question: "btwfail" });
    const answer = await driver.waitFor((e) => e.type === "btw_answer", from);
    expect(answer).toMatchObject({ id: "b2", question: "btwfail" });
    expect(String(answer.error)).toContain("CLI caiu");
    driver.send({ type: "user", text: "depois" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:depois", from);
  }, 60_000);
});

/**
 * THE CONTEXT METER: the end of each turn asks the session how much of the window it takes (the
 * /context number) and passes it on as `context_usage` — in "summary" mode, which spends no counting call.
 */
describe("sdk-driver.mjs — uso de contexto", () => {
  it("depois do result, emite context_usage com o total e a janela CRUA, pedido em modo summary", async () => {
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    const usage = await driver.waitFor((e) => e.type === "context_usage");
    expect(usage).toMatchObject({ type: "context_usage", maxTokens: 200000, model: "claude-opus-5-5" });
    expect(typeof usage.usedTokens).toBe("number");
    // Marks ride stderr and events stdout: the usage event can arrive before its mark.
    await driver.waitMark('context:{"detail":"summary"}');
    const resultAt = driver.events.findIndex((e) => e.type === "result");
    const lastUsageAt = driver.events.map((e) => e.type).lastIndexOf("context_usage");
    expect(lastUsageAt).toBeGreaterThan(resultAt);
  }, 60_000);

  it("uma consulta que falha não derruba o turno nem emite leitura torta", async () => {
    await writeFile(join(sandbox, "context-fail"), "");
    const driver = startDriver();
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('context:{"detail":"summary"}');
    driver.send({ type: "user", text: "de novo" });
    await driver.waitFor((e) => e.type === "assistant_text" && e.text === "reply:de novo");
    expect(driver.events.some((e) => e.type === "context_usage")).toBe(false);
    expect(driver.events.some((e) => e.type === "error")).toBe(false);
  }, 60_000);

  it("uma consulta que nunca responde vence o prazo e não congela as leituras seguintes", async () => {
    await writeFile(join(sandbox, "context-hang"), "");
    process.env.VIBEHUB_CONTEXT_USAGE_TIMEOUT_MS = "150";
    let driver: RunningDriver;
    try {
      driver = startDriver();
    } finally {
      delete process.env.VIBEHUB_CONTEXT_USAGE_TIMEOUT_MS;
    }
    await driver.waitFor((e) => e.type === "ready");
    driver.send({ type: "user", text: "hello" });
    await driver.waitFor((e) => e.type === "result");
    await driver.waitMark('context:{"detail":"summary"}');
    await rm(join(sandbox, "context-hang"), { force: true });
    // Past the deadline, the next turn end reads again — and this time it answers.
    await new Promise((resolve) => setTimeout(resolve, 300));
    driver.send({ type: "user", text: "de novo" });
    const usage = await driver.waitFor((e) => e.type === "context_usage");
    expect(usage).toMatchObject({ maxTokens: 200000 });
  }, 60_000);
});
