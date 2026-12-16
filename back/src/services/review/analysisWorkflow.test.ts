import { describe, it, expect } from "vitest";
import { ANALYSIS_SEVERITIES, LEGACY_ANALYSIS_DIMENSIONS } from "./analysisModel.js";
import { PR_ANALYSIS_WORKFLOW_PATH, buildPlantPrAnalysisWorkflowScript, readPrAnalysisWorkflowSource } from "./analysisWorkflow.js";
import { analysisFindingFields, analysisReportInput } from "../../mcp/tools.js";

type AgentOpts = { label?: string; phase?: string; model?: string; effort?: string; schema?: object };
type AgentFake = (prompt: string, opts: AgentOpts) => Promise<unknown>;

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...params: string[]
) => (...values: unknown[]) => Promise<unknown>;

const VALID_ARGS = { prNumber: 7, branch: "feat/x", base: "dev", headSha: "d".repeat(40) };

async function runFleet(agentFake: AgentFake, fleetArgs: unknown = VALID_ARGS) {
  const calls: { prompt: string; opts: AgentOpts }[] = [];
  const logs: string[] = [];
  const agent = async (prompt: string, opts: AgentOpts) => {
    calls.push({ prompt, opts });
    return await agentFake(prompt, opts);
  };
  const parallel = async (thunks: (() => Promise<unknown>)[]) =>
    await Promise.all(thunks.map(async (thunk) => {
      try {
        return await thunk();
      } catch {
        return null;
      }
    }));
  const scriptBody = readPrAnalysisWorkflowSource().replace("export const meta =", "const meta =");
  const script = new AsyncFunction("agent", "parallel", "phase", "log", "args", scriptBody);
  const fleetResult = await script(
    agent, parallel, () => undefined, (message: string) => logs.push(message),
    fleetArgs,
  );
  return { fleetResult: fleetResult as Record<string, unknown>, calls, logs };
}

const ALL_APPLY = { correctness: true, security: true, performance: true, contracts: true, tests: true, repoRules: true };
const ONLY_CORRECTNESS = { correctness: true, security: false, performance: false, contracts: false, tests: false, repoRules: false };

const brief = (applies: Record<string, boolean>) => ({
  summary: "muda o login",
  touchedAreas: ["back/src/auth"],
  consumers: ["front/src/features/auth"],
  dimensions: Object.entries(applies).map(([key, value]) => ({ key, applies: value, reason: value ? "tocado" : "fora do diff" })),
});

const scenarioFinding = (title: string) => ({
  title, problem: "p", file: "a.ts", line: 1, proof: { kind: "scenario", ref: "a.ts:1", detail: "d" }, fix: "x", suggestedSeverity: "blocking",
});

const confirmOneFindingUpToJudge: AgentFake = async (_prompt, opts) => {
  if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
  if (opts.phase === "Revisão") return { findings: [scenarioFinding("x")] };
  if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
  return { findings: [] };
};

describe("frota da análise de PR", () => {
  it("as dimensões da frota são as antigas do modelo do servidor, as que as análises gravadas por ela trazem", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => (opts.phase === "Contexto" ? brief(ALL_APPLY) : { findings: [] }));
    const briefSchema = calls.find((call) => call.opts.phase === "Contexto")!.opts.schema as {
      properties: { dimensions: { items: { properties: { key: { enum: string[] } } } } };
    };
    expect(briefSchema.properties.dimensions.items.properties.key.enum).toEqual([...LEGACY_ANALYSIS_DIMENSIONS]);
    const reviewedKeys = calls.filter((call) => call.opts.phase === "Revisão").map((call) => call.opts.label?.replace("revisão: ", ""));
    expect(reviewedKeys.sort()).toEqual([...LEGACY_ANALYSIS_DIMENSIONS].sort());
  });

  it("as severidades e os tipos de prova da frota são os da ferramenta do relatório: um valor só no script o zod recusaria no passo 3", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: { items: { properties: { severity: { enum: string[] }; proof: { properties: { kind: { enum: string[] } } } } } } };
    };
    const judgedFinding = judgeSchema.properties.findings.items.properties;
    const toolProof = analysisFindingFields.shape.proof.unwrap().shape;
    expect(judgedFinding.severity.enum).toEqual([...ANALYSIS_SEVERITIES]);
    expect(judgedFinding.proof.properties.kind.enum).toEqual([...toolProof.kind.options]);
  });

  it("a revisão mistura modelos: correção, segurança e contratos em Opus; performance, testes e regras do repo em Sonnet", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => (opts.phase === "Contexto" ? brief(ALL_APPLY) : { findings: [] }));
    const reviewModels = Object.fromEntries(calls
      .filter((call) => call.opts.phase === "Revisão")
      .map((call) => [call.opts.label?.replace("revisão: ", ""), `${call.opts.model}/${call.opts.effort}`]));
    expect(reviewModels).toEqual({
      correctness: "opus/high",
      security: "opus/high",
      contracts: "opus/high",
      performance: "sonnet/high",
      tests: "sonnet/high",
      repoRules: "sonnet/high",
    });
  });

  it("o contexto descreve o PR pelo código, sem herdar a versão do autor: a descrição do PR é afirmação a conferir e a divergência vai para o resumo", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => (opts.phase === "Contexto" ? brief(ALL_APPLY) : { findings: [] }));
    const contextPrompt = calls.find((call) => call.opts.phase === "Contexto")!.prompt;
    expect(contextPrompt).toContain("o que o diff faz, lido no código");
    expect(contextPrompt).toContain("não é fonte do resumo");
    expect(contextPrompt).toContain("onde ela diverge do código");
  });

  it("contexto, consolidação e juiz rodam em Opus, com esforço alto; a verificação em Sonnet", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ALL_APPLY);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("bug")] };
      if (opts.phase === "Consolidação") return null;
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "reproduzido" };
      return { findings: [{ ...scenarioFinding("bug"), dimension: "correctness", severity: "blocking" }] };
    });
    const settingsOf = (phase: string) => new Set(calls.filter((call) => call.opts.phase === phase).map((call) => `${call.opts.model}/${call.opts.effort}`));
    expect(settingsOf("Contexto")).toEqual(new Set(["opus/high"]));
    expect(settingsOf("Consolidação")).toEqual(new Set(["opus/high"]));
    expect(settingsOf("Verificação")).toEqual(new Set(["sonnet/high"]));
    expect(settingsOf("Julgamento")).toEqual(new Set(["opus/high"]));
  });

  it("sem sinceSha, contexto e revisores leem o diff do PR inteiro contra a base", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => (opts.phase === "Contexto" ? brief(ONLY_CORRECTNESS) : { findings: [] }));
    const fullRange = `git diff origin/dev...${"d".repeat(40)}`;
    expect(calls.find((call) => call.opts.phase === "Contexto")!.prompt).toContain(fullRange);
    expect(calls.find((call) => call.opts.phase === "Revisão")!.prompt).toContain(fullRange);
  });

  it("com sinceSha (rodada 2 em diante), contexto, revisores e juiz conferem só o que mudou desde a rodada anterior, sem revisar o que veio da base", async () => {
    const sinceSha = "c".repeat(40);
    const { calls } = await runFleet(confirmOneFindingUpToJudge, { ...VALID_ARGS, sinceSha });
    const deltaRange = `git diff ${sinceSha}..${"d".repeat(40)}`;
    for (const phase of ["Contexto", "Revisão", "Julgamento"]) {
      const prompt = calls.find((call) => call.opts.phase === phase)!.prompt;
      expect(prompt).toContain(deltaRange);
      expect(prompt).toMatch(/só o que mudou desde a rodada anterior/);
      expect(prompt).toMatch(/o que entrou por merge da base[^\n]*fica fora/);
    }
  });

  it("dimensão fora do diff não roda, sai como pulada e aparece no log", async () => {
    const { fleetResult, calls, logs } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief({ ...ALL_APPLY, security: false });
      return { findings: [] };
    });
    expect(calls.filter((call) => call.opts.phase === "Revisão")).toHaveLength(5);
    expect(fleetResult.dimensions).toContainEqual({ key: "security", status: "skipped", reason: "fora do diff" });
    expect(logs.join("\n")).toContain("security");
  });

  it("cada verificação leva no rótulo a dimensão e o título do achado que tenta derrubar: o painel liga a resposta ao achado", async () => {
    const longTitle = "t".repeat(200);
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("token vaza no log"), scenarioFinding(longTitle)] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return { findings: [] };
    });
    const labels = calls.filter((call) => call.opts.phase === "Verificação").map((call) => call.opts.label);
    expect(labels[0]).toBe("verificação: correctness · token vaza no log");
    expect(labels[1]!.length).toBeLessThanOrEqual(120);
  });

  it("achado que a verificação derruba sai da lista e entra na contagem", async () => {
    const { fleetResult, calls } = await runFleet(async (prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("achado-real"), scenarioFinding("achado-falso")] };
      if (opts.phase === "Verificação") return { confirmed: !prompt.includes("achado-falso"), evidence: "e" };
      return { findings: [{ ...scenarioFinding("achado-real"), dimension: "correctness", severity: "blocking" }] };
    });
    expect(fleetResult.refutedCount).toBe(1);
    const judgePrompt = calls.find((call) => call.opts.phase === "Julgamento")!.prompt;
    expect(judgePrompt).toContain("achado-real");
    expect(judgePrompt).not.toContain("achado-falso");
  });

  it("os revisores conferem no código o que a descrição do PR afirma, em vez de confirmar o que ela diz", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      return { findings: [] };
    });
    const reviewPrompt = calls.find((call) => call.opts.phase === "Revisão")!.prompt;
    expect(reviewPrompt).toContain("A descrição do PR (gh pr view 7) é o que o autor afirma");
    expect(reviewPrompt).toContain("confira no código cada causa, teste, número e arquivo:linha que ela cita");
  });

  it("revisores e juiz escrevem título e problema para quem não sabe programar; o técnico fica em file, proof e fix", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("achado-real")] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return { findings: [] };
    });
    const promptOf = (phase: string) => calls.find((call) => call.opts.phase === phase)!.prompt;
    for (const prompt of [promptOf("Revisão"), promptOf("Julgamento")]) {
      expect(prompt).toMatch(/Em title e problem, NUNCA: código de commit[^\n]*número de achado[^\n]*nome de função/);
      expect(prompt).toContain("vai em file, line, proof e fix");
    }
  });

  it("o juiz bloqueia regra escrita violada e deixa para improvement e suggestion só o que nenhuma regra escrita decide", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("achado-real")] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return { findings: [] };
    });
    const judgePrompt = calls.find((call) => call.opts.phase === "Julgamento")!.prompt;
    expect(judgePrompt).toContain("blocking (bug ou regra violada, com prova");
    expect(judgePrompt).toContain("que preserva o comportamento e que nenhuma regra escrita exige)");
    expect(judgePrompt).toContain("ou gosto que nenhuma regra escrita decide)");
  });

  it("verificador que morre não confirma o achado nem o conta como derrubado: o motivo diz que faltou veredito", async () => {
    const { fleetResult, calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("sem-veredito")] };
      if (opts.phase === "Verificação") return null;
      return { findings: [] };
    });
    expect(calls.some((call) => call.opts.phase === "Julgamento")).toBe(false);
    expect(fleetResult.findings).toEqual([]);
    expect(fleetResult.refutedCount).toBe(0);
    expect(fleetResult.dimensions).toContainEqual(
      expect.objectContaining({ key: "correctness", status: "ran", unverifiedCount: 1, reason: expect.stringContaining("1 achado sem veredito") }),
    );
  });

  it("revisor que morre deixa a dimensão como não rodou, com o motivo", async () => {
    const { fleetResult } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return null;
      return { findings: [] };
    });
    expect(fleetResult.dimensions).toContainEqual(expect.objectContaining({ key: "correctness", status: "not_run" }));
  });

  it("o juiz é chamado uma vez com os confirmados de todas as dimensões", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief({ ...ONLY_CORRECTNESS, security: true });
      if (opts.phase === "Revisão") return { findings: [scenarioFinding(`achado de ${opts.label}`)] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return { findings: [] };
    });
    const judgeCalls = calls.filter((call) => call.opts.phase === "Julgamento");
    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]!.prompt).toContain("achado de revisão: correctness");
    expect(judgeCalls[0]!.prompt).toContain("achado de revisão: security");
  });

  it("os achados do juiz saem numerados e o bloqueante sem prova vira sugestão", async () => {
    const { fleetResult } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("x")] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return {
        findings: [
          { ...scenarioFinding("com-prova"), dimension: "correctness", severity: "blocking" },
          { title: "sem-prova", problem: "p", fix: "f", dimension: "correctness", severity: "blocking" },
        ],
      };
    });
    expect(fleetResult.findings).toEqual([
      expect.objectContaining({ id: "f1", title: "com-prova", severity: "blocking" }),
      expect.objectContaining({ id: "f2", title: "sem-prova", severity: "suggestion" }),
    ]);
  });

  it("acima de 15 achados numa dimensão, o excedente não é verificado: o motivo diz quantos e a dimensão os conta como não verificados", async () => {
    const { fleetResult, calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: Array.from({ length: 18 }, (_, index) => scenarioFinding(`a${index}`)) };
      if (opts.phase === "Verificação") return { confirmed: false, evidence: "e" };
      return { findings: [] };
    });
    expect(calls.filter((call) => call.opts.phase === "Verificação")).toHaveLength(15);
    expect(fleetResult.dimensions).toContainEqual(
      expect.objectContaining({ key: "correctness", status: "ran", unverifiedCount: 3, reason: expect.stringContaining("3 achados") }),
    );
  });

  it("um achado só acima do teto sai no singular no motivo que o painel mostra", async () => {
    const { fleetResult } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: Array.from({ length: 16 }, (_, index) => scenarioFinding(`a${index}`)) };
      if (opts.phase === "Verificação") return { confirmed: false, evidence: "e" };
      return { findings: [] };
    });
    expect(fleetResult.dimensions).toContainEqual(
      expect.objectContaining({ key: "correctness", unverifiedCount: 1, reason: "1 achado acima do teto de 15 não foi verificado" }),
    );
  });

  it("o contexto escreve o resumo e o verificador a evidência em tópicos, uma frase curta cada: o painel mostra lista, não um bloco corrido", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const contextPrompt = calls.find((call) => call.opts.phase === "Contexto")!.prompt;
    expect(contextPrompt).toContain('No summary, um tópico markdown ("- ") por mudança do PR');
    expect(contextPrompt).toContain('nunca um parágrafo corrido nem "(1) … (2) …" na mesma linha');
    const verifyPrompt = calls.find((call) => call.opts.phase === "Verificação")!.prompt;
    expect(verifyPrompt).toContain('Em evidence, o que você conferiu, um tópico markdown ("- ") por conferência');
  });

  it("a evidência em tópicos fica dentro do achado no pedido do juiz, e o resumo em tópicos abre seu próprio bloco: nenhum tópico solto vira achado", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return { ...brief(ONLY_CORRECTNESS), summary: "- muda o login\n- troca a sessão" };
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("x")] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "- a linha existe\n- o teste falha" };
      return { findings: [] };
    });
    const judgePrompt = calls.find((call) => call.opts.phase === "Julgamento")!.prompt;
    const confirmedList = judgePrompt.split("Achados confirmados pela verificação, de todas as dimensões:\n")[1]!.split("\nJunte os repetidos")[0]!;
    expect(confirmedList.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);
    expect(confirmedList).toContain("    - o teste falha");
    expect(judgePrompt).toContain("Resumo do PR:\n- muda o login\n- troca a sessão\nÁreas tocadas:");
  });

  it("o verificador roda só o teste filtrado pelo caso, nunca o arquivo inteiro nem a suíte", async () => {
    const { calls } = await runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("x")] };
      if (opts.phase === "Verificação") return { confirmed: false, evidence: "e" };
      return { findings: [] };
    });
    const verifyPrompt = calls.find((call) => call.opts.phase === "Verificação")!.prompt;
    expect(verifyPrompt).toContain('npx vitest run <arquivo> -t "<caso>"');
    expect(verifyPrompt).toContain("nunca o arquivo inteiro nem a suíte");
  });

  it("o schema do juiz exige o fix que a ferramenta do relatório exige", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: { items: { required: string[]; properties: Record<string, object> } } };
    };
    expect(judgeSchema.properties.findings.items.required).toContain("fix");
    expect(judgeSchema.properties.findings.items.properties.fix).toMatchObject({ minLength: 1 });
  });

  it("title vazio e line que não é inteiro positivo não passam no schema do juiz, como não passam no zod da ferramenta", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: { items: { properties: Record<string, object> } } };
    };
    const findingProperties = judgeSchema.properties.findings.items.properties;
    expect(findingProperties.title).toMatchObject({ minLength: 1 });
    expect(findingProperties.line).toMatchObject({ type: "integer", minimum: 1 });
  });

  it("os textos do achado no schema do juiz têm o mesmo limite de tamanho do zod da ferramenta: o achado julgado não quebra no passo 3", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: {
        findings: { items: { properties: { title: object; problem: object; fix: object; file: object; proof: { properties: object } } } };
      };
    };
    const fleetFinding = judgeSchema.properties.findings.items.properties;
    const toolFinding = analysisFindingFields.shape;
    const toolProof = toolFinding.proof.unwrap().shape;
    expect(fleetFinding.title).toMatchObject({ maxLength: toolFinding.title.maxLength });
    expect(fleetFinding.problem).toMatchObject({ maxLength: toolFinding.problem.unwrap().maxLength });
    expect(fleetFinding.fix).toMatchObject({ maxLength: toolFinding.fix.unwrap().maxLength });
    expect(fleetFinding.file).toMatchObject({ maxLength: toolFinding.file.unwrap().maxLength });
    expect(fleetFinding.proof.properties).toMatchObject({
      ref: { maxLength: toolProof.ref.maxLength },
      detail: { maxLength: toolProof.detail.unwrap().maxLength },
    });
  });

  it("o resumo, o motivo da dimensão pulada e a lista de achados da frota têm os limites do zod do relatório: o passo 3 não recusa o que a frota devolveu", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const briefSchema = calls.find((call) => call.opts.phase === "Contexto")!.opts.schema as {
      properties: { summary: object; dimensions: { items: { properties: { reason: object } } } };
    };
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: object };
    };
    const toolReport = analysisReportInput.innerType().shape;
    expect(briefSchema.properties.summary).toMatchObject({
      minLength: toolReport.summary.minLength, maxLength: toolReport.summary.maxLength,
    });
    expect(briefSchema.properties.dimensions.items.properties.reason)
      .toMatchObject({ maxLength: toolReport.dimensions.element.shape.reason.unwrap().maxLength });
    expect(judgeSchema.properties.findings).toMatchObject({ maxItems: toolReport.findings._def.maxLength?.value });
  });

  it("problem vazio ou só com espaços não passa no schema do juiz, como não passa no trim da ferramenta", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: { items: { properties: { problem: { minLength?: number; pattern?: string } } } } };
    };
    const problemSchema = judgeSchema.properties.findings.items.properties.problem;
    expect(problemSchema.minLength).toBe(1);
    expect(new RegExp(problemSchema.pattern ?? "").test("   ")).toBe(false);
  });

  it("fix só com espaços não passa no schema do juiz, como não passa no trim da ferramenta", async () => {
    const { calls } = await runFleet(confirmOneFindingUpToJudge);
    const judgeSchema = calls.find((call) => call.opts.phase === "Julgamento")!.opts.schema as {
      properties: { findings: { items: { properties: { fix: { pattern: string } } } } };
    };
    const fixPattern = new RegExp(judgeSchema.properties.findings.items.properties.fix.pattern);
    expect(fixPattern.test("   ")).toBe(false);
    expect(fixPattern.test("troque o filtro")).toBe(true);
  });

  it.each([
    ["sha de 40 hex em maiúsculas", "D".repeat(40)],
    ["sha de 64 hex (repositório SHA-256)", "e".repeat(64)],
  ])("aceita o mesmo sha que a ferramenta do relatório aceita: %s", async (_case, headSha) => {
    const { calls } = await runFleet(async (_prompt, opts) => (opts.phase === "Contexto" ? brief(ONLY_CORRECTNESS) : { findings: [] }), {
      ...VALID_ARGS, headSha,
    });
    expect(calls.some((call) => call.opts.phase === "Contexto")).toBe(true);
  });

  it.each([
    ["args em texto (JSON stringificado)", JSON.stringify(VALID_ARGS)],
    ["sha ainda com o marcador do prompt", { ...VALID_ARGS, headSha: "<sha do passo 1>" }],
    ["sem a base", { ...VALID_ARGS, base: "" }],
    ["número da PR que não é inteiro", { ...VALID_ARGS, prNumber: "7" }],
    ["sinceSha que não é um sha completo", { ...VALID_ARGS, sinceSha: "abc1234" }],
  ])("args inválido (%s) derruba a frota antes de chamar qualquer agente", async (_case, fleetArgs) => {
    const agentCalls: string[] = [];
    await expect(runFleet(async (prompt) => {
      agentCalls.push(prompt);
      return null;
    }, fleetArgs)).rejects.toThrow(/args/);
    expect(agentCalls).toEqual([]);
  });

  describe("consolidação dos achados antes da verificação", () => {
    const lockedPackaging = (dimension: string, line: number) => ({
      ...scenarioFinding(`embalagem travada só na tela (visto por ${dimension})`),
      file: "service.js", line, proof: { kind: "scenario", ref: `service.js:${line}`, detail: `cenário de ${dimension}` },
    });
    const sameLineDistinct = [
      { ...scenarioFinding("histórico conta entrada estornada"), file: "service.js", line: 880 },
      { ...scenarioFinding("histórico perdeu as pernas de transferência"), file: "service.js", line: 880 },
    ];
    const reviewByDimension: Record<string, object[]> = {
      "revisão: correctness": [lockedPackaging("correctness", 2090), sameLineDistinct[0]!],
      "revisão: security": [lockedPackaging("security", 2060)],
      "revisão: tests": [sameLineDistinct[1]!],
    };
    const threeDimensions = { ...ONLY_CORRECTNESS, security: true, tests: true };
    const groupsOf = (groups: { title: string; members: string[] }[]) => ({ findings: groups });
    const packagingMerged = groupsOf([
      { title: "embalagem e fator travados só na tela", members: ["c1", "c3"] },
      { title: "histórico conta entrada estornada", members: ["c2"] },
      { title: "histórico perdeu as pernas de transferência", members: ["c4"] },
    ]);
    const fleetWithConsolidation = (consolidation: unknown, verdictFor: (prompt: string) => unknown = () => ({ confirmed: true, evidence: "- conferido" })) =>
      runFleet(async (prompt, opts) => {
        if (opts.phase === "Contexto") return brief(threeDimensions);
        if (opts.phase === "Revisão") return { findings: reviewByDimension[opts.label!] ?? [] };
        if (opts.phase === "Consolidação") return consolidation;
        if (opts.phase === "Verificação") return verdictFor(prompt);
        return { findings: [] };
      });
    const callsIn = (calls: { prompt: string; opts: AgentOpts }[], phase: string) => calls.filter((call) => call.opts.phase === phase);

    it("a consolidação roda uma vez, depois de todas as revisões, com cada achado de cada dimensão identificado", async () => {
      const { calls } = await fleetWithConsolidation(groupsOf([
        { title: "a", members: ["c1"] }, { title: "b", members: ["c2"] }, { title: "c", members: ["c3"] }, { title: "d", members: ["c4"] },
      ]));
      const consolidationCalls = callsIn(calls, "Consolidação");
      expect(consolidationCalls).toHaveLength(1);
      const consolidationIndex = calls.indexOf(consolidationCalls[0]!);
      expect(calls.slice(consolidationIndex).some((call) => call.opts.phase === "Revisão")).toBe(false);
      for (const id of ["c1", "c2", "c3", "c4"]) expect(consolidationCalls[0]!.prompt).toContain(`${id} [revisão: `);
      expect(consolidationCalls[0]!.prompt).toContain("embalagem travada só na tela (visto por security)");
      expect(consolidationCalls[0]!.prompt).toContain("histórico perdeu as pernas de transferência");
    });

    it("o mesmo defeito visto por duas dimensões, em linhas diferentes, é verificado uma vez só, com o achado de cada revisor no pedido", async () => {
      const { calls } = await fleetWithConsolidation(packagingMerged);
      const verifications = callsIn(calls, "Verificação");
      expect(verifications).toHaveLength(3);
      const packagingVerification = verifications.find((call) => call.opts.label === "verificação: correctness · embalagem e fator travados só na tela")!;
      expect(packagingVerification.prompt).toContain("cenário de correctness");
      expect(packagingVerification.prompt).toContain("cenário de security");
      expect(packagingVerification.prompt).toContain("service.js:2090");
      expect(packagingVerification.prompt).toContain("service.js:2060");
    });

    it("achados parecidos mas distintos, no mesmo arquivo e linha, que a consolidação separa, são verificados cada um", async () => {
      const { calls } = await fleetWithConsolidation(packagingMerged);
      const historyVerifications = callsIn(calls, "Verificação").filter((call) => call.opts.label!.includes("histórico"));
      expect(historyVerifications.map((call) => call.opts.label)).toEqual([
        "verificação: correctness · histórico conta entrada estornada",
        "verificação: tests · histórico perdeu as pernas de transferência",
      ]);
      expect(historyVerifications[0]!.prompt).not.toContain("pernas de transferência");
    });

    it("o juiz recebe o grupo confirmado como um achado, com o achado de cada revisor e a evidência da verificação", async () => {
      const { calls } = await fleetWithConsolidation(packagingMerged, (prompt) => ({ confirmed: prompt.includes("embalagem"), evidence: "- a linha 2060 só confere o produto" }));
      const judgePrompt = callsIn(calls, "Julgamento")[0]!.prompt;
      const confirmedList = judgePrompt.split("Achados confirmados pela verificação, de todas as dimensões:\n")[1]!.split("\nJunte os repetidos")[0]!;
      expect(confirmedList.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);
      expect(confirmedList).toContain("embalagem e fator travados só na tela");
      expect(confirmedList).toContain("[revisão: correctness]");
      expect(confirmedList).toContain("[revisão: security]");
      expect(confirmedList).toContain("cenário de correctness");
      expect(confirmedList).toContain("cenário de security");
      expect(confirmedList).toContain("    - a linha 2060 só confere o produto");
    });

    it("grupo derrubado conta como um derrubado, e grupo sem veredito deixa cada achado dele como não verificado na sua dimensão", async () => {
      const { fleetResult } = await fleetWithConsolidation(groupsOf([
        { title: "embalagem e fator travados só na tela", members: ["c1", "c3"] },
        { title: "histórico unificado", members: ["c2", "c4"] },
      ]), (prompt) => (prompt.includes("embalagem") ? { confirmed: false, evidence: "- o servidor barra" } : null));
      expect(fleetResult.refutedCount).toBe(1);
      expect(fleetResult.dimensions).toContainEqual(expect.objectContaining({ key: "correctness", unverifiedCount: 1 }));
      expect(fleetResult.dimensions).toContainEqual(expect.objectContaining({ key: "tests", unverifiedCount: 1 }));
      expect(fleetResult.dimensions).toContainEqual({ key: "security", status: "ran" });
    });

    it.each([
      ["não responde", null, "o agente de consolidação não respondeu"],
      ["deixa um achado de fora", groupsOf([{ title: "a", members: ["c1", "c3"] }, { title: "b", members: ["c2"] }]), "deixou achado de fora (c4)"],
      [
        "põe um achado em dois grupos",
        groupsOf([{ title: "a", members: ["c1", "c3"] }, { title: "b", members: ["c2", "c3"] }, { title: "c", members: ["c4"] }]),
        "pôs achado em mais de um grupo (c3)",
      ],
      [
        "cita um achado que não existe",
        groupsOf([{ title: "a", members: ["c1", "c3", "c9"] }, { title: "b", members: ["c2"] }, { title: "c", members: ["c4"] }]),
        "citou achado que não existe (c9)",
      ],
      [
        "devolve um grupo vazio",
        groupsOf([{ title: "a", members: ["c1", "c3"] }, { title: "vazio", members: [] }, { title: "b", members: ["c2"] }, { title: "c", members: ["c4"] }]),
        "devolveu grupo sem achado (vazio)",
      ],
    ])("consolidação que %s não perde achado: cada um é verificado sozinho e o log diz o motivo", async (_case, consolidation, expectedReason) => {
      const { calls, logs } = await fleetWithConsolidation(consolidation);
      expect(callsIn(calls, "Verificação")).toHaveLength(4);
      expect(logs).toContain(`consolidação: ${expectedReason}; cada achado é verificado sozinho`);
    });

    it("a consolidação só junta o mesmo defeito: no mesmo arquivo e linha, causa ou correção diferente fica separada, e na dúvida também", async () => {
      const { calls } = await fleetWithConsolidation(packagingMerged);
      const consolidationPrompt = callsIn(calls, "Consolidação")[0]!.prompt;
      expect(consolidationPrompt).toContain("Junte dois achados só quando são o mesmo defeito: a mesma causa, e a mesma correção resolve os dois");
      expect(consolidationPrompt).toContain("mesmo arquivo e linha com causa ou correção diferente ficam separados; na dúvida, separados");
      expect(consolidationPrompt).toContain("Não julgue se os achados procedem");
    });

    it("com um achado só, não há o que consolidar e a consolidação não roda", async () => {
      const { calls } = await runFleet(confirmOneFindingUpToJudge);
      expect(callsIn(calls, "Consolidação")).toEqual([]);
      expect(callsIn(calls, "Verificação")).toHaveLength(1);
    });
  });

  it("contexto que não responde derruba a frota com erro", async () => {
    await expect(runFleet(async () => null)).rejects.toThrow(/contexto/);
  });

  it("juiz que não responde derruba a frota com erro", async () => {
    await expect(runFleet(async (_prompt, opts) => {
      if (opts.phase === "Contexto") return brief(ONLY_CORRECTNESS);
      if (opts.phase === "Revisão") return { findings: [scenarioFinding("x")] };
      if (opts.phase === "Verificação") return { confirmed: true, evidence: "e" };
      return null;
    })).rejects.toThrow(/juiz/);
  });
});

describe("plantio do script da frota no runner", () => {
  it("grava no caminho que o prompt da análise usa, por heredoc sem expansão e troca atômica", () => {
    const script = buildPlantPrAnalysisWorkflowScript("vibehub-runner", "export const meta = { name: 'x' }\nreturn $HOME");
    expect(script).toContain("docker exec -i 'vibehub-runner' bash -s");
    expect(script).toContain("<<'VIBEHUB_PR_ANALYSIS_WORKFLOW_SRC'");
    expect(script).toContain("return $HOME");
    expect(script).toContain(`mv -f "$tmp" '${PR_ANALYSIS_WORKFLOW_PATH}'`);
  });
});
