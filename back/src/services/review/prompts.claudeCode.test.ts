import { describe, it, expect, onTestFinished } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FINDING_TEXT_RULES } from "./prompts.js";
import { reviewFinding } from "../../mcp/tools.js";
import { SDK_DRIVER_DIR } from "../sdk/driver.js";

const SDK_ENTRY = join(SDK_DRIVER_DIR, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
const PROFILE_CREDENTIALS = join(process.env.CLAUDE_CONFIG_DIR ?? "", ".credentials.json");
const claudeCodeAvailable = existsSync(SDK_ENTRY) && existsSync(PROFILE_CREDENTIALS);
const SESSION_TIMEOUT_MS = 240_000;
const REVIEWER_MODEL = "sonnet";

const CODE_WORDS = /\b(describe|mocks?|stubs?|thread|hunk|HEAD|rebase|commit)\b|\.tsx?\b|[a-z]+[A-Z][a-zA-Z]*Mock\b/;

type ResultMessage = { type: "result"; subtype: string; result?: string };
type StreamMessage = { type: string };
type QueryFunction = (params: { prompt: string; options: Record<string, unknown> }) => AsyncGenerator<StreamMessage>;

const isResult = (message: StreamMessage): message is ResultMessage => message.type === "result";

function createReviewerProfile(): { cwd: string; configDir: string } {
  const root = mkdtempSync(join(tmpdir(), "vibehub-claude-code-finding-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const cwd = join(root, "repo");
  const configDir = join(root, "profile");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "settings.json"), "{}\n");
  symlinkSync(PROFILE_CREDENTIALS, join(configDir, ".credentials.json"));
  return { cwd, configDir };
}

function reviewerRequest(technicalNote: string): string {
  return [
    "Você é o revisor de um PR. Os revisores técnicos anotaram o defeito abaixo; escreva o achado que vai para o painel.",
    ...FINDING_TEXT_RULES,
    "- fix: o que a IA vai fazer, numa frase concreta que a pessoa entende.",
    "",
    "A anotação técnica:",
    technicalNote,
    "",
    "Responda só com um objeto JSON, sem texto em volta: {\"title\": \"...\", \"problem\": \"...\", \"fix\": \"...\"}",
  ].join("\n");
}

async function askReviewerForFinding(technicalNote: string): Promise<{ title: string; problem: string; fix: string }> {
  const { query } = (await import(SDK_ENTRY)) as { query: QueryFunction };
  const { cwd, configDir } = createReviewerProfile();
  const session = query({
    prompt: reviewerRequest(technicalNote),
    options: {
      cwd,
      model: REVIEWER_MODEL,
      settingSources: ["user"],
      allowedTools: [],
      maxTurns: 1,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    },
  });
  const answers: string[] = [];
  for await (const message of session) {
    if (isResult(message) && message.result) answers.push(message.result);
  }
  const json = /\{[\s\S]*\}/.exec(answers.join("\n"))?.[0];
  if (!json) throw new Error(`o revisor não devolveu JSON: ${answers.join("\n")}`);
  return JSON.parse(json) as { title: string; problem: string; fix: string };
}

describe.skipIf(!claudeCodeAvailable)("Claude Code de verdade escreve o achado para quem não sabe programar", () => {
  it.each([
    [
      "caso real do PR #633: a descrição atribui a correção ao commit errado",
      "O item f52 da descrição (linha 128 do corpo) e a resposta na thread dizem que o f52 foi corrigido em e6cfac8da e que " +
        "cada describe passa sozinha (34 e 11 verdes). Mas a describe 'o seletor mostra o que o servidor achou' só recebeu os " +
        "mocks de lancarMock e analisarVariacaoMock no ea3f6cb3e, que o PR não cita. Arquivo: " +
        "src/domains/estoque/entrada-mercadoria/__tests__/NovaEntradaMercadoria.page.test.tsx:979.",
    ],
    [
      "erro engolido no cancelamento na Space",
      "Em cancelarContaOrfa (src/services/contasBancarias.service.js:212) o catch do cancelarLancamentoSpace só faz " +
        "logger.warn; o HEAD 91067ca14 marca a conta como cancelada mesmo assim e o hunk não trata o retorno 409 da Space.",
    ],
  ])("%s", { timeout: SESSION_TIMEOUT_MS }, async (_case, technicalNote) => {
    const finding = await askReviewerForFinding(technicalNote);
    const parsed = reviewFinding.safeParse({
      severity: "blocking", scope: "pr", ...finding, commit: "abc1234", proof: { kind: "scenario", ref: "arquivo:linha", detail: technicalNote },
    });
    expect(parsed.error?.issues ?? [], `título: ${finding.title}\nproblema: ${finding.problem}`).toEqual([]);
    expect(`${finding.title}\n${finding.problem}`).not.toMatch(CODE_WORDS);
  });
});
