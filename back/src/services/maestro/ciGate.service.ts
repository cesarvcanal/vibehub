import { githubClient } from "../github/client.js";
import { pullRequestTriggerService, type PullRequestActivity } from "../github/pullRequestTrigger.service.js";
import type { WorkflowRun } from "../github/workflowRun.types.js";
import type { GateResult } from "./verify.service.js";

const UNTESTED_RUN_CONCLUSIONS = new Set(["skipped", "neutral"]);
const PASSED_RUN_CONCLUSIONS = new Set(["success", ...UNTESTED_RUN_CONCLUSIONS]);
const FIRST_ATTEMPT = 1;
export const CI_POLL_MS = 30_000;
export const CI_START_GRACE_MS = 10 * 60_000;

export interface CiTarget {
  token: string;
  repo: string;
  prNumber: number;
  base: string;
  sha: string;
}

export const ciGateService = {
  async readCiVerdict(target: CiTarget): Promise<GateResult> {
    const commit = target.sha.slice(0, 7);
    const runs = await githubClient.listWorkflowRuns(target.token, target.repo, target.sha);
    if (!(await ciGateService.hasCiStarted(target, runs))) {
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
    const rerunFailure = await ciGateService.rerunFailedRuns(target.token, target.repo, failedRuns);
    if (rerunFailure !== null) {
      return { passed: false, output: `o CI do GitHub ficou vermelho no commit ${commit} (${failedList}) e não foi re-rodado: ${rerunFailure}` };
    }
    return {
      passed: false, pending: true,
      output: `o CI do GitHub falhou no commit ${commit}; re-rodando uma vez os jobs que falharam: ${ciGateService.listRunNames(failedRuns)}`,
    };
  },

  async awaitCiVerdict(target: CiTarget, deadline: number): Promise<GateResult> {
    const verdict = await ciGateService.readCiVerdict(target);
    if (!verdict.pending) return verdict;
    if (Date.now() + CI_POLL_MS > deadline) {
      return { passed: false, notRun: true, output: `${verdict.output}; o prazo de espera pelo CI acabou antes do resultado` };
    }
    await new Promise((resolve) => setTimeout(resolve, CI_POLL_MS));
    return await ciGateService.awaitCiVerdict(target, deadline);
  },

  async rerunFailedRuns(token: string, repoFullName: string, failedRuns: WorkflowRun[]): Promise<string | null> {
    for (const run of failedRuns) {
      const failure = await githubClient.rerunFailedJobs(token, repoFullName, run.id).then(() => null, (err: unknown) => (err as Error).message);
      if (failure !== null) return failure;
    }
    return null;
  },

  async hasCiStarted(target: CiTarget, runs: WorkflowRun[]): Promise<boolean> {
    if (runs.some((run) => run.event === "pull_request" || run.status !== "completed")) return true;
    const pushRanTests = runs.some((run) => run.event === "push" && !UNTESTED_RUN_CONCLUSIONS.has(run.conclusion ?? ""));
    return pushRanTests && !(await ciGateService.isPullRequestCiExpected(target));
  },

  async isPullRequestCiExpected({ token, repo, prNumber, base }: CiTarget): Promise<boolean> {
    const [workflowTexts, openedAt] = await Promise.all([
      githubClient.readPullRequestWorkflowTexts(token, repo, prNumber),
      githubClient.readPullRequestOpenedAt(token, repo, prNumber),
    ]);
    const isRecentlyOpened = Date.now() - openedAt < CI_START_GRACE_MS;
    const expectedActivities: PullRequestActivity[] = isRecentlyOpened ? ["synchronize", "opened"] : ["synchronize"];
    const expectedTriggers = workflowTexts.map(pullRequestTriggerService.parsePullRequestTrigger)
      .filter((trigger) => trigger !== null)
      .filter((trigger) => expectedActivities.some((activity) => pullRequestTriggerService.runsOnActivity(trigger, activity, base)));
    if (expectedTriggers.length === 0) return false;
    if (expectedTriggers.some((trigger) => !pullRequestTriggerService.hasFileFilter(trigger))) return true;
    const changedFiles = await githubClient.listPullRequestFiles(token, repo, prNumber);
    return expectedTriggers.some((trigger) => pullRequestTriggerService.matchesChangedFiles(trigger, changedFiles));
  },

  listRunNames(runs: WorkflowRun[]): string {
    return runs.map((run) => run.name).join(", ");
  },
};
