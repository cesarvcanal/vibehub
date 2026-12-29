import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CI_POLL_MS, CI_START_GRACE_MS, ciGateService, type CiTarget } from "./ciGate.service.js";

const SHA = "abcdef1".padEnd(40, "0");
const TARGET: CiTarget = { token: "tok", repo: "octocat/hello", prNumber: 7, base: "main", sha: SHA };

interface RunRow { id: number; name: string; status: string; conclusion: string | null; run_attempt: number; event: string }

const BASE_WORKFLOW_TEXT = "on: [push, pull_request]\n";

const TEST_MERGE_SHA = "f".repeat(40);

interface RepoStub {
  rerunStatus?: number; workflowText?: string; changedFiles?: string[]; prOpenedAt?: number; workflowState?: string; mergeable?: boolean | null;
}

function stubGithub(rows: RunRow[], {
  rerunStatus = 201, workflowText = "on: pull_request\n", changedFiles = [], prOpenedAt = 0, workflowState = "active", mergeable = true,
}: RepoStub = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes("/rerun-failed-jobs")) return new Response(null, { status: rerunStatus });
    if (url.includes("/contents/.github/workflows?")) return Response.json([{ type: "file", name: "ci.yml", path: ".github/workflows/ci.yml" }]);
    if (url.includes("/contents/.github/workflows/ci.yml?")) {
      const textAtRef = url.endsWith(`?ref=${TEST_MERGE_SHA}`) ? workflowText : BASE_WORKFLOW_TEXT;
      return Response.json({ content: Buffer.from(textAtRef).toString("base64") });
    }
    if (url.includes("/actions/workflows?")) return Response.json({ workflows: [{ path: ".github/workflows/ci.yml", state: workflowState }] });
    if (url.endsWith("/pulls/7")) {
      return Response.json({ created_at: new Date(prOpenedAt).toISOString(), mergeable, merge_commit_sha: mergeable ? TEST_MERGE_SHA : null });
    }
    if (url.includes("/pulls/7/files?")) return Response.json(changedFiles.map((filename) => ({ filename })));
    return Response.json({ workflow_runs: rows.map((row) => ({ ...row, html_url: `https://github.com/octocat/hello/actions/runs/${row.id}` })) });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function rerunCalls(fetchMock: ReturnType<typeof stubGithub>): string[] {
  return fetchMock.mock.calls.map(([url]) => url).filter((url) => url.includes("/rerun-failed-jobs"));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("ciGateService.readCiVerdict", () => {
  it.each([
    ["o CI ainda não começou no commit", [], /ainda não começou/],
    [
      "só um workflow de push terminou verde e o do PR nem começou",
      [{ id: 1, name: "Deploy", status: "completed", conclusion: "success", run_attempt: 1, event: "push" }],
      /ainda não começou/,
    ],
    ["um workflow ainda roda", [{ id: 1, name: "CI", status: "in_progress", conclusion: null, run_attempt: 1, event: "pull_request" }], /rodando.*CI/],
  ])("pendente quando %s, nunca verde", async (_case, rows, output) => {
    stubGithub(rows);
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toMatchObject({ passed: false, pending: true });
    expect(verdict.output).toMatch(output);
  });

  it("verde quando todo workflow do commit terminou em sucesso, pulado ou neutro", async () => {
    stubGithub([
      { id: 1, name: "CI", status: "completed", conclusion: "success", run_attempt: 1, event: "pull_request" },
      { id: 2, name: "Docs", status: "completed", conclusion: "skipped", run_attempt: 1, event: "pull_request" },
      { id: 3, name: "Lint", status: "completed", conclusion: "neutral", run_attempt: 2, event: "pull_request" },
    ]);
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toEqual({ passed: true, output: "CI do GitHub verde no commit abcdef1 (CI, Docs, Lint)" });
  });

  const PUSH_RUN = { id: 1, name: "Testes", status: "completed", conclusion: "success", run_attempt: 1, event: "push" };

  it.each([
    ["só roda na abertura do PR", "on:\n  pull_request:\n    types: [opened]\n", []],
    ["não vale para a branch de destino", "on:\n  pull_request:\n    branches: [release]\n", []],
    ["não vale para os arquivos do PR", "on:\n  pull_request:\n    paths: ['docs/**']\n", ["src/a.ts"]],
  ])("workflow de PR que %s: vale a verificação do envio que ficou verde", async (_case, workflowText, changedFiles) => {
    stubGithub([PUSH_RUN], { workflowText, changedFiles });
    expect(await ciGateService.readCiVerdict(TARGET)).toEqual({ passed: true, output: "CI do GitHub verde no commit abcdef1 (Testes)" });
  });

  it("workflow de PR que vale para os arquivos do PR e não rodou: o envio verde não basta", async () => {
    stubGithub([PUSH_RUN], { workflowText: "on:\n  pull_request:\n    paths: ['src/**']\n", changedFiles: ["src/a.ts"] });
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: false, pending: true });
  });

  it.each(["skipped", "neutral"])("workflow de PR que não vale e execução do envio que não testou nada (%s): recusa na hora, dizendo que os testes foram pulados", async (conclusion) => {
    stubGithub([{ ...PUSH_RUN, conclusion }], { workflowText: "on:\n  pull_request:\n    types: [labeled]\n" });
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toEqual({ passed: false, output: expect.stringMatching(/pulou.*Testes.*nenhum teste rodou/) });
  });

  it("execução do envio pulada com o workflow de PR valendo: espera o CI do PR", async () => {
    stubGithub([{ ...PUSH_RUN, conclusion: "skipped" }]);
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: false, pending: true });
  });

  it("envio verde enquanto o GitHub ainda calcula o PR combinado com a base: espera, porque ainda não há como saber quais workflows de PR valem", async () => {
    stubGithub([PUSH_RUN], { mergeable: null });
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toMatchObject({ passed: false, pending: true });
    expect(verdict.output).toMatch(/ainda calcula/);
  });

  it.each([
    ["o envio verde", [PUSH_RUN]],
    ["o envio pulado", [{ ...PUSH_RUN, conclusion: "skipped" }]],
    ["nenhuma execução, que o GitHub nem dispara em conflito", []],
  ])("PR em conflito com a base e %s: recusa na hora dizendo o conflito, sem esperar o CI", async (_case, rows) => {
    stubGithub(rows, { mergeable: false });
    expect(await ciGateService.readCiVerdict(TARGET)).toEqual({ passed: false, conflict: true, output: expect.stringContaining("conflito com main") });
  });

  it.each([
    ["em conflito com a base", false],
    ["ainda sendo combinado com a base", null],
    ["que ainda espera o CI do PR", true],
  ])("envio vermelho num PR %s: o vermelho aparece na hora", async (_case, mergeable) => {
    stubGithub([{ ...PUSH_RUN, conclusion: "failure", run_attempt: 2 }], { mergeable });
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toEqual({ passed: false, output: expect.stringMatching(/vermelho.*Testes/) });
  });

  describe("workflow de PR que só roda na abertura", () => {
    const workflowText = "on:\n  pull_request:\n    types: [opened, ready_for_review]\n";

    it("PR recém-aberto: espera a execução da abertura, que o GitHub pode ainda não ter registrado", async () => {
      stubGithub([PUSH_RUN], { workflowText, prOpenedAt: Date.now() - CI_START_GRACE_MS / 2 });
      expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: false, pending: true });
    });

    it("PR aberto há mais tempo que o prazo de início: vale a verificação do envio", async () => {
      stubGithub([PUSH_RUN], { workflowText, prOpenedAt: Date.now() - CI_START_GRACE_MS });
      expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: true });
    });
  });

  it("PR que tira o gatilho de pull_request do workflow: vale o PR combinado com a base, não a base", async () => {
    stubGithub([PUSH_RUN], { workflowText: "on: push\n" });
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: true });
  });

  it.each(["disabled_manually", "disabled_inactivity"])("workflow de PR desativado no GitHub (%s) não é exigido", async (workflowState) => {
    stubGithub([PUSH_RUN], { workflowState });
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: true });
  });

  it("workflow de PR que não vale e só uma execução disparada à mão: não conta como verificação do envio", async () => {
    stubGithub([{ ...PUSH_RUN, event: "workflow_dispatch" }], { workflowText: "on:\n  pull_request:\n    types: [opened]\n" });
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: false, pending: true });
  });

  it("verificação do envio ainda rodando: espera sem reler os workflows do repositório", async () => {
    const fetchMock = stubGithub([{ ...PUSH_RUN, status: "in_progress", conclusion: null }]);
    expect(await ciGateService.readCiVerdict(TARGET)).toMatchObject({ passed: false, pending: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("verificação do envio vermelha continua recusando, mesmo com o workflow de PR sem valer", async () => {
    stubGithub([{ ...PUSH_RUN, conclusion: "failure", run_attempt: 2 }], { workflowText: "on:\n  pull_request:\n    types: [opened]\n" });
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict.passed).toBe(false);
    expect(verdict).not.toHaveProperty("pending");
  });

  it("primeira falha re-roda os jobs que falharam uma vez e espera", async () => {
    const fetchMock = stubGithub([
      { id: 1, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, event: "pull_request" },
      { id: 2, name: "Docs", status: "completed", conclusion: "success", run_attempt: 1, event: "pull_request" },
    ]);
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict).toMatchObject({ passed: false, pending: true });
    expect(verdict.output).toMatch(/re-rodando uma vez.*CI/);
    expect(rerunCalls(fetchMock)).toEqual(["https://api.github.com/repos/octocat/hello/actions/runs/1/rerun-failed-jobs"]);
  });

  it.each(["failure", "cancelled", "timed_out"])("falha (%s) depois de já re-rodado recusa citando o workflow, sem re-rodar de novo", async (conclusion) => {
    const fetchMock = stubGithub([{ id: 9, name: "CI", status: "completed", conclusion, run_attempt: 2, event: "pull_request" }]);
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict.passed).toBe(false);
    expect(verdict).not.toHaveProperty("pending");
    expect(verdict.output).toContain("CI (https://github.com/octocat/hello/actions/runs/9)");
    expect(rerunCalls(fetchMock)).toEqual([]);
  });

  it("esperando o veredito, volta a ler o CI até ele terminar", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const fetchMock = stubGithub([{ id: 1, name: "CI", status: "in_progress", conclusion: null, run_attempt: 1, event: "pull_request" }]);
    const verdict = ciGateService.awaitCiVerdict(TARGET, Date.now() + 10 * 60_000);
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    stubGithub([{ id: 1, name: "CI", status: "completed", conclusion: "success", run_attempt: 1, event: "pull_request" }]);
    await vi.advanceTimersByTimeAsync(CI_POLL_MS);
    expect(await verdict).toMatchObject({ passed: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("esperando o veredito, desiste no prazo sem chamar o CI de vermelho", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    stubGithub([]);
    const verdict = ciGateService.awaitCiVerdict(TARGET, Date.now() + CI_POLL_MS / 2);
    expect(await verdict).toMatchObject({ passed: false, notRun: true });
  });

  it("sem permissão para re-rodar, recusa dizendo o que falta", async () => {
    stubGithub([{ id: 1, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, event: "pull_request" }], { rerunStatus: 403 });
    const verdict = await ciGateService.readCiVerdict(TARGET);
    expect(verdict.passed).toBe(false);
    expect(verdict).not.toHaveProperty("pending");
    expect(verdict.output).toMatch(/Actions/);
  });
});
