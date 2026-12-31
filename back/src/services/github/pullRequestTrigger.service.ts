import { parse } from "yaml";

type FilterValue = string | string[];

export interface PullRequestTrigger {
  types?: FilterValue;
  branches?: FilterValue;
  "branches-ignore"?: FilterValue;
  paths?: FilterValue;
  "paths-ignore"?: FilterValue;
}

const PULL_REQUEST_EVENT = "pull_request";
const DEFAULT_ACTIVITY_TYPES = ["opened", "synchronize", "reopened"];

export type PullRequestActivity = "opened" | "synchronize";

export const pullRequestTriggerService = {
  parsePullRequestTrigger(workflowText: string): PullRequestTrigger | null {
    const workflow = parse(workflowText, { schema: "failsafe" }) as { on?: FilterValue | Record<string, PullRequestTrigger | ""> } | null;
    if (!workflow?.on) return null;
    const { on } = workflow;
    if (typeof on === "string" || Array.isArray(on)) return [on].flat().includes(PULL_REQUEST_EVENT) ? {} : null;
    return PULL_REQUEST_EVENT in on ? on[PULL_REQUEST_EVENT] || {} : null;
  },

  runsOnActivity(trigger: PullRequestTrigger, activity: PullRequestActivity, base: string): boolean {
    const activityTypes = [trigger.types ?? DEFAULT_ACTIVITY_TYPES].flat();
    return activityTypes.includes(activity) && pullRequestTriggerService.passesFilter(base, trigger.branches, trigger["branches-ignore"]);
  },

  hasFileFilter(trigger: PullRequestTrigger): boolean {
    return trigger.paths !== undefined || trigger["paths-ignore"] !== undefined;
  },

  matchesChangedFiles(trigger: PullRequestTrigger, changedFiles: string[]): boolean {
    return changedFiles.some((file) => pullRequestTriggerService.passesFilter(file, trigger.paths, trigger["paths-ignore"]));
  },

  passesFilter(name: string, included: FilterValue | undefined, ignored: FilterValue | undefined): boolean {
    if (included !== undefined) return pullRequestTriggerService.matchesPatterns(name, [included].flat());
    return ignored === undefined || !pullRequestTriggerService.matchesPatterns(name, [ignored].flat());
  },

  matchesPatterns(name: string, patterns: string[]): boolean {
    const lastMatch = patterns.findLast((pattern) => pullRequestTriggerService.buildPatternRegExp(pattern.replace(/^!/, "")).test(name));
    return lastMatch !== undefined && !lastMatch.startsWith("!");
  },

  buildPatternRegExp(pattern: string): RegExp {
    // external: GitHub filter patterns, where ? and + repeat the preceding character and \ makes the next one literal (docs.github.com, Workflow syntax, "Filter pattern cheat sheet")
    const source = pattern.replace(/\\.|\*\*\/|\*\*|\*|[.^$(){}|]/g, (token) => {
      if (token.startsWith("\\")) return token.slice(1).replace(/\W/, "\\$&");
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      return token === "*" ? "[^/]*" : `\\${token}`;
    });
    return new RegExp(`^${source}$`);
  },
};
