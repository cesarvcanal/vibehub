import type * as React from "react";
import { RotateCw } from "lucide-react";
import type { Review, ReviewFleetRun, ReviewWorking, WorkStepView } from "@/api/types";
import { Button } from "@/components/ui/button";
import { JumpToLatest, useStickToBottom } from "@/features/board/components/JumpToLatest";
import { ReviewFleet, type RunAgentDetail } from "@/features/board/components/ReviewFleet";
import { nextFleetRound, type RerunAvailability } from "@/features/board/lib/review";
import { fleetsByRound } from "@/features/board/lib/reviewFleet";
import type { RunConversationRead } from "@/features/board/types/reviewConversation";
import { RoundSeparator } from "@/features/review/components/RoundSeparator.component";
import { WorkSteps } from "@/features/review/components/WorkSteps.component";
import type { WorkStepSides } from "@/features/review/types/workStep.types";
import { useT } from "@/i18n";

export function ReviewAgentsTab({
  review, working, fleet, steps, sides, stepTimeline, conversations, agentDetail, rerun, busy, onRerun,
}: {
  review: Review;
  working: ReviewWorking;
  fleet: ReviewFleetRun[];
  steps: WorkStepView[];
  sides: WorkStepSides;
  stepTimeline: (step: WorkStepView) => React.ReactNode;
  conversations?: ReadonlyMap<string, RunConversationRead>;
  agentDetail?: RunAgentDetail;
  rerun: RerunAvailability;
  busy: boolean;
  onRerun: () => void;
}) {
  const t = useT();
  const authorOnReadyPr = review.phase === "ready" && working.author;
  const runsByRound = fleetsByRound(review, fleet);
  const rounds = [...runsByRound.keys()].sort((first, second) => first - second);
  const agentsAnswered = [...runsByRound.values()].flat().reduce((total, run) => total + run.done, 0);
  const stepsSeen = steps.map((step) => `${step.id}:${step.status}`).join("|");
  const stick = useStickToBottom(`${rounds.length}:${agentsAnswered}:${stepsSeen}`);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={stick.scrollerRef}
          onScroll={stick.onScroll}
          onLoadCapture={stick.onContentLoad}
          data-testid="review-agents"
          role="log"
          aria-live="polite"
          aria-label={t("review.tab.agents")}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-0.5 py-2"
        >
          {steps.length > 0 ? (
            <WorkSteps steps={steps} sides={sides} timeline={stepTimeline} />
          ) : rounds.length === 0 ? (
            <p className="mx-auto max-w-[34ch] py-6 text-center text-xs leading-relaxed text-muted-foreground">{t("review.agents.codeReview")}</p>
          ) : (
            rounds.map((round) => (
              <RoundAgents
                key={round}
                round={round}
                runs={runsByRound.get(round)!}
                conversations={conversations}
                agentDetail={agentDetail}
              />
            ))
          )}
        </div>
        <JumpToLatest stick={stick} />
      </div>
      {rerun === "hidden" ? null : (
        <RerunBar
          nextRound={nextFleetRound(review)}
          rerun={authorOnReadyPr ? "waiting" : rerun}
          authorWorking={review.phase === "fixing" || authorOnReadyPr}
          busy={busy}
          onRerun={onRerun}
        />
      )}
    </div>
  );
}

function RoundAgents({
  round, runs, conversations, agentDetail,
}: {
  round: number;
  runs: ReviewFleetRun[];
  conversations?: ReadonlyMap<string, RunConversationRead>;
  agentDetail?: RunAgentDetail;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <RoundSeparator round={round} at={runs[0]!.at} />
      <ReviewFleet round={round} runs={runs} conversations={conversations} agentDetail={agentDetail} />
    </section>
  );
}

function RerunBar({
  nextRound, rerun, authorWorking, busy, onRerun,
}: {
  nextRound: number;
  rerun: Exclude<RerunAvailability, "hidden">;
  authorWorking: boolean;
  busy: boolean;
  onRerun: () => void;
}) {
  const t = useT();
  const hint = rerun === "open"
    ? t("review.rerun.open", { round: nextRound })
    : t(authorWorking ? "review.rerun.waitingAuthor" : "review.rerun.waitingAgents");
  return (
    <div className="flex shrink-0 items-center gap-3 border-t border-border/50 pt-2">
      <Button type="button" size="sm" variant="outline" className="h-7 shrink-0 gap-1 px-3 text-xs" disabled={rerun !== "open" || busy} onClick={onRerun}>
        <RotateCw className="h-3.5 w-3.5" />
        {t("review.rerun")}
      </Button>
      <p className="min-w-0 text-[11px] leading-snug text-muted-foreground">{hint}</p>
    </div>
  );
}
