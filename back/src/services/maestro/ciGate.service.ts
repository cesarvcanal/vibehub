import { githubClient } from "../github/client.js";
import type { WorkflowRun } from "../github/workflowRun.types.js";
import type { GateResult } from "./verify.service.js";

const PASSED_RUN_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const FIRST_ATTEMPT = 1;
export const CI_POLL_MS = 30_000;

export const ciGateService = {
  async readCiVerdict(token: string, repoFullName: string, sha: string): Promise<GateResult> {
    const commit = sha.slice(0, 7);
    const runs = await githubClient.listWorkflowRuns(token, repoFullName, sha);
    if (!ciGateService.hasPullRequestRun(runs)) {
      return { passed: false, pending: true, output: `o CI do GitHub ainda não começou no commit ${commit}` };
    }
    const runningRuns = runs.filter((run) => run.status !== "completed");
    if (runningRuns.length > 0) {
      return {
        passed: false, pending: true,
        output: `o CI do GitHub está rodando no commit ${commit}: ${ciGateService.listRunNames(runningRuns)}`,
      };
    }
    const failedRuns = runs.filter((run) => !PASSED_RUN_CONCLUSIONS.has(run.conclusion ?? ""));
    if (failedRuns.length === 0) {
      return { passed: true, output: `CI do GitHub verde no commit ${commit} (${ciGateService.listRunNames(runs)})` };
    }
    const failedList = failedRuns.map((run) => `${run.name} (${run.url})`).join(", ");
    const alreadyRerun = failedRuns.some((run) => run.runAttempt !== FIRST_ATTEMPT);
    if (alreadyRerun) return { passed: false, output: `o CI do GitHub ficou vermelho no commit ${commit}, mesmo re-rodado: ${failedList}` };
    const rerunFailure = await ciGateService.rerunFailedRuns(token, repoFullName, failedRuns);
    if (rerunFailure !== null) {
      return { passed: false, output: `o CI do GitHub ficou vermelho no commit ${commit} (${failedList}) e não foi re-rodado: ${rerunFailure}` };
    }
    return {
      passed: false, pending: true,
      output: `o CI do GitHub falhou no commit ${commit}; re-rodando uma vez os jobs que falharam: ${ciGateService.listRunNames(failedRuns)}`,
    };
  },

  async awaitCiVerdict(token: string, repoFullName: string, sha: string, deadline: number): Promise<GateResult> {
    const verdict = await ciGateService.readCiVerdict(token, repoFullName, sha);
    if (!verdict.pending) return verdict;
    if (Date.now() + CI_POLL_MS > deadline) {
      return { passed: false, notRun: true, output: `${verdict.output}; o prazo de espera pelo CI acabou antes do resultado` };
    }
    await new Promise((resolve) => setTimeout(resolve, CI_POLL_MS));
    return await ciGateService.awaitCiVerdict(token, repoFullName, sha, deadline);
  },

  async rerunFailedRuns(token: string, repoFullName: string, failedRuns: WorkflowRun[]): Promise<string | null> {
    for (const run of failedRuns) {
      const failure = await githubClient.rerunFailedJobs(token, repoFullName, run.id).then(() => null, (err: unknown) => (err as Error).message);
      if (failure !== null) return failure;
    }
    return null;
  },

  hasPullRequestRun(runs: WorkflowRun[]): boolean {
    return runs.some((run) => run.event === "pull_request");
  },

  listRunNames(runs: WorkflowRun[]): string {
    return runs.map((run) => run.name).join(", ");
  },
};
