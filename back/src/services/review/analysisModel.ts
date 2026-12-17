import type { Finding, FindingSeverity } from "./model.js";
import type { DeliverReason } from "../maestro/deliver.js";

export const ANALYSIS_DIMENSIONS = ["codeReview", "simplify"] as const;
export const LEGACY_ANALYSIS_DIMENSIONS = ["correctness", "security", "performance", "contracts", "tests", "repoRules"] as const;
export type AnalysisDimension = (typeof ANALYSIS_DIMENSIONS)[number] | (typeof LEGACY_ANALYSIS_DIMENSIONS)[number];

export const ANALYSIS_STAGES = ["analysed", "done", "fleet_unavailable"] as const;
export type AnalysisStage = (typeof ANALYSIS_STAGES)[number];

export const ANALYSIS_SEVERITIES = ["blocking", "improvement", "suggestion", "question"] as const satisfies readonly FindingSeverity[];
export type AnalysisSeverity = (typeof ANALYSIS_SEVERITIES)[number];

export const DIMENSION_RUN_STATUSES = ["ran", "skipped", "not_run"] as const;

export type AnalysisFinding = Pick<Finding, "id" | "title" | "problem" | "file" | "line" | "proof" | "fix" | "scope" | "recommendation"> & {
  severity: AnalysisSeverity;
  dimension: AnalysisDimension;
  fromRound?: number;
} & (
  | { status: "open" }
  | { status: "fixed"; commit: string }
  | { status: "fixed"; prDescriptionChange: string }
  | { status: "decided"; decision: string }
);

export interface AnalysisRoundRequest {
  round: number;
  sinceSha?: string;
  requestedBy: string;
  at: number;
}

export interface AnalysisRoles {
  cardId: string;
  reviewerUserId: string;
  coauthorUserId?: string;
}

export interface DimensionRun {
  key: AnalysisDimension;
  status: (typeof DIMENSION_RUN_STATUSES)[number];
  reason?: string;
  unverifiedCount?: number;
}

export interface AnalysisReport {
  cardId: string;
  prUrl: string;
  prNumber: number;
  analysedSha: string;
  stage: AnalysisStage;
  summary: string;
  dimensions: DimensionRun[];
  findings: AnalysisFinding[];
  refutedCount?: number;
  unavailableReason?: string;
  updatedAt: number;
  round?: number;
  sinceSha?: string;
  deliveredSha?: string;
  nextRound?: AnalysisRoundRequest;
}

export function reportRound(report: AnalysisReport): number {
  return report.round ?? 1;
}

export function nextRoundStartSha(report: AnalysisReport): string {
  return report.deliveredSha ?? report.analysedSha;
}

export interface PrSeen {
  headSha: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  at: number;
}

export function canOpenNextRound(
  report: AnalysisReport,
  situation: { prSeen: PrSeen | undefined; cardConcluded: boolean; prMerged: boolean; reviewerKnown: boolean },
): boolean {
  const { prSeen } = situation;
  const roundIsOver = report.stage === "done" && report.nextRound === undefined;
  const prReadAfterRound = prSeen !== undefined && prSeen.at > report.updatedAt;
  const prHasNewCommits = prReadAfterRound && prSeen.state === "OPEN" && prSeen.headSha !== nextRoundStartSha(report);
  return roundIsOver && prHasNewCommits && !situation.cardConcluded && !situation.prMerged && situation.reviewerKnown;
}

export interface AnalysisMergeRefusal {
  cardId: string;
  analysedSha: string;
  reason: DeliverReason;
  output?: string;
  by: string;
  at: number;
}

export interface AnalysisMergeGate {
  cardId: string;
  analysedSha: string;
  sha?: string;
  state: "running" | "passed" | "failed";
  output?: string;
  at: number;
  noVerifyScript?: true;
}

export const ANALYSIS_STEP_KINDS = ["fixing", "fixed", "recheck"] as const;

export const RECHECK_OUTCOMES = ["clean", "found"] as const;

export type AnalysisStepInput =
  | { kind: "fixing"; findingId: string }
  | { kind: "fixed"; findingId: string; commit: string }
  | { kind: "recheck"; outcome: (typeof RECHECK_OUTCOMES)[number]; note?: string };

export type AnalysisTimelineEvent =
  | AnalysisStepInput
  | { kind: "delivered"; reason: DeliverReason; stopped: boolean; prUrl?: string; output?: string }
  | { kind: "report"; stage: AnalysisStage; fixed: number; decided: number; open: number };

export type AnalysisTimelineEntry = AnalysisTimelineEvent & { cardId: string; analysedSha: string; at: number };

export function reportTimelineEntry(report: AnalysisReport): AnalysisTimelineEntry {
  const countWithStatus = (status: AnalysisFinding["status"]) => report.findings.filter((finding) => finding.status === status).length;
  return {
    kind: "report", stage: report.stage, fixed: countWithStatus("fixed"), decided: countWithStatus("decided"), open: countWithStatus("open"),
    cardId: report.cardId, analysedSha: report.analysedSha, at: report.updatedAt,
  };
}

export type DimensionHealth = "ok" | "attention" | "problem" | "not_run" | "skipped";

function isDimensionAccountedFor(run: DimensionRun | undefined): run is DimensionRun {
  return run !== undefined && run.status !== "not_run";
}

function hasUnverifiedFindings(run: DimensionRun): boolean {
  return (run.unverifiedCount ?? 0) > 0;
}

export function dimensionHealth(report: AnalysisReport, key: AnalysisDimension): DimensionHealth {
  const run = report.dimensions.find((dimension) => dimension.key === key);
  const openFindings = report.findings.filter((finding) => finding.dimension === key && finding.status === "open");
  if (openFindings.some((finding) => finding.severity === "blocking")) return "problem";
  if (!isDimensionAccountedFor(run)) return "not_run";
  if (run.status === "skipped") return "skipped";
  const hasOpenImprovementOrQuestion = openFindings.some((finding) => finding.severity === "question" || finding.severity === "improvement");
  return hasOpenImprovementOrQuestion || hasUnverifiedFindings(run) ? "attention" : "ok";
}

export function isRecordedByLegacyFleet(report: Pick<AnalysisReport, "dimensions">): boolean {
  const legacyKeys: readonly AnalysisDimension[] = LEGACY_ANALYSIS_DIMENSIONS;
  return report.dimensions.some((run) => legacyKeys.includes(run.key));
}

export function expectedDimensions(report: Pick<AnalysisReport, "dimensions">): readonly AnalysisDimension[] {
  return isRecordedByLegacyFleet(report) ? LEGACY_ANALYSIS_DIMENSIONS : ANALYSIS_DIMENSIONS;
}

export function uncheckedDimensions(report: AnalysisReport): AnalysisDimension[] {
  return expectedDimensions(report).filter((key) => {
    const run = report.dimensions.find((dimension) => dimension.key === key);
    return !isDimensionAccountedFor(run) || hasUnverifiedFindings(run);
  });
}

export type AnalysisVerdict = "apt" | "not_apt" | "pending";

export function analysisVerdict(report: AnalysisReport): AnalysisVerdict {
  if (report.stage === "fleet_unavailable") return "not_apt";
  if (report.stage !== "done" || report.nextRound) return "pending";
  const openFindings = report.findings.filter((finding) => finding.status === "open");
  const hasOpenBlocking = openFindings.some((finding) => finding.severity === "blocking");
  const hasOpenQuestion = openFindings.some((finding) => finding.severity === "question");
  return hasOpenBlocking || hasOpenQuestion || uncheckedDimensions(report).length > 0 ? "not_apt" : "apt";
}
