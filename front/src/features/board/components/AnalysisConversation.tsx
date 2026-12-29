import { CheckCircle2, Loader2 } from "lucide-react";
import type { AnalysisConversation as Conversation, AnalysisReadModel, WorkStepView } from "@/api/types";
import { FleetChat, FleetChatSkeleton } from "@/features/board/components/FleetChat";
import { JumpToLatest, useStickToBottom } from "@/features/board/components/JumpToLatest";
import type { CardStateKind } from "@/features/board/lib/board";
import { analysisFleetChat, type FleetChatEntry } from "@/features/board/lib/fleetChat";
import { AnalysisRoundDivider } from "@/features/review/components/AnalysisRoundDivider";
import { AnalysisTimeline } from "@/features/review/components/AnalysisTimeline";
import { WorkSteps } from "@/features/review/components/WorkSteps.component";
import { WorkStepTimeline } from "@/features/review/components/WorkStepTimeline.component";
import { useAnalysisConversation } from "@/features/review/hooks/useAnalysisConversation.hook";
import { analysisConversationRounds } from "@/features/review/lib/analysisRounds";
import { apiErrorMessage } from "@/lib/apiError";
import { useT } from "@/i18n";

export function AnalysisConversation({ cardId, read, steps, cardState }: {
  cardId: string;
  read?: AnalysisReadModel;
  steps: WorkStepView[] | undefined;
  cardState: CardStateKind | undefined;
}) {
  const stepsShown = steps !== undefined && steps.length > 0;
  const conversationQuery = useAnalysisConversation(cardId, { followTalk: true, enabled: !stepsShown });
  const conversation = conversationQuery.data;
  const rounds = analysisConversationRounds(read?.analysis, conversation);
  const entries = conversation ? analysisFleetChat(conversation) : [];
  const stepsSeen = stepsShown ? steps.map((step) => `${step.id}:${step.status}`).join("|") : "";
  const bottomContent = `${entries.map((entry) => entry.id).join("|")}:${read?.timeline.length ?? 0}:${stepsSeen}`;
  const stick = useStickToBottom(bottomContent, { smooth: true });
  const fleet = stepsShown ? null : (
    <FleetSection
      isPending={conversationQuery.isPending}
      error={conversationQuery.error}
      conversation={conversation ?? null}
      conversationRound={rounds.conversationRound}
      entries={entries}
    />
  );
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={stick.scrollerRef}
        onScroll={stick.onScroll}
        onLoadCapture={stick.onContentLoad}
        data-testid="analysis-conversation-scroller"
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden pr-1"
      >
        {stepsShown ? <WorkSteps steps={steps} sides={undefined} timeline={(step) => <WorkStepTimeline cardId={cardId} step={step} />} /> : null}
        {rounds.conversationOfAskedRound ? null : fleet}
        {read ? <AnalysisTimeline timeline={read.timeline} analysis={read.analysis} cardState={cardState} /> : null}
        {rounds.conversationOfAskedRound ? fleet : null}
      </div>
      <JumpToLatest stick={stick} />
    </div>
  );
}

function FleetSection({ isPending, error, conversation, conversationRound, entries }: {
  isPending: boolean;
  error: Error | null;
  conversation: Conversation | null;
  conversationRound: number;
  entries: FleetChatEntry[];
}) {
  const t = useT();
  if (isPending) return <FleetChatSkeleton />;
  if (error) return <p className="text-xs text-destructive">{apiErrorMessage(error)}</p>;
  if (!conversation) return <p className="text-xs text-muted-foreground">{t("analysis.conversation.codeReview")}</p>;
  return (
    <>
      {conversationRound > 1 ? <AnalysisRoundDivider round={conversationRound} /> : null}
      <FleetConversation key={conversation.runId} conversation={conversation} entries={entries} />
    </>
  );
}

function FleetConversation({ conversation, entries }: {
  conversation: Conversation;
  entries: FleetChatEntry[];
}) {
  const t = useT();
  const answered = conversation.agents.filter((agent) => agent.status === "done").length;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="flex shrink-0 items-center gap-1.5 text-xs font-medium">
        {conversation.finished
          ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          : <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />}
        {t(conversation.finished ? "analysis.conversation.finished" : "analysis.conversation.working", {
          done: answered, total: conversation.agents.length,
        })}
      </p>
      <FleetChat entries={entries} label={t("analysis.conversation.aria")} />
    </div>
  );
}
