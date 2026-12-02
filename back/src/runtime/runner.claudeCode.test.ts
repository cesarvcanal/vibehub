import { describe, it, expect, onTestFinished } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runnerSettingsJson } from "./runner.js";
import { SDK_DRIVER_DIR } from "../services/sdk/driver.js";

const SDK_ENTRY = join(SDK_DRIVER_DIR, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
const PROFILE_CREDENTIALS = join(process.env.CLAUDE_CONFIG_DIR ?? "", ".credentials.json");
const claudeCodeAvailable = existsSync(SDK_ENTRY) && existsSync(PROFILE_CREDENTIALS);
const SESSION_TIMEOUT_MS = 180_000;
const REPO_WORKFLOW_MARK = "This repository defines how to work in it";

type HookResponse = { type: "system"; subtype: "hook_response"; hook_event: string; stdout: string; output: string };
type StreamMessage = { type: string; subtype?: string };
type Query = AsyncGenerator<StreamMessage> & { interrupt(): Promise<void> };
type QueryFunction = (params: { prompt: string; options: Record<string, unknown> }) => Query;

const isHookResponse = (message: StreamMessage): message is HookResponse =>
  message.type === "system" && message.subtype === "hook_response";

function createCardSession(repoFiles: string[]): { cwd: string; configDir: string } {
  const root = mkdtempSync(join(tmpdir(), "vibehub-claude-code-hooks-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const cwd = join(root, "repo");
  const configDir = join(root, "profile");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "settings.json"), runnerSettingsJson());
  symlinkSync(PROFILE_CREDENTIALS, join(configDir, ".credentials.json"));
  for (const file of repoFiles) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), "# regras\n");
  }
  return { cwd, configDir };
}

async function collectHookResponses(
  repoFiles: string[], prompt: string, done: (responses: HookResponse[]) => boolean,
): Promise<HookResponse[]> {
  const { query } = (await import(SDK_ENTRY)) as { query: QueryFunction };
  const { cwd, configDir } = createCardSession(repoFiles);
  const session = query({
    prompt,
    options: {
      cwd,
      model: "haiku",
      settingSources: ["user"],
      includeHookEvents: true,
      maxTurns: 3,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, VIBEHUB_STATUS_URL: "http://127.0.0.1:9/status", VIBEHUB_CARD_ID: "test" },
    },
  });
  const responses: HookResponse[] = [];
  for await (const message of session) {
    if (isHookResponse(message)) responses.push(message);
    if (done(responses)) {
      await session.interrupt();
      break;
    }
  }
  return responses;
}

const eventResponses = (responses: HookResponse[], event: string): HookResponse[] =>
  responses.filter((response) => response.hook_event === event);

describe.skipIf(!claudeCodeAvailable)("Claude Code de verdade carrega os lembretes do fluxo do repositório pelo settings.json do perfil", () => {
  it("repositório com AGENTS.md: a mensagem do usuário chega ao agente com o lembrete do fluxo", { timeout: SESSION_TIMEOUT_MS }, async () => {
    const responses = await collectHookResponses(["AGENTS.md"], "Responda só: ok", (seen) => eventResponses(seen, "UserPromptSubmit").length >= 2);
    expect(eventResponses(responses, "UserPromptSubmit").some((response) => response.stdout.includes(REPO_WORKFLOW_MARK))).toBe(true);
  });

  it("repositório sem regras próprias: a mensagem do usuário chega sem lembrete", { timeout: SESSION_TIMEOUT_MS }, async () => {
    const responses = await collectHookResponses(["README.md"], "Responda só: ok", (seen) => eventResponses(seen, "UserPromptSubmit").length >= 2);
    expect(eventResponses(responses, "UserPromptSubmit")).toHaveLength(2);
    expect(eventResponses(responses, "UserPromptSubmit").some((response) => response.stdout.includes(REPO_WORKFLOW_MARK))).toBe(false);
  });

  it("o agente chama um subagente e recebe o lembrete de usar o agente que o repositório indica", { timeout: SESSION_TIMEOUT_MS }, async () => {
    const carriesSubagentReminder = (response: HookResponse) => response.stdout.includes("Before this subagent");
    const responses = await collectHookResponses(
      [".claude/CLAUDE.md"],
      "Chame a ferramenta Agent uma vez, com subagent_type general-purpose, description \"teste\" e prompt \"responda ok\". Não faça mais nada.",
      (seen) => eventResponses(seen, "PreToolUse").some(carriesSubagentReminder),
    );
    const reminder = eventResponses(responses, "PreToolUse").find(carriesSubagentReminder);
    expect(reminder).toBeDefined();
    expect(JSON.parse(reminder!.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse" } });
  });
});
