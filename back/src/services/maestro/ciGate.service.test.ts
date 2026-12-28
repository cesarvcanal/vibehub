import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CI_POLL_MS, ciGateService } from "./ciGate.service.js";

const SHA = "abcdef1".padEnd(40, "0");

interface RunRow { id: number; name: string; status: string; conclusion: string | null; run_attempt: number; event: string }

function stubGithub(rows: RunRow[], rerunStatus = 201) {
  const fetchMock = vi.fn(async (url: string) => url.includes("/rerun-failed-jobs")
    ? new Response(null, { status: rerunStatus })
    : new Response(JSON.stringify({
      workflow_runs: rows.map((row) => ({ ...row, html_url: `https://github.com/octocat/hello/actions/runs/${row.id}` })),
    }), { status: 200 }));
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
    const verdict = await ciGateService.readCiVerdict("tok", "octocat/hello", SHA);
    expect(verdict).toMatchObject({ passed: false, pending: true });
    expect(verdict.output).toMatch(output);
  });

  it("verde quando todo workflow do commit terminou em sucesso, pulado ou neutro", async () => {
    stubGithub([
      { id: 1, name: "CI", status: "completed", conclusion: "success", run_attempt: 1, event: "pull_request" },
      { id: 2, name: "Docs", status: "completed", conclusion: "skipped", run_attempt: 1, event: "pull_request" },
      { id: 3, name: "Lint", status: "completed", conclusion: "neutral", run_attempt: 2, event: "pull_request" },
    ]);
    const verdict = await ciGateService.readCiVerdict("tok", "octocat/hello", SHA);
    expect(verdict).toEqual({ passed: true, output: "CI do GitHub verde no commit abcdef1 (CI, Docs, Lint)" });
  });

  it("primeira falha re-roda os jobs que falharam uma vez e espera", async () => {
    const fetchMock = stubGithub([
      { id: 1, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, event: "pull_request" },
      { id: 2, name: "Docs", status: "completed", conclusion: "success", run_attempt: 1, event: "pull_request" },
    ]);
    const verdict = await ciGateService.readCiVerdict("tok", "octocat/hello", SHA);
    expect(verdict).toMatchObject({ passed: false, pending: true });
    expect(verdict.output).toMatch(/re-rodando uma vez.*CI/);
    expect(rerunCalls(fetchMock)).toEqual(["https://api.github.com/repos/octocat/hello/actions/runs/1/rerun-failed-jobs"]);
  });

  it.each(["failure", "cancelled", "timed_out"])("falha (%s) depois de já re-rodado recusa citando o workflow, sem re-rodar de novo", async (conclusion) => {
    const fetchMock = stubGithub([{ id: 9, name: "CI", status: "completed", conclusion, run_attempt: 2, event: "pull_request" }]);
    const verdict = await ciGateService.readCiVerdict("tok", "octocat/hello", SHA);
    expect(verdict.passed).toBe(false);
    expect(verdict).not.toHaveProperty("pending");
    expect(verdict.output).toContain("CI (https://github.com/octocat/hello/actions/runs/9)");
    expect(rerunCalls(fetchMock)).toEqual([]);
  });

  it("esperando o veredito, volta a ler o CI até ele terminar", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const fetchMock = stubGithub([{ id: 1, name: "CI", status: "in_progress", conclusion: null, run_attempt: 1, event: "pull_request" }]);
    const verdict = ciGateService.awaitCiVerdict("tok", "octocat/hello", SHA, Date.now() + 10 * 60_000);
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
    const verdict = ciGateService.awaitCiVerdict("tok", "octocat/hello", SHA, Date.now() + CI_POLL_MS / 2);
    expect(await verdict).toMatchObject({ passed: false, notRun: true });
  });

  it("sem permissão para re-rodar, recusa dizendo o que falta", async () => {
    stubGithub([{ id: 1, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, event: "pull_request" }], 403);
    const verdict = await ciGateService.readCiVerdict("tok", "octocat/hello", SHA);
    expect(verdict.passed).toBe(false);
    expect(verdict).not.toHaveProperty("pending");
    expect(verdict.output).toMatch(/Actions/);
  });
});
