import { RotateCw } from "lucide-react";
import type { Review, ReviewFleetRun, ReviewWorking } from "@/api/types";
import { Button } from "@/components/ui/button";
import { FleetChatSkeleton, FleetGathering } from "@/features/board/components/FleetChat";
import { JumpToLatest, useStickToBottom } from "@/features/board/components/JumpToLatest";
import { ReviewFleet, type RunAgentDetail } from "@/features/board/components/ReviewFleet";
import type { RerunAvailability } from "@/features/board/lib/review";
import { fleetsByRound } from "@/features/board/lib/reviewFleet";
import { chatClockText } from "@/features/board/lib/fleetChat";
import type { RunConversationRead } from "@/features/board/types/reviewConversation";
import { useT } from "@/i18n";

export function ReviewAgentsTab({
  review, working, fleet, conversations, agentDetail, rerun, busy, onRerun,
}: {
  review: Review;
  working: ReviewWorking;
  fleet: ReviewFleetRun[];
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
  const stick = useStickToBottom(`${rounds.length}:${agentsAnswered}`);
  const nextFleetRound = review.lastSubmitRound === review.round ? review.round + 1 : review.round;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={stick.scrollerRef}
          onScroll={stick.onScroll}
          data-testid="review-agents"
          role="log"
          aria-live="polite"
          aria-label={t("review.tab.agents")}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-0.5 py-2"
        >
          {rounds.length === 0 ? (
            <div className="flex flex-col items-center gap-4 py-4">
              {working.reviewer ? (
                <>
                  <FleetGathering title={t("review.agents.gathering.title")} body={t("review.agents.gathering.body")} />
                  <FleetChatSkeleton />
                </>
              ) : (
                <div className="flex max-w-[34ch] flex-col gap-1 py-6 text-center">
                  <p className="text-sm font-semibold">{t("review.agents.empty.title")}</p>
                  <p className="text-xs leading-relaxed text-muted-foreground">{t("review.agents.empty.body")}</p>
                </div>
              )}
            </div>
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
          nextRound={nextFleetRound}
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
  const t = useT();
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div data-testid="review-agents-round" className="flex items-center gap-2 py-1.5 text-xs font-semibold text-foreground/80">
        <span aria-hidden className="h-px flex-1 bg-border" />
        <span className="rounded-full border border-border/70 bg-card/60 px-2.5 py-0.5">
          {t("review.agents.round", { round })}
          <span className="ml-1.5 font-normal text-muted-foreground">{chatClockText(runs[0]!.at)}</span>
        </span>
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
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
