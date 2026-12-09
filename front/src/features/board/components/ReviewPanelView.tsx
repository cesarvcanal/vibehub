import * as React from "react";
import { Link } from "react-router-dom";
import { Check, ChevronRight, ExternalLink, FileDiff, ListChecks, Loader2, SquareTerminal, X } from "lucide-react";
import { BADGE_ACCENT, BADGE_TEXT, Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Finding, FindingDecision, FindingSeverity, Review, ReviewFleetRun, ReviewPhase, ReviewWorking } from "@/api/types";
import type { RunAgentDetail } from "@/features/board/components/ReviewFleet";
import type { RunConversationRead } from "@/features/board/types/reviewConversation";
import { ReviewAgentsTab } from "@/features/review/components/ReviewAgentsTab";
import { ReviewReportTab } from "@/features/review/components/ReviewReportTab";
import { FOLDED_TEXT_MIN_CHARS, FoldedTextToggle } from "@/components/FoldedTextToggle";
import { cardHref } from "@/features/board/lib/board";
import {
  FINDING_SEVERITY_TONE, FINDING_STATUS_TONE, IMPASSE_ROUNDS, REVIEW_MAX_ROUNDS, awaitingDecision, findingIsOpen,
  MERGE_GATE_AUTO_RETRIES, mergeGateOf, mergeGateStatus, pendingQuestions, requestedAtText, reviewIsOpen, reviewPill, reviewTurn, stuckItems, type ReviewActions,
} from "@/features/board/lib/review";
import { formatResetAt } from "@/features/board/lib/planUsage";
import { t as translate, useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { listDecisionChoices } from "@/features/review/lib/decisionChoices";
import { findingAwaitsAuthor } from "@/features/review/lib/findingAwaitsAuthor";
import type { DecisionChoice, DecisionStanding } from "@/features/review/types/decisionChoice";
import { FindingsSummary } from "@/features/review/components/FindingsSummary";
import { FindingOriginLine } from "@/features/review/components/FindingOriginLine";
import { readFindingOrigins, readFindingProgress, summarizeFindingProgress } from "@/features/review/lib/findingProgress";
import type { FindingOrigin, FindingProgress, FindingProgressSummary } from "@/features/review/types/findingProgress";

/**
 * What the PR review's panel DRAWS, from props alone: the review, who is working right now, who may
 * do what, and the callbacks of the human moves. `ReviewPanel` reads the server and runs the merge;
 * this draws — which is what lets every state be seen in the Storybook without a back-end.
 */

export type ReviewTab = "agents" | "findings" | "report";
type Tab = ReviewTab;

const ENTER = "animate-in fade-in-0 slide-in-from-bottom-2 duration-300 ease-out motion-reduce:animate-none";

/** A banner over the footer's buttons: what the last merge click came to. */
export interface PanelNotice {
  tone: "warn" | "muted" | "error";
  text: string;
}

export interface ReviewPanelViewProps {
  review: Review;
  working: ReviewWorking;
  /** A user id to the name people know them by. */
  nameOf: (userId: string | undefined) => string;
  actions: ReviewActions;
  /** A decide / retry / cancel request is open: those buttons wait. */
  busy: boolean;
  /** A merge request is open, or its answer is not known yet: the merge button reads "Mergeando…". */
  mergeBusy: boolean;
  notice?: PanelNotice | null;
  onMerge: () => void;
  onRetry: () => void;
  onRerun: () => void;
  onCancel: () => void;
  onDecide: (finding: Finding, decision: FindingDecision, answer?: string) => void;
  /** What to do with open suggestions: `apply` goes to the author's AI, `skip` leaves the list. */
  /** `done` runs only when the server took it: a refused send keeps the person's choices. */
  onDecideSuggestions: (choice: { apply: string[]; skip: string[] }, done: () => void) => void;
  onClose: () => void;
  /** The tab to open on, instead of the one the review calls for (the Storybook tour shows each). */
  initialTab?: Tab;
  fleet?: ReviewFleetRun[];
  conversations?: ReadonlyMap<string, RunConversationRead>;
  onAgentsTabShown?: (shown: boolean) => void;
  agentDetail?: RunAgentDetail;
}

const NO_FLEET: ReviewFleetRun[] = [];

export function ReviewPanelView(props: ReviewPanelViewProps) {
  const {
    review, working, fleet = NO_FLEET, nameOf, actions, busy, mergeBusy, notice, onMerge, onRetry, onRerun, onCancel, onDecide, onDecideSuggestions, onClose,
    initialTab, conversations, onAgentsTabShown, agentDetail,
  } = props;
  const t = useT();
  const stuck = new Set(review.phase === "impasse" ? stuckItems(review.findings).map((f) => f.id) : []);
  const pending = new Set(pendingQuestions(review.findings).map((f) => f.id));
  const keptStuck = new Set(review.findings.filter((f) => stuck.has(f.id) && f.humanDecision === "keep").map((f) => f.id));
  // What the review waits on people for (anybody's), and how much of it this person can decide.
  const progressById = readFindingProgress(review);
  const progressSummary = summarizeFindingProgress(review, progressById);
  const waitingOnPeople = progressSummary.withHuman;
  const decisionsHere = actions.decide ? waitingOnPeople : 0;
  const [chosen, setTab] = React.useState<Tab | null>(initialTab ?? null);
  const tab: Tab = chosen ?? "agents";
  React.useEffect(() => onAgentsTabShown?.(tab === "agents"), [onAgentsTabShown, tab]);
  // The author's AI is on a PR that was ready: what it pushes goes back to the reviewer, so the merge
  // waits for it to finish instead of racing it.
  const authorOnReadyPr = review.phase === "ready" && working.author;

  const decisionStandingOf = (finding: Finding): DecisionStanding | null => {
    if (!actions.decide) return null;
    if (pending.has(finding.id)) return "pending";
    if (!stuck.has(finding.id)) return null;
    return finding.severity === "blocking" && !keptStuck.has(finding.id) ? "stuck" : "held";
  };

  return (
    <PanelFrame
      label={t("review.panel.aria", { n: review.prNumber })}
      header={<Header review={review} working={working} nameOf={nameOf} onClose={onClose} />}
      footer={
        <Footer
          review={review}
          actions={actions}
          busy={busy}
          mergeBusy={mergeBusy}
          holdMerge={authorOnReadyPr}
          notice={notice}
          onMerge={onMerge}
          onRetry={onRetry}
          onCancel={onCancel}
        />
      }
    >
      {review.phase === "impasse" ? (
        <p role="status" className="shrink-0 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
          {impasseText(review.impasseReason, t)}
        </p>
      ) : null}
      {review.approvePending ? (
        <p role="status" className="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-300">
          {t("review.approvePending")}
        </p>
      ) : null}
      {review.phase === "ready" ? <MergeGateBanner review={review} /> : null}
      <DecisionBanner
        review={review}
        stuckWaiting={progressSummary.stuck}
        questionsWaiting={progressSummary.questions}
        mine={decisionsHere > 0}
        reviewer={nameOf(review.reviewerUserId)}
        onGo={() => {
          setTab("findings");
          // Straight to the first choice waiting, once the tab is on screen.
          requestAnimationFrame(() => document.querySelector("[data-deciding]")?.scrollIntoView?.({ block: "center", behavior: "smooth" }));
        }}
      />
      {authorOnReadyPr ? null : <Verdict review={review} />}

      <div role="tablist" aria-label={t("review.panel.aria", { n: review.prNumber })} className="flex shrink-0 gap-1 rounded-md border border-border/60 bg-background/40 p-0.5">
        <TabButton active={tab === "agents"} onClick={() => setTab("agents")}>
          {t("review.tab.agents")}
        </TabButton>
        <TabButton active={tab === "findings"} onClick={() => setTab("findings")}>
          {t("review.tab.findings")}
          <span title={t("review.tab.findings.count")} className="rounded bg-muted px-1 text-[10px] tabular-nums text-muted-foreground">
            {review.findings.filter(findingAwaitsPeople).length}
          </span>
          {decisionsHere > 0 ? <span aria-label={t("review.tab.decisions", { n: decisionsHere })} className="h-1.5 w-1.5 rounded-full bg-sky-400" /> : null}
        </TabButton>
        <TabButton active={tab === "report"} onClick={() => setTab("report")}>
          {t("review.tab.report")}
        </TabButton>
      </div>

      <div role="tabpanel" hidden={tab !== "agents"} className={cn("min-h-0 flex-1 flex-col", tab === "agents" ? "flex" : "hidden")}>
        <ReviewAgentsTab
          review={review}
          working={working}
          fleet={fleet}
          conversations={conversations}
          agentDetail={agentDetail}
          rerun={actions.rerun}
          busy={busy || mergeBusy}
          onRerun={onRerun}
        />
      </div>
      {tab === "report" ? (
        <div role="tabpanel" className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden [overflow-wrap:anywhere]">
          <ReviewReportTab review={review} fleet={fleet} progressSummary={progressSummary} nameOf={nameOf} />
        </div>
      ) : null}
      <div role="tabpanel" hidden={tab !== "findings"} className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden [overflow-wrap:anywhere]", tab !== "findings" && "hidden")}>
        <FindingsList
          review={review}
          progressById={progressById}
          progressSummary={progressSummary}
          busy={busy}
          decisionStandingOf={decisionStandingOf}
          canRequest={actions.request}
          onDecide={onDecide}
          onDecideSuggestions={onDecideSuggestions}
        />
      </div>
    </PanelFrame>
  );
}

/** The column: a fixed header, the body (whose tabs scroll themselves), and the pinned footer. */
export function PanelFrame({
  label, header, footer, onClose, children,
}: {
  label: string;
  header?: React.ReactNode;
  footer?: React.ReactNode;
  /** Without a header of its own, the frame draws just the way out. */
  onClose?: () => void;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={label}
      data-testid="review-panel"
      className="flex min-h-[220px] min-w-0 flex-1 flex-col gap-2 rounded-md border border-border/60 bg-card/30 p-2.5 text-sm"
    >
      {header ?? (onClose ? <div className="flex shrink-0 justify-end"><CloseButton onClose={onClose} /></div> : null)}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-x-hidden">{children}</div>
      {footer ? <div className="flex shrink-0 flex-col gap-2 border-t border-border/50 pt-2">{footer}</div> : null}
    </section>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-6 w-6 shrink-0 text-muted-foreground"
      aria-label={t("common.close")}
      title={t("common.close")}
      onClick={onClose}
    >
      <X className="h-3.5 w-3.5" />
    </Button>
  );
}

/** PR and base, where it stands (the pill and the rounds), what is happening right now, and the people. */
function Header({
  review, working, nameOf, onClose,
}: {
  review: Review;
  working: ReviewWorking;
  nameOf: (userId: string | undefined) => string;
  onClose: () => void;
}) {
  const t = useT();
  const pill = review.phase === "cancelled"
    ? { key: "review.pill.cancelled", tone: "muted" as const }
    : reviewPill(review, { authorWorking: working.author, gate: mergeGateStatus(review) });
  const turn = reviewTurn(review, working);
  const live = (turn.who === "reviewer" || turn.who === "author") && turn.working;
  return (
    <section className="shrink-0 space-y-1 rounded-md border border-border/60 bg-card/40 px-2.5 py-1.5">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-amber-400">PR #{review.prNumber}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">→ {review.base}</span>
        <Steps round={review.round} phase={review.phase} />
        <Badge tone={pill.tone} className="ml-auto shrink-0 transition-colors duration-500">
          {t(pill.key, "vars" in pill ? pill.vars : undefined)}
        </Badge>
        <CloseButton onClose={onClose} />
      </div>
      <p data-testid="review-now" className="flex items-start gap-2 text-xs">
        <span
          aria-hidden
          className={cn(
            "mt-1 h-2 w-2 shrink-0 rounded-full",
            live ? "animate-pulse bg-amber-400" : turn.who === "person" ? "bg-sky-400" : "bg-muted-foreground/50",
          )}
        />
        {/* Keyed by the sentence: when what is happening changes, the new sentence comes in. */}
        <span key={stageText(review, working.author, t)} className={cn("text-foreground/90", ENTER)}>{stageText(review, working.author, t)}</span>
      </p>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 text-[11px]">
        <dl data-testid="review-roles" className="flex flex-wrap gap-x-3 gap-y-0.5">
          <Role
            label={t("review.roles.reviewer")}
            hint={t("review.roles.reviewer.hint")}
            name={nameOf(review.reviewerUserId)}
            tag={t("review.roles.reviewer.tag")}
          />
          <Role
            label={t("review.roles.author")}
            hint={t("review.roles.author.hint")}
            name={nameOf(review.authorUserId)}
            tag={t("review.roles.assignee")}
          />
          {review.coauthorUserId ? (
            <Role
              label={t("review.roles.coauthor")}
              hint={t("review.roles.coauthor.hint")}
              name={nameOf(review.coauthorUserId)}
              tag={t("review.roles.coauthor.tag")}
            />
          ) : null}
          <Role label={t("review.roles.merger")} hint={t("review.roles.merger.hint")} name={nameOf(review.mergerUserId)} />
        </dl>
        <Commits reviewed={review.reviewedSha} head={review.prHeadSha} />
      </div>
    </section>
  );
}

/**
 * Which commit the reviewer approved, and — when the PR moved after it — which one the PR is on now:
 * the "is what I am about to merge what was reviewed?" question, answered before anybody presses merge.
 */
function Commits({ reviewed, head }: { reviewed?: string; head?: string }) {
  const t = useT();
  if (!reviewed) return null;
  const moved = head !== undefined && head !== reviewed;
  return (
    <p data-testid="review-commits" className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
      <span>
        {t("review.commits.reviewed")} <code className="font-mono text-foreground/80">{reviewed.slice(0, 7)}</code>
      </span>
      {moved ? (
        <span className="text-amber-300">
          {t("review.commits.moved")} <code className="font-mono">{head.slice(0, 7)}</code>
        </span>
      ) : null}
    </p>
  );
}

type StepState = "done" | "current" | "todo";

const STEP_STYLE: Record<StepState, string> = {
  done: "bg-emerald-500/70",
  current: "bg-amber-400",
  todo: "bg-border/70",
};

function stepState(step: number, round: number, over: boolean): StepState {
  if (step < round || (over && step === round)) return "done";
  if (step === round) return "current";
  return "todo";
}

function Steps({ round, phase }: { round: number; phase: ReviewPhase }) {
  const t = useT();
  const over = phase === "ready" || phase === "merged";
  const beyondAutomatic = round > REVIEW_MAX_ROUNDS;
  const stepCount = Math.max(round, REVIEW_MAX_ROUNDS);
  return (
    <div
      data-testid="review-steps"
      role="img"
      aria-label={t(beyondAutomatic ? "review.steps.ariaExtra" : "review.steps.aria", { round, max: REVIEW_MAX_ROUNDS })}
      className="grid w-20 shrink-0 gap-1"
      style={{ gridTemplateColumns: `repeat(${stepCount}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: stepCount }, (_, index) => {
        const state = stepState(index + 1, round, over);
        return <div key={index} data-testid="review-step" data-state={state} className={cn("h-1.5 rounded-full", STEP_STYLE[state])} />;
      })}
    </div>
  );
}

/** A role and who holds it; hovering says what the role DOES (and what GitHub calls it, when it has a name there). */
function Role({ label, hint, name, tag }: { label: string; hint: string; name: string; tag?: string }) {
  return (
    <div title={hint} className="flex min-w-0 cursor-help items-baseline gap-1">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-baseline gap-1">
        <span className="truncate font-medium">{name}</span>
        {tag ? <span className="shrink-0 rounded border border-border/60 px-1 text-[9px] text-muted-foreground">{tag}</span> : null}
      </dd>
    </div>
  );
}

export function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "inline-flex flex-1 items-center justify-center gap-1.5 rounded px-2 py-1 text-xs font-medium transition-colors",
        active ? "bg-primary/15 text-foreground ring-1 ring-inset ring-primary/40" : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/**
 * The closed list in the order that matters: what a person must decide, what blocks, what the author's
 * AI applies on its own, the suggestions, what fell.
 */
const GROUPS: FindingSeverity[] = ["question", "blocking", "improvement", "suggestion", "refuted"];

const findingAwaitsPeople = (f: Finding): boolean => findingIsOpen(f) && !findingAwaitsAuthor(f);

function emptyFindingsTextKey(review: Review): string {
  if (review.lastSubmitRound !== undefined) return "review.list.empty.none";
  if (review.phase === "reviewing") return "review.list.empty.reviewing";
  if (review.phase === "cancelled") return "review.list.empty.cancelled";
  return "review.list.empty.unsubmitted";
}

function FindingsList({
  review, progressById, progressSummary, busy, decisionStandingOf, canRequest, onDecide, onDecideSuggestions,
}: {
  review: Review;
  progressById: Map<string, FindingProgress>;
  progressSummary: FindingProgressSummary;
  busy: boolean;
  decisionStandingOf: (f: Finding) => DecisionStanding | null;
  canRequest: boolean;
  onDecide: (finding: Finding, decision: FindingDecision, answer?: string) => void;
  onDecideSuggestions: (choice: { apply: string[]; skip: string[] }, done: () => void) => void;
}) {
  const t = useT();
  // What the person chose for each open suggestion: do it (the author applies it) or not (it leaves
  // the list). One confirm sends both. A suggestion that stops being open drops out of the choice.
  const [choices, setChoices] = React.useState<Map<string, SuggestionChoice>>(() => new Map());
  // An open suggestion already sent to the author is not a choice any more: it waits for the author.
  const openSuggestions = review.findings
    .filter((f) => f.severity === "suggestion" && f.status === "open" && !f.requested)
    .map((f) => f.id);
  const chosen = (c: SuggestionChoice) => openSuggestions.filter((id) => choices.get(id) === c);
  const apply = chosen("apply");
  const skip = chosen("skip");
  const choose = (id: string, c: SuggestionChoice) =>
    setChoices((prev) => {
      const next = new Map(prev);
      if (next.get(id) === c) next.delete(id);
      else next.set(id, c);
      return next;
    });

  // What still needs someone is the list; what was settled (fixed, not to be done, dropped, risk
  // accepted, won't fix) leaves it for "Resolvidos", folded at the bottom: the list never reads stale.
  const pending = review.findings.filter(findingAwaitsPeople);
  const withAuthor = review.findings.filter((f) => findingIsOpen(f) && findingAwaitsAuthor(f));
  const resolved = review.findings.filter((f) => !findingIsOpen(f));
  const [showResolved, setShowResolved] = React.useState(false);
  const originById = readFindingOrigins(review);

  if (review.findings.length === 0) {
    return (
      <div data-testid="findings-empty" className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <ListChecks aria-hidden className="h-6 w-6 text-muted-foreground/60" />
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
          {t(emptyFindingsTextKey(review))}
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4 py-1 pr-1">
      <FindingsSummary summary={progressSummary} />
      {pending.length === 0 && withAuthor.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted-foreground">{t("review.list.allResolved")}</p>
      ) : null}
      {GROUPS.map((severity) => {
        const items = pending.filter((f) => f.severity === severity);
        if (items.length === 0) return null;
        const choosing = severity === "suggestion" && canRequest && openSuggestions.length > 0;
        return (
          <section key={severity} data-testid="finding-group" data-severity={severity} className="space-y-2">
            <FindingGroupHeader
              accent={BADGE_ACCENT[FINDING_SEVERITY_TONE[severity]]}
              title={t(`review.group.${severity}`)}
              count={items.length}
              about={t(`review.group.${severity}.about`)}
            />
            {choosing ? (
              // Pinned while the list scrolls under it: with eight suggestions, the confirm must not
              // end up above the fold of the choices it confirms.
              <div
                data-testid="suggestions-request"
                className="sticky top-0 z-10 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-border/60 bg-background/95 p-2 backdrop-blur"
              >
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={busy || apply.length + skip.length === 0}
                  onClick={() => {
                    onDecideSuggestions({ apply, skip }, () => setChoices(new Map()));
                  }}
                >
                  {apply.length + skip.length === 0
                    ? t("review.suggestions.confirm.none")
                    : t("review.suggestions.confirm", { apply: apply.length, skip: skip.length })}
                </Button>
                {/* One click for the common case: every open suggestion goes to the author, except the
                    ones marked "não fazer", which leave the list. No marking each one, then confirming. */}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={busy || openSuggestions.length === skip.length}
                  onClick={() => {
                    onDecideSuggestions({ apply: openSuggestions.filter((id) => !skip.includes(id)), skip }, () => setChoices(new Map()));
                  }}
                >
                  {t("review.suggestions.allApply", { n: openSuggestions.length - skip.length })}
                </Button>
              </div>
            ) : null}
            <ul className="space-y-1.5">
              {items.map((f) => (
                <FindingCard
                  key={f.id}
                  finding={f}
                  origin={originById.get(f.id)!}
                  progress={progressById.get(f.id)!}
                  busy={busy}
                  standing={decisionStandingOf(f)}
                  onDecide={(decision, answer) => onDecide(f, decision, answer)}
                  suggestion={choosing && openSuggestions.includes(f.id) ? { choice: choices.get(f.id) ?? null, onChoose: (c) => choose(f.id, c) } : undefined}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {withAuthor.length > 0 ? (
        <section data-testid="finding-group" data-severity="withAuthor" className="space-y-2">
          <FindingGroupHeader
            accent={BADGE_ACCENT.info}
            title={t("review.group.withAuthor")}
            count={withAuthor.length}
            about={t("review.group.withAuthor.about")}
          />
          <ul className="space-y-1.5">
            {withAuthor.map((f) => (
              <FindingCard
                key={f.id}
                finding={f}
                origin={originById.get(f.id)!}
                progress={progressById.get(f.id)!}
                busy={busy}
                standing={decisionStandingOf(f)}
                onDecide={(decision, answer) => onDecide(f, decision, answer)}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {resolved.length > 0 ? (
        <section className="space-y-2 border-t border-border/50 pt-3">
          <button
            type="button"
            aria-expanded={showResolved}
            onClick={() => setShowResolved((v) => !v)}
            className="flex w-full items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showResolved && "rotate-90")} />
            {t("review.list.resolved", { n: resolved.length })}
          </button>
          {showResolved ? (
            <ul data-testid="findings-resolved" className="space-y-1.5 opacity-80">
              {resolved.map((f) => (
                <FindingCard
                  key={f.id}
                  finding={f}
                  origin={originById.get(f.id)!}
                  progress={progressById.get(f.id)!}
                  busy={busy}
                  standing={decisionStandingOf(f)}
                  onDecide={(decision, answer) => onDecide(f, decision, answer)}
                />
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function FindingGroupHeader({ accent, title, count, about }: { accent: string; title: string; count: number; about: string }) {
  return (
    <header className={cn("space-y-0.5 border-l-2 pl-2 pr-1", accent)}>
      <h4 className="flex items-baseline gap-1.5 text-[13px] font-semibold">
        {title}{" "}
        <span className="text-xs font-normal tabular-nums text-muted-foreground">({count})</span>
      </h4>
      <p className="text-[11px] leading-snug text-muted-foreground">{about}</p>
    </header>
  );
}

/** What a person chose for a suggestion: the author applies it, or it leaves the list. */
type SuggestionChoice = "apply" | "skip";
const SUGGESTION_CHOICES: SuggestionChoice[] = ["apply", "skip"];

const DECISION_ANSWER_MAX_CHARS = 2000;

/** What each decision means, said where it is chosen: the title, and the one line of what follows. */
const CHOICES: Record<FindingDecision, { title: string; desc: string }> = {
  block: { title: "review.choice.block.title", desc: "review.choice.block.desc" },
  keep: { title: "review.choice.keep.title", desc: "review.choice.keep.desc" },
  accept_risk: { title: "review.choice.accept_risk.title", desc: "review.choice.accept_risk.desc" },
  drop: { title: "review.choice.drop.title", desc: "review.choice.drop.desc" },
};

/**
 * One finding, as a card that answers the questions a person has before deciding anything: WHAT it
 * is (title, severity, where it stands), the PROBLEM in plain words, HOW to solve it, WHERE (file:line)
 * and WHY the reviewer raised it (the proof and its detail). The latest reply of each AI is folded under it (the
 * whole back-and-forth is in the conversation). An open suggestion this person can decide offers
 * "do it" or "don't" (confirmed for the whole group at once); a doubt or a stuck item waiting on this
 * person shows its choices — pick one, then confirm.
 */
function FindingCard({
  finding: f, origin, progress, standing, busy, onDecide, suggestion,
}: {
  finding: Finding;
  origin: FindingOrigin;
  progress: FindingProgress;
  standing: DecisionStanding | null;
  busy: boolean;
  onDecide: (decision: FindingDecision, answer?: string) => void;
  /** An open suggestion this person can decide: do it, or not. */
  suggestion?: { choice: SuggestionChoice | null; onChoose: (choice: SuggestionChoice) => void };
}) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const replies = [
    f.authorReply ? { who: "author" as const, text: f.authorReply } : null,
    f.reviewerReply ? { who: "reviewer" as const, text: f.reviewerReply } : null,
  ].filter((r): r is { who: "author" | "reviewer"; text: string } => r !== null);
  const refuted = f.severity === "refuted";
  const closed = !findingIsOpen(f);
  const choices = listDecisionChoices(f, standing);
  const deciding = choices.length > 0;
  const severityTone = FINDING_SEVERITY_TONE[f.severity];

  return (
    <li
      data-testid="finding"
      data-severity={f.severity}
      data-status={f.status}
      data-deciding={deciding || undefined}
      className={cn(
        "space-y-1.5 rounded-md border border-l-2 px-3 py-2.5 text-xs",
        deciding ? "border-sky-500/50 bg-sky-500/5"
          : suggestion?.choice === "apply" ? "border-emerald-500/40 bg-emerald-500/5"
            : suggestion?.choice === "skip" ? "border-border/40 bg-card/20"
              : "border-border/60 bg-card/40",
        BADGE_ACCENT[severityTone],
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={cn("text-[11px] font-semibold", BADGE_TEXT[severityTone], refuted && "line-through")}>
          {t(`review.severity.${f.severity}`)}
        </span>
        {f.commit ? <code className="font-mono text-[10px] text-muted-foreground">{f.commit.slice(0, 7)}</code> : null}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {f.requested && f.status === "open" ? (
            <Badge
              tone="info"
              className="px-1.5 py-0 text-[10px] font-normal"
              data-testid="finding-requested"
              title={t("review.suggestions.requestedAt", { when: requestedAtText(f.requested.at) })}
            >
              {t("review.suggestions.requested", { by: f.requested.by })}
            </Badge>
          ) : null}
          {refuted || f.status === "open" ? null : (
            <Badge tone={FINDING_STATUS_TONE[f.status]} className="px-1.5 py-0 text-[10px] font-normal transition-colors duration-500">
              {t(`review.status.${f.status}`)}
            </Badge>
          )}
        </span>
      </div>
      <p
        className={cn(
          "break-words text-[13px] font-medium leading-snug",
          (refuted || closed || suggestion?.choice === "skip") && "text-muted-foreground",
          (refuted || suggestion?.choice === "skip") && "line-through",
        )}
      >
        {f.title}
      </p>
      <FindingOriginLine origin={origin} progress={progress} />
      {f.file ? (
        <code className="block break-all font-mono text-[10px] text-muted-foreground">{f.line !== undefined ? `${f.file}:${f.line}` : f.file}</code>
      ) : null}
      {f.humanDecision === "keep" && !closed ? <p className="text-[11px] text-amber-300">{t("review.finding.kept")}</p> : null}
      {f.problem ? <FindingText label={t("review.finding.problem")}>{f.problem}</FindingText> : null}
      {f.fix ? <FindingText label={t("review.finding.fix")}>{f.fix}</FindingText> : null}
      {f.humanAnswer ? <FindingText label={t("review.finding.answer")}>{f.humanAnswer}</FindingText> : null}
      {f.proof ? (
        <p className="break-words text-[11px] text-muted-foreground">
          <span>{t("review.finding.why")}: </span>
          <span className="text-foreground/80">{t(`review.proof.${f.proof.kind}`)}</span>{" "}
          <span className="break-all font-mono">{f.proof.ref}</span>
          {f.proof.detail ? <span className="block text-foreground/80">{f.proof.detail}</span> : null}
        </p>
      ) : null}

      {replies.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            {t("review.replies", { n: replies.length })}
          </button>
          {open ? (
            <ul className="mt-1 space-y-1 border-l border-border/60 pl-2">
              {replies.map((r) => (
                <li key={r.who} className="break-words text-[11px]">
                  <span className="font-semibold">{t(`review.reply.${r.who}`)}</span> <span>{r.text}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {suggestion ? (
        <div role="radiogroup" aria-label={t("review.suggestions.legend", { title: f.title })} className="grid grid-cols-2 gap-1.5">
          {SUGGESTION_CHOICES.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={suggestion.choice === c}
              onClick={() => suggestion.onChoose(c)}
              className={cn(
                "rounded-md border px-2 py-1.5 text-left transition-colors",
                suggestion.choice === c
                  ? c === "apply" ? "border-emerald-400/70 bg-emerald-500/15 text-emerald-100" : "border-foreground/40 bg-muted/60 text-foreground"
                  : "border-border/60 hover:bg-card/60",
              )}
            >
              <span className="flex items-center gap-1 text-xs font-medium">
                {suggestion.choice === c ? <Check aria-hidden className="h-3.5 w-3.5" /> : null}
                {t(`review.suggestions.${c}.title`)}
              </span>
              <span className="block text-[11px] text-muted-foreground">{t(`review.suggestions.${c}.desc`)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {deciding ? <DecisionBox findingId={f.id} choices={choices} busy={busy} onDecide={onDecide} /> : null}
    </li>
  );
}

function choiceTitle(choice: DecisionChoice, t: ReturnType<typeof useT>): string {
  if (choice.kind === "comment") return t("review.choice.comment.title");
  const title = choice.kind === "answer" ? choice.answer : t(CHOICES[choice.decision].title);
  return choice.recommended ? `${title} ${t("review.choice.recommended")}` : title;
}

function choiceDescription(choice: DecisionChoice, t: ReturnType<typeof useT>): string {
  if (choice.kind === "comment") return t("review.choice.comment.desc");
  if (choice.kind === "answer") return t("review.choice.answer.desc");
  return t(CHOICES[choice.decision].desc);
}

function DecisionBox({
  findingId, choices, busy, onDecide,
}: {
  findingId: string;
  choices: DecisionChoice[];
  busy: boolean;
  onDecide: (decision: FindingDecision, answer?: string) => void;
}) {
  const t = useT();
  const [pickedKey, setPickedKey] = React.useState<string | null>(null);
  const [comment, setComment] = React.useState("");
  const picked = choices.find((choice) => choice.key === pickedKey) ?? null;
  const trimmedComment = comment.trim();
  const canConfirm = !busy && picked !== null && (picked.kind !== "comment" || trimmedComment !== "");

  const confirm = () => {
    if (!picked) return;
    if (picked.kind === "answer") onDecide(picked.decision, picked.answer);
    else if (picked.kind === "comment") onDecide(picked.decision, trimmedComment);
    else onDecide(picked.decision);
  };

  return (
    <fieldset className="space-y-1.5 rounded-md border border-sky-500/30 bg-background/40 p-2">
      <legend className="px-1 text-[11px] font-semibold text-sky-300">{t("review.choice.legend")}</legend>
      <div role="radiogroup" aria-label={t("review.choice.legend")} className="space-y-1">
        {choices.map((choice) => (
          <label
            key={choice.key}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 transition-colors",
              pickedKey === choice.key ? "border-sky-400/70 bg-sky-500/10" : "border-border/60 hover:bg-card/60",
            )}
          >
            <input
              type="radio"
              name={`decision-${findingId}`}
              value={choice.key}
              checked={pickedKey === choice.key}
              onChange={() => setPickedKey(choice.key)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-sky-400"
            />
            <span className="min-w-0">
              <span data-choice-title className="block break-words text-xs font-medium">{choiceTitle(choice, t)}</span>
              <span className="block text-[11px] text-muted-foreground">{choiceDescription(choice, t)}</span>
            </span>
          </label>
        ))}
      </div>
      {picked?.kind === "comment" ? (
        <textarea
          aria-label={t("review.choice.comment.label")}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          maxLength={DECISION_ANSWER_MAX_CHARS}
          rows={3}
          className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      ) : null}
      <Button type="button" size="sm" className="h-7 w-full text-xs" disabled={!canConfirm} onClick={confirm}>
        {t("review.choice.confirm")}
      </Button>
    </fieldset>
  );
}

/**
 * A paragraph of the finding a person reads before deciding: the problem, and how to solve it. Long
 * text (the reviewer may write up to 2000 characters) comes folded, the same way as in the
 * conversation, so eight suggestions do not turn the list into a wall.
 */
function FindingText({ label, children }: { label: string; children: string }) {
  const [open, setOpen] = React.useState(false);
  const long = children.length > FOLDED_TEXT_MIN_CHARS;
  return (
    <div className="text-xs">
      <p className={cn("whitespace-pre-line break-words leading-relaxed text-foreground/90", long && !open && "line-clamp-4")}>
        <span className="text-muted-foreground">{label}: </span>
        {children}
      </p>
      {long ? <FoldedTextToggle isExpanded={open} onToggle={() => setOpen((wasOpen) => !wasOpen)} /> : null}
    </div>
  );
}

/**
 * The review waits on people: doubts no one decided, or items stuck in an impasse. Said at the top,
 * in words, because a pill reading "aguardando decisão" was not enough — nobody knew. The person who
 * can decide gets the way straight to the choices; everybody else learns who it waits for, and that
 * the AIs can settle a doubt too (the author resolves it, the reviewer checks).
 */
function DecisionBanner({
  review, stuckWaiting, questionsWaiting, mine, reviewer, onGo,
}: {
  review: Review;
  stuckWaiting: number;
  questionsWaiting: number;
  mine: boolean;
  reviewer: string;
  onGo: () => void;
}) {
  const t = useT();
  if (stuckWaiting + questionsWaiting === 0) return null;
  const impasse = review.phase === "impasse" && stuckWaiting > 0;
  const stuckText = t("review.decision.items.stuck", { n: stuckWaiting }) +
    (questionsWaiting > 0 ? t("review.decision.items.questions", { n: questionsWaiting }) : "");
  return (
    <div
      data-testid="decision-banner"
      role="status"
      title={impasse ? undefined : t("review.decision.ai")}
      className={cn("flex shrink-0 items-center gap-2 rounded-md border border-sky-500/50 bg-sky-500/10 px-2.5 py-1 text-xs", ENTER)}
    >
      <p className="min-w-0 flex-1 font-semibold text-sky-200">
        {impasse
          ? t(mine ? "review.decision.stuck.mine" : "review.decision.stuck.others", { items: stuckText, name: reviewer })
          : t(mine ? "review.decision.mine" : "review.decision.others", { n: questionsWaiting, name: reviewer })}
      </p>
      {mine ? (
        <Button type="button" size="sm" className="h-6 shrink-0 bg-sky-600 px-2.5 text-xs text-white hover:bg-sky-500" onClick={onGo}>
          {t("review.decision.go")}
        </Button>
      ) : null}
    </div>
  );
}

/** Where the review ended up, when it did: ready to merge, merged, or called off. */
function Verdict({ review }: { review: Review }) {
  const t = useT();
  if (review.phase === "merged") return <VerdictBox tone="ok">{t("review.panel.merged", { base: review.base })}</VerdictBox>;
  if (review.phase === "cancelled") return <VerdictBox tone="muted">{t("review.panel.cancelled")}</VerdictBox>;
  if (review.phase !== "ready") return null;

  const blocking = review.findings.filter((f) => f.severity === "blocking");
  const resolved = blocking.filter((f) => !findingIsOpen(f)).length;
  // The ones already sent to the author are not waiting on anyone's choice: said apart.
  const open = review.findings.filter((f) => f.severity === "suggestion" && f.status === "open");
  const withAuthor = open.filter((f) => f.requested).length;
  const suggestions = open.length - withAuthor;
  return (
    <VerdictBox tone="ok">
      {blocking.length > 0 ? t("review.verdict.ready", { resolved, total: blocking.length }) : t("review.verdict.readyNone")}
      {suggestions > 0 ? ` ${t("review.verdict.suggestions", { n: suggestions })}` : ""}
      {withAuthor > 0 ? ` ${t("review.verdict.withAuthor", { n: withAuthor })}` : ""}
    </VerdictBox>
  );
}

function VerdictBox({ tone, children }: { tone: "ok" | "muted"; children: React.ReactNode }) {
  return (
    <div
      data-testid="review-verdict"
      className={cn(
        "shrink-0 rounded-md border px-2.5 py-1.5 text-xs",
        tone === "ok" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : "border-border/60 bg-card/40 text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

const NOTICE_TONE: Record<PanelNotice["tone"], string> = {
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  muted: "border-border/60 bg-card/40 text-muted-foreground",
  error: "border-destructive/40 bg-destructive/10 text-destructive",
};

/**
 * The merge gate on the approved commit: running (the button waits for it), red while the author's AI
 * fixes it (a calm note, the output folded: it reruns on its own, nothing stopped — PR #218 of
 * tech.multi read as everything halted under a wall of red), or red waiting for a person (the alert,
 * output scrolled). Passed or absent says nothing.
 */
function MergeGateBanner({ review }: { review: Review }) {
  const t = useT();
  const gate = mergeGateOf(review);
  const status = mergeGateStatus(review);
  if (status === "running") {
    return (
      <p role="status" className="flex shrink-0 items-center gap-1.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("review.mergeGate.running")}
      </p>
    );
  }
  if (!gate || !status) return null;
  if (status === "conflict") {
    return (
      <p role="status" className={cn("shrink-0 rounded-md border px-2.5 py-1.5 text-xs", NOTICE_TONE.warn)}>
        {t("review.mergeGate.conflict", { base: review.base })}
      </p>
    );
  }
  if (status === "conflictFailed") {
    return (
      <p role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive">
        {t("review.mergeGate.conflictFailed", { base: review.base, max: MERGE_GATE_AUTO_RETRIES })}
      </p>
    );
  }
  if (status === "noVerifyScript") {
    return (
      <p role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive">
        {t("review.mergeGate.noVerifyScript")}
      </p>
    );
  }
  if (status === "fixing") {
    return (
      <div role="status" className={cn("shrink-0 rounded-md border px-2.5 py-1.5 text-xs", NOTICE_TONE.warn)}>
        <p>{t("review.mergeGate.fixing", { attempt: gate.failures ?? 1, max: MERGE_GATE_AUTO_RETRIES })}</p>
        {gate.output ? (
          <details className="mt-1">
            <summary className="cursor-pointer select-none opacity-80">{t("review.mergeGate.output")}</summary>
            <pre className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] opacity-90">{gate.output}</pre>
          </details>
        ) : null}
      </div>
    );
  }
  return (
    <div role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
      <p className="font-medium">{t("review.mergeGate.failed", { max: MERGE_GATE_AUTO_RETRIES })}</p>
      {gate.output ? (
        <pre className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] text-destructive/90">{gate.output}</pre>
      ) : null}
    </div>
  );
}

/** The human moves, pinned under the body: the merge is what the whole review is FOR. */
function Footer({
  review, actions, busy, mergeBusy, holdMerge, notice, onMerge, onRetry, onCancel,
}: {
  review: Review;
  actions: ReviewActions;
  busy: boolean;
  mergeBusy: boolean;
  /** The author's AI is working on the ready PR: the merge waits for it. */
  holdMerge: boolean;
  notice?: PanelNotice | null;
  onMerge: () => void;
  onRetry: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const gateHolds = mergeGateStatus(review) !== undefined;
  return (
    <>
      {holdMerge && actions.merge ? (
        <p role="status" className={cn("rounded-md border px-2.5 py-1.5 text-xs", NOTICE_TONE.warn)}>
          {t("review.merge.authorWorking")}
        </p>
      ) : null}
      {notice ? (
        // A refused merge can carry the whole gate log: capped and scrolled, or it pushes over the tabs.
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={cn("max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-md border px-2.5 py-1.5 text-xs", NOTICE_TONE[notice.tone])}
        >
          {notice.text}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {actions.merge ? (
          <Button
            type="button"
            size="sm"
            className="h-7 bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-500"
            disabled={mergeBusy || holdMerge || gateHolds}
            onClick={onMerge}
          >
            {mergeBusy ? (
              <>
                <Loader2 className="animate-spin" /> {t("review.merge.pending")}
              </>
            ) : (
              t("review.merge", { base: review.base })
            )}
          </Button>
        ) : null}
        {actions.retry ? (
          <Button type="button" variant="outline" size="sm" className="h-7 px-3 text-xs" disabled={busy || mergeBusy} onClick={onRetry}>
            {t("review.retry")}
          </Button>
        ) : null}
        {actions.cancel ? (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-3 text-xs text-muted-foreground" disabled={busy || mergeBusy} onClick={onCancel}>
            {t("review.cancel")}
          </Button>
        ) : null}
        {/* The reviewer's card is off the board: this is the one way to its terminal, to unstick an
            AI caught in a menu or an error loop. A closed review sends it to done (and the retention
            erases it), so the link goes with the review. */}
        {reviewIsOpen(review.phase) ? (
          <Link
            to={cardHref(review.projectId, review.reviewerCardId)}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <SquareTerminal className="h-3.5 w-3.5" />
            {t("review.panel.reviewerSession")}
          </Link>
        ) : null}
        <a
          href={`${review.prUrl}/files`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <FileDiff className="h-3.5 w-3.5" />
          {t("review.panel.diff")}
        </a>
        <a
          href={review.prUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t("review.panel.github")}
        </a>
      </div>
    </>
  );
}

/** One sentence on what is happening now: whose turn it is, or what the review waits for. */
function stageText(review: Review, authorWorking: boolean, t: typeof translate): string {
  const turnSide = review.phase === "reviewing" ? "reviewer" : review.phase === "fixing" ? "author" : null;
  if (review.usageLimitWait && review.usageLimitWait.side === turnSide) {
    return t(`review.stage.usageLimit.${turnSide}`, { time: formatResetAt(review.usageLimitWait.until, Date.now()) });
  }
  switch (review.phase) {
    case "reviewing":
      if (awaitingDecision(review)) return t("review.stage.decision");
      return review.round > 1
        ? t("review.stage.reviewing.next", { prev: review.round - 1 })
        : t("review.stage.reviewing.first");
    case "fixing":
      return t("review.stage.fixing");
    case "ready": {
      if (authorWorking) return t("review.stage.authorWorking");
      const gateStatus = mergeGateStatus(review);
      if (gateStatus === "failed") return t("review.stage.gateFailed");
      if (gateStatus === "fixing") return t("review.stage.gateFixing");
      if (gateStatus === "running") return t("review.stage.gateRunning");
      if (gateStatus === "conflict") return t("review.stage.gateConflict");
      if (gateStatus === "conflictFailed") return t("review.stage.gateConflictFailed");
      if (gateStatus === "noVerifyScript") return t("review.stage.gateNoVerifyScript");
      return t("review.stage.ready");
    }
    case "impasse":
      return t("review.stage.impasse");
    case "merged":
      return t("review.stage.merged");
    default:
      return t("review.stage.cancelled");
  }
}

/** "rodadas" is the model's code; every other reason is already written for people and shown as it is. */
function impasseText(reason: string | undefined, t: typeof translate): string {
  if (reason === IMPASSE_ROUNDS) return t("review.impasse.rodadas", { max: REVIEW_MAX_ROUNDS });
  return reason?.trim() || t("review.impasse.unknown");
}

