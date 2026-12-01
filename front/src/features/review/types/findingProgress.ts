export type FindingProgress =
  | "with_human"
  | "contested"
  | "answered"
  | "unanswered"
  | "claimed_fixed"
  | "fixed"
  | "closed"
  | "refuted";

export interface FindingProgressSummary {
  standing: number;
  withHuman: number;
  stuck: number;
  questions: number;
  unanswered: number;
  contested: number;
  answered: number;
  claimedFixed: number;
  fixed: number;
  closed: number;
  refuted: number;
  newInLastCheck: number;
}

export interface FindingOrigin {
  round: number;
  extraCheck?: number;
  sha?: string;
}
