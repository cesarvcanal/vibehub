import { modelLabelFor } from "../maestro/maestro.js";
import type { WorkflowAgent, WorkflowRun } from "../sdk/workflowProbe.js";

/**
 * PR REVIEW — pure rules. This is where the invariants the server imposes on the reviewer's AI and on
 * the author's live, so the loop does not depend on the prompt's goodwill: blocking only with proof, a
 * closed list from round 2 onwards, and a cap on rounds. No I/O; the orchestrator persists and fires the relays.
 *
 * Severity separates who acts. What has a clear expected behaviour, the author's AI resolves on its own:
 * `blocking` (a bug, with proof) and `improvement` (an improvement in the code the PR touches, preserving
 * rule and behaviour). What requires deciding what the system should do waits for a person: `question`.
 * What is optional waits for a person to choose: `suggestion`. Technical autonomy (how to solve it) is the
 * AI's; a product decision (what the system does) belongs to people.
 */

export const MAX_ROUNDS = 3;

export function roundOfMaxText(round: number): string {
  return round > MAX_ROUNDS ? `${round}, além das ${MAX_ROUNDS} automáticas` : `${round} de ${MAX_ROUNDS}`;
}

export type ReviewPhase = "reviewing" | "fixing" | "ready" | "impasse" | "merged" | "cancelled";
/** Review closed: the PR was merged or the review cancelled. `impasse` is NOT here: it waits for a human. */
export const isReviewClosed = (phase: ReviewPhase): boolean => phase === "merged" || phase === "cancelled";

export type FindingSeverity = "blocking" | "improvement" | "suggestion" | "question" | "refuted";
/**
 * `wontfix`: the author decided not to apply a suggestion or improvement, with the reason (neither of
 * the two blocks; a blocking one does not accept it).
 */
export type FindingStatus = "open" | "fixed" | "contested" | "accepted_risk" | "dropped" | "wontfix";

/** What the author answers about a finding: fixed, disputed (with proof) or, for a suggestion only, will not apply. */
export type AuthorAnswerStatus = "fixed" | "contested" | "wontfix";

export interface AuthorAnswer {
  id: string;
  status: AuthorAnswerStatus;
  commit?: string;
  reply: string;
}

export interface AuthorResponse {
  round: number;
  items: AuthorAnswer[];
  headSha: string;
}

export interface FindingProof {
  kind: "failing_test" | "rule" | "scenario";
  ref: string;
  detail?: string;
}

export const FINDING_SCOPES = ["pr", "outside"] as const;
export type FindingScope = (typeof FINDING_SCOPES)[number];
export const FINDING_RECOMMENDATIONS = ["fix", "leave"] as const;
export type FindingRecommendation = (typeof FINDING_RECOMMENDATIONS)[number];

export interface Finding {
  id: string;
  severity: FindingSeverity;
  title: string;
  /**
   * The problem explained for whoever decides without opening the code: what is wrong and what happens
   * if it stays that way. The title alone did not say that (production, 2026-11-09). Absent in old findings.
   */
  problem?: string;
  file?: string;
  line?: number;
  proof?: FindingProof;
  fix?: string;
  scope?: FindingScope;
  recommendation?: { choice: FindingRecommendation; reason: string };
  status: FindingStatus;
  introducedInRound: number;
  introducedAtSha?: string;
  commit?: string;
  authorReply?: string;
  reviewerReply?: string;
  humanDecision?: "keep" | "accept_risk" | "block" | "drop";
  answerOptions?: string[];
  humanAnswer?: string;
  /**
   * A suggestion a person already told the author to apply (who and when). While it stays open, the
   * panel does not offer "fazer" again and the server refuses the resend: without this, the list sent
   * came back with the same choices and the same thing could be sent to the author twice (production, 2026-11-09).
   * Disappears when the finding changes hands: the author's answer or the reviewer's verdict clears the mark.
   */
  requested?: { by: string; at: number };
}

/**
 * A finding cited in a message, with what that side said about it AT THAT moment: the finding keeps only
 * the latest answer from each side, and the AIs' conversation needs the one from each round.
 */
export interface ReviewEventItem {
  id: string;
  status: FindingStatus;
  reply?: string;
  commit?: string;
  /** The finding was born in this message (the reviewer's round that opened it). */
  isNew?: boolean;
}

export type HeldTurnReason = "outside_fixing_round" | "stale_round" | "repeated_answer";
export type IgnoredAnswerReason = HeldTurnReason | "unknown" | "not_awaiting_author";

export interface IgnoredAnswer {
  id: string;
  reason: IgnoredAnswerReason;
}

export interface ReviewEvent {
  at: number;
  round: number;
  who: "reviewer" | "author" | "system" | "human";
  text: string;
  /** The findings the message is about. Absent in system messages and in those recorded before this field. */
  items?: ReviewEventItem[];
  ignored?: IgnoredAnswer[];
  /** Who did it, in human messages (the username). */
  by?: string;
}

export interface MergeGate {
  sha: string;
  state: "running" | "passed" | "failed";
  /** The output of the gate that failed (already redacted and capped). */
  output?: string;
  at: number;
  /**
   * This failure was already picked up to run again on its own, at the end of an author's turn: the mark
   * that stops two turn endings together from running the gate twice. A failure recorded before `failures`
   * with this mark is from when the automatic retry happened only once, and no longer runs on its own.
   */
  autoRetried?: true;
  /**
   * How many times in a row the gate failed on this commit with the same kind of failure (red checks, or a
   * conflict with the base) since the last human order ("Tentar de novo" resets it); a change of kind starts
   * it again at 1. Carried by `running`. Absent in a failure recorded before the field = 1.
   */
  failures?: number;
  /** The failure went past {@link MERGE_GATE_AUTO_RETRIES} automatic retries: nobody runs it again without a person. */
  exhausted?: true;
  conflict?: true;
  noVerifyScript?: true;
  owner?: string;
}

/**
 * How many times the merge gate runs again on its own, each one after an author turn fixing the previous
 * failure. A cap so a test the AI cannot fix does not trap the runner in a loop.
 */
export const MERGE_GATE_AUTO_RETRIES = 3;

export const MERGE_GATE_NOT_RUN_RETRIES = 3;

export type MergeGateRetry = { retriesOver: true } | { retriesOver: false; rerunMinutes: number };

export function mergeGateFailedOnReviewedSha(review: Review): review is Review & { mergeGate: MergeGate } {
  return review.mergeGate?.sha === review.reviewedSha && review.mergeGate?.state === "failed";
}

/**
 * The red gate that still comes back on its own: the author's AI has the failure and, at the end of its
 * turn, the tests run again. False = red that waits for a person. PURE.
 */
export function mergeGateSelfHealing(gate: MergeGate): boolean {
  return gate.state === "failed" && !gate.exhausted && !(gate.autoRetried && gate.failures === undefined);
}

export type ReviewFleetAgent = Pick<WorkflowAgent, "id" | "label" | "phase" | "model" | "status" | "result" | "error" | "endedAt"> & {
  modelLabel?: string;
};
export type ReviewFleetRun = Pick<WorkflowRun, "runId" | "name" | "phases" | "total" | "done" | "at" | "finished" | "outcome"> & {
  agents: ReviewFleetAgent[];
};

function fleetAgentForReaders(agent: WorkflowAgent): ReviewFleetAgent {
  const modelLabel = modelLabelFor(agent.model);
  return {
    id: agent.id, label: agent.label, phase: agent.phase, status: agent.status,
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(agent.result !== undefined ? { result: agent.result } : {}),
    ...(agent.error !== undefined ? { error: agent.error } : {}),
    ...(agent.endedAt !== undefined ? { endedAt: agent.endedAt } : {}),
  };
}

export function fleetRunForReaders(run: WorkflowRun): ReviewFleetRun {
  return {
    runId: run.runId, name: run.name, phases: run.phases, total: run.total, done: run.done, at: run.at, finished: run.finished,
    agents: run.agents.map(fleetAgentForReaders),
    ...(run.outcome !== undefined ? { outcome: run.outcome } : {}),
  };
}

export interface Review {
  id: string;
  /** The AUTHOR's card: where the fix runs and the PR lives. */
  cardId: string;
  /**
   * The card that ATTACHED the PR and asked for the review, when it is not the author's (`vibehub_attach_prs`):
   * from there people follow the PR line, and the phase notices land there. Absent = asked on the author's own card.
   */
  hubCardId?: string;
  projectId: string;
  prNumber: number;
  prUrl: string;
  prBranch: string;
  base: string;
  reviewerUserId: string;
  authorUserId: string;
  coauthorUserId?: string;
  mergerUserId: string;
  reviewerCardId: string;
  round: number;
  phase: ReviewPhase;
  findings: Finding[];
  log: ReviewEvent[];
  reviewedSha?: string;
  /**
   * The PR head the last time someone saw it (the reviewer on submitting, the author on answering, the
   * GitHub check). Different from `reviewedSha` = the PR moved after the review: the panel shows it.
   */
  prHeadSha?: string;
  impasseReason?: string;
  /**
   * `ready`, but the Approve request did not reach the reviewer's card: the PR still has round 1's
   * `--request-changes` on GitHub. The human merge is not blocked; the panel offers
   * "tentar de novo" (retryReview), and the relay that succeeds clears the mark.
   */
  approvePending?: boolean;
  /**
   * The round in which the automatic merge was tried and refused (CI, connection; not a conflict, which the
   * merge gate holds and orders the author to fix). In that round
   * it is not tried again and the texts go back to saying "merge pelo botão"; a new round resets the effect.
   */
  autoMergeFailedRound?: number;
  mergeGate?: MergeGate;
  /**
   * Whoever merges ALREADY gave the merge order when asking for the review ("terminando pode mergear"):
   * there is nobody to wait for to say "pode mergear", so a standing suggestion does not hold the automatic
   * merge (it is optional by definition). Blocking, question, Approve missing on GitHub, CI and conflict still hold it.
   */
  mergeAuthorized?: boolean;
  /**
   * The cards whose order asked to complete them ("…e concluir o card"): once the review is merged, each goes
   * to `done`. The card that asked for the review (`hubCardId ?? cardId`) when the order came with it, or the
   * card that delivered itself with the order while the review was running (author's or reviewer's, see
   * `deliverCard`) — which is why it is the card's id and not a flag: with an attached PR they are different cards.
   */
  concludeCardIds?: string[];
  /**
   * LEGACY, read only: reviews recorded before `concludeCardIds` wrote this flag, which meant the card that
   * asked for the review ({@link cardsToConclude}). Never written again; the next order replaces it.
   */
  concludeWhenMerged?: boolean;
  usageLimitWait?: { side: "reviewer" | "author"; until: number };
  usageLimitResumes?: number;
  fleet?: { round: number; runs: ReviewFleetRun[] }[];
  lastSubmitRound?: number;
  fullFleetRound?: number;
  lastRespondRound?: number;
  githubReviewId?: number;
  authorNotifiedAt?: number;
  nudges: number;
  createdAt: number;
  updatedAt: number;
}

/** `introducedInRound` is optional on input: from round 2 on it is the "created by the fix" mark. */
export type SubmittedFinding = Omit<Finding, "id" | "status" | "introducedInRound"> & {
  id?: string;
  introducedInRound?: number;
};

const PROOF_KINDS: ReadonlySet<string> = new Set(["failing_test", "rule", "scenario"]);

function hasProof(p: FindingProof | undefined): boolean {
  return !!p && PROOF_KINDS.has(p.kind) && typeof p.ref === "string" && p.ref.trim() !== "";
}

export const reviewModel = {
  isInFixingRound(review: Pick<Review, "phase">): boolean {
    return review.phase === "fixing";
  },

  repeatsRecordedAnswer(finding: Finding, answer: AuthorAnswer): boolean {
    return finding.authorReply === answer.reply && (answer.commit === undefined || finding.commit === answer.commit);
  },

  readLastAnsweredStatus(review: Review, findingId: string): FindingStatus | undefined {
    const authorItems = review.log.flatMap((event) => (event.who === "author" ? event.items ?? [] : []));
    return authorItems.filter((item) => item.id === findingId).at(-1)?.status;
  },

  repeatsAnsweredTurn(review: Review, response: AuthorResponse): boolean {
    if (review.lastRespondRound !== review.round) return false;
    const awaitingAuthor = review.findings.filter(actionableForAuthor);
    const bringsUnreviewedCode = response.headSha !== review.reviewedSha;
    const isNewAnswer = (finding: Finding, answer: AuthorAnswer) =>
      bringsUnreviewedCode ||
      answer.status !== reviewModel.readLastAnsweredStatus(review, finding.id) ||
      !reviewModel.repeatsRecordedAnswer(finding, answer);
    const hasNewAnswer = awaitingAuthor.some((finding) =>
      response.items.some((answer) => answer.id === finding.id && isNewAnswer(finding, answer)));
    return awaitingAuthor.length > 0 && !hasNewAnswer;
  },

  readHeldTurnReason(review: Review, response: AuthorResponse): HeldTurnReason | undefined {
    if (!reviewModel.isInFixingRound(review)) return "outside_fixing_round";
    if (response.round !== review.round) return "stale_round";
    return reviewModel.repeatsAnsweredTurn(review, response) ? "repeated_answer" : undefined;
  },

  isOutsideActedOnByAi(item: { scope?: FindingScope; severity: string }): boolean {
    return item.scope === "outside" && (item.severity === "blocking" || item.severity === "improvement");
  },

  classifySubmittedSeverity(item: Pick<SubmittedFinding, "severity" | "scope" | "proof" | "file">): FindingSeverity {
    if (reviewModel.isOutsideActedOnByAi(item)) return "question";
    const blockingWithoutProof = item.severity === "blocking" && !hasProof(item.proof);
    const improvementWithoutFile = item.severity === "improvement" && !item.file?.trim();
    return blockingWithoutProof || improvementWithoutFile ? "suggestion" : item.severity;
  },
};

/**
 * Turns what the reviewer's AI sent into new findings. Blocking without proof is downgraded to a
 * suggestion (the server guarantees it, not the prompt). From round 2 on the list is closed: a new
 * finding only gets in if the reviewer marked it as created by the fix (`introducedInRound === round`);
 * items that cite an existing id are verdicts (they go through `applyReviewerVerdicts`) and create no new finding.
 */
export function normalizeSubmittedFindings(input: SubmittedFinding[], round: number, existing: Finding[]): Finding[] {
  const known = new Set(existing.map((f) => f.id));
  const out: Finding[] = [];
  for (const item of input) {
    if (item.id && known.has(item.id)) continue;
    if (round >= 2 && item.introducedInRound !== round) {
      throw new Error(
        `lista fechada: a rodada ${round} não aceita achado novo sem introducedInRound=${round} ` +
          `(só o que a correção do autor introduziu): "${item.title}"`,
      );
    }
    const severity = reviewModel.classifySubmittedSeverity(item);
    // Explicit allowlist: humanDecision, commit, authorReply and reviewerReply belong to the server/human/author
    // and can never come from the reviewer's AI (a question already "decided" would release ready without a human).
    const finding: Finding = {
      id: `f${existing.length + out.length + 1}`,
      severity,
      title: item.title,
      status: "open",
      introducedInRound: round,
    };
    if (item.problem !== undefined) finding.problem = item.problem;
    if (item.file !== undefined) finding.file = item.file;
    if (item.line !== undefined) finding.line = item.line;
    if (item.proof !== undefined) finding.proof = item.proof;
    if (item.fix !== undefined) finding.fix = item.fix;
    if (item.scope !== undefined) finding.scope = item.scope;
    if (item.recommendation !== undefined) finding.recommendation = item.recommendation;
    if (severity === "question" && item.answerOptions !== undefined) finding.answerOptions = item.answerOptions;
    out.push(finding);
  }
  return out;
}

function mustFind(findings: Finding[], id: string): Finding {
  const f = findings.find((x) => x.id === id);
  if (!f) throw new Error(`achado desconhecido: ${id}`);
  return f;
}

/** Reviewer verdicts on existing findings. Returns the new list; does not mutate the review. */
export function applyReviewerVerdicts(
  review: Review,
  updates: { id: string; status: FindingStatus; reviewerReply?: string }[],
): Finding[] {
  const out = review.findings.map((f) => ({ ...f }));
  for (const u of updates) {
    const f = mustFind(out, u.id);
    f.status = u.status;
    // The request to the author is over: an "open" from the reviewer is a new suggestion to decide, not the same pending one.
    delete f.requested;
    if (u.reviewerReply !== undefined) f.reviewerReply = u.reviewerReply;
  }
  return out;
}

/**
 * The author's answers. Disputing and not applying require a justification: a silent answer gives the
 * reviewer nothing to judge. `wontfix` only applies to suggestion and improvement — a blocking one is fixed or disputed with proof.
 */
export function applyAuthorResponses(
  review: Review,
  items: AuthorAnswer[],
): Finding[] {
  const out = review.findings.map((f) => ({ ...f }));
  for (const it of items) {
    const f = mustFind(out, it.id);
    if (it.status !== "fixed" && (it.reply ?? "").trim() === "") {
      throw new Error(`${it.status === "wontfix" ? "não aplicar" : "contestar"} o achado ${it.id} exige uma resposta`);
    }
    if (it.status === "wontfix" && f.severity !== "suggestion" && f.severity !== "improvement") {
      throw new Error(`wontfix vale só para sugestão e melhoria: ${it.id} é ${f.severity} (corrija ou conteste com prova)`);
    }
    f.status = it.status;
    f.authorReply = it.reply;
    // The author answered: the request was fulfilled (or refused with a reason) and no longer holds the choice.
    delete f.requested;
    if (it.commit !== undefined) f.commit = it.commit;
  }
  return out;
}

export const isOpen = (f: Finding): boolean => f.status === "open" || f.status === "contested";

/** Blocking findings still standing (open or disputed). */
export function blockingOpen(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.severity === "blocking" && isOpen(f));
}

export function actionableForAuthor(f: Finding): boolean {
  const blocks = f.severity === "blocking" || (f.severity === "question" && f.humanDecision === "block");
  return blocks && isOpen(f);
}

/**
 * Questions waiting for a decision: no human decided them and they are still standing. A question the
 * author resolved and the reviewer checked (`fixed`), or that the reviewer withdrew (`dropped`), waits for nobody.
 */
export function pendingQuestions(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.severity === "question" && !f.humanDecision && isOpen(f));
}

/**
 * Improvements still waiting for the author's turn: open and without an answer from them. Once answered
 * (applied or refused with a reason), it does not ask for a round again: the reviewer checks, and whatever stays standing only shows up.
 */
export function pendingImprovements(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.severity === "improvement" && f.status === "open" && f.authorReply === undefined);
}

export interface ReviewNews {
  phase: ReviewPhase;
  round: number;
  reviewedSha?: string;
  githubReviewId?: number;
  open: { blocking: number; question: number; improvement: number; suggestion: number };
  newFindingIds: string[];
  withHuman: string[];
  humanDecisions: { id: string; status: FindingStatus; by?: string }[];
}

export function readReviewNewsSince(r: Review, since: number): ReviewNews | undefined {
  const newer = r.log.filter((event) => event.at > since);
  const reviewerEvents = newer.filter((event) => event.who === "reviewer");
  const severityOf = new Map(r.findings.map((finding) => [finding.id, finding.severity]));
  const isRequestToApply = (item: ReviewEventItem) => severityOf.get(item.id) === "suggestion" && item.status === "open";
  const humanDecisions = newer
    .filter((event) => event.who === "human")
    .flatMap((event) => (event.items ?? [])
      .filter((item) => !isRequestToApply(item))
      .map((item) => ({ id: item.id, status: item.status, ...(event.by ? { by: event.by } : {}) })));
  if (reviewerEvents.length === 0 && humanDecisions.length === 0) return undefined;
  const reviewerItems = reviewerEvents.flatMap((event) => event.items ?? []);
  const actionable = r.findings.filter(actionableForAuthor);
  const questions = pendingQuestions(r.findings);
  const humanHeld = r.phase === "impasse" ? [...actionable, ...questions] : questions;
  const news: ReviewNews = {
    phase: r.phase,
    round: r.round,
    open: {
      blocking: actionable.length,
      question: questions.length,
      improvement: r.findings.filter((f) => f.severity === "improvement" && f.status === "open").length,
      suggestion: r.findings.filter((f) => f.severity === "suggestion" && f.status === "open").length,
    },
    newFindingIds: [...new Set(reviewerItems.filter((item) => item.isNew).map((item) => item.id))],
    withHuman: [...new Set(humanHeld.map((f) => f.id))],
    humanDecisions,
  };
  if (r.reviewedSha) news.reviewedSha = r.reviewedSha;
  if (r.githubReviewId !== undefined) news.githubReviewId = r.githubReviewId;
  return news;
}

/**
 * Next phase, called AFTER applying the reviewer's round (`review.round` = the round just reviewed).
 * A question decided as `block` weighs as blocking; `drop` counts as resolved. A pending question alone
 * holds ready without spending a round (it waits for the human); with an open blocking one the normal rule wins.
 * A pending improvement gives the turn to the author (they apply it without waiting for anyone), but never
 * becomes an impasse: on the last round it stays unapplied.
 */
export const IMPASSE_ROUNDS = "rodadas";

export function phaseAfterReviewerRound(review: Review): { phase: ReviewPhase; impasseReason?: string } {
  const blocking =
    blockingOpen(review.findings).length +
    review.findings.filter((f) => f.severity === "question" && f.humanDecision === "block" && isOpen(f)).length;
  if (blocking > 0) {
    return review.round >= MAX_ROUNDS ? { phase: "impasse", impasseReason: IMPASSE_ROUNDS } : { phase: "fixing" };
  }
  if (review.round < MAX_ROUNDS && pendingImprovements(review.findings).length > 0) return { phase: "fixing" };
  if (pendingQuestions(review.findings).length > 0) return { phase: "reviewing" };
  return { phase: "ready" };
}

export type HeadMovedFrom = Extract<ReviewPhase, "ready" | "impasse">;
export type HeadMovedCause = "merge" | "push";

export function reopensOnNewHead(review: Pick<Review, "phase" | "impasseReason">): boolean {
  return review.phase === "ready" || (review.phase === "impasse" && review.impasseReason === IMPASSE_ROUNDS);
}

/**
 * WHO MAY MERGE a ready review: anybody with a role in it — the merge owner, the reviewer, the author
 * and the co-author. The owner is still the one the automatic merge uses; the others exist so the work
 * goes on when they are not around (production, 2026-11-09: Albert, reviewer and co-author, had no button
 * and the ready review stopped waiting for César). PURE.
 */
export function canMergeReview(
  review: Pick<Review, "reviewerUserId" | "authorUserId" | "coauthorUserId" | "mergerUserId">,
  userId: string | undefined,
): boolean {
  if (!userId) return false;
  return [review.mergerUserId, review.reviewerUserId, review.authorUserId, review.coauthorUserId].includes(userId);
}

/** The orders whoever merges gives for the end of the review: merge when ready, and conclude the ordering card. */
export interface ReviewOrders {
  mergeAuthorized?: boolean;
  concludeWhenMerged?: boolean;
}

export type ReviewSide = "author" | "hub";

export function readDistinctHubCardId(review: Pick<Review, "cardId" | "hubCardId">): string | undefined {
  return review.hubCardId !== undefined && review.hubCardId !== review.cardId ? review.hubCardId : undefined;
}

export function readReviewSide(review: Pick<Review, "cardId" | "hubCardId">, cardId: string): ReviewSide | undefined {
  const hubCardId = readDistinctHubCardId(review);
  if (cardId === review.cardId && hubCardId) return "author";
  return cardId === hubCardId ? "hub" : undefined;
}

/** The cards that go to `done` when the review is merged, legacy flag included ({@link Review.concludeCardIds}). PURE. */
export function cardsToConclude(review: Review): string[] {
  if (review.concludeCardIds) return review.concludeCardIds;
  return review.concludeWhenMerged ? [review.hubCardId ?? review.cardId] : [];
}

/** A suggestion the authorised merge lets through: standing and not requested from the author. PURE. */
function isWaived(review: Review, f: Finding): boolean {
  return !!review.mergeAuthorized && f.severity === "suggestion" && !f.requested;
}

/**
 * The standing suggestions the authorised merge lets through, so the texts say how many were left instead
 * of "nada em aberto". Without `mergeAuthorized`, none. PURE.
 */
export function waivedSuggestions(review: Review): Finding[] {
  return review.findings.filter((f) => isOpen(f) && isWaived(review, f));
}

/** "merge autorizado por quem mergeia; N sugestão(ões) em aberto não segura(m)", or null when there is none. PURE. */
export function waivedText(review: Review): string | null {
  const n = waivedSuggestions(review).length;
  if (!n) return null;
  return n === 1
    ? "merge autorizado por quem mergeia; 1 sugestão em aberto não segura"
    : `merge autorizado por quem mergeia; ${n} sugestões em aberto não seguram`;
}

/**
 * The merge goes out ON ITS OWN when nothing is left for a person to look at: review in `ready` and no
 * finding standing, of any severity — blocking, question or open/disputed suggestion. A suggestion does not
 * hold `ready`, but it holds the automatic merge: it is precisely what somebody may want applied first.
 * Without this the PR sat "pronto pra merge" waiting for somebody to come back to the card just to say "pode mergear".
 * An improvement never holds: it already had the author's turn, who decided on their own, and it is nobody's choice.
 * With the merge already authorised (`mergeAuthorized`) that person has already spoken: a standing suggestion does
 * not hold, except one somebody already told the author to apply ("Fazer"), which holds until they push ({@link waivedSuggestions}).
 * PURE.
 */
export function autoMergeEligible(review: Review): boolean {
  const holds = (f: Finding): boolean => f.severity !== "improvement" && isOpen(f) && !isWaived(review, f);
  return (
    review.phase === "ready" && !!review.reviewedSha && !review.findings.some(holds) &&
    // An Approve that did not reach GitHub: the PR still has round 1's "changes requested" — the automatic
    // merge does not override that; the panel's "tentar de novo" publishes it and the merge goes out afterwards.
    !review.approvePending &&
    review.autoMergeFailedRound !== review.round
  );
}
