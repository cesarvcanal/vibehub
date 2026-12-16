export type BranchPrState = "open" | "draft" | "merged" | "closed";

export type BranchPrChecksState = "passed" | "failed" | "pending";

export interface BranchPrChecks {
  state: BranchPrChecksState;
  passed: number;
  total: number;
}

export interface BranchPr {
  number: number;
  title: string;
  url: string;
  state: BranchPrState;
  head: string;
  base: string;
  checks?: BranchPrChecks;
}

export type BranchPrKind = "workBranch" | "sourceBranch";

export type CardBranchPr =
  | { kind: null }
  | { kind: BranchPrKind; pr: BranchPr | null };
