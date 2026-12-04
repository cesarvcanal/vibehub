import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import type { AnalysisConversation as Conversation, AnalysisReadModel } from "@/api/types";
import { boardApi } from "@/features/board/api";
import { FleetChat, FleetChatSkeleton, FleetGathering } from "@/features/board/components/FleetChat";
import { JumpToLatest, useStickToBottom } from "@/features/board/components/JumpToLatest";
import { cardAnalysisConversationKey, cardMayRunFleet } from "@/features/board/lib/analysis";
import type { CardStateKind } from "@/features/board/lib/board";
import { analysisFleetChat, type FleetChatEntry } from "@/features/board/lib/fleetChat";
import { AnalysisRoundDivider } from "@/features/review/components/AnalysisRoundDivider";
import { AnalysisTimeline } from "@/features/review/components/AnalysisTimeline";
import { analysisConversationRounds } from "@/features/review/lib/analysisRounds";
import { apiErrorMessage } from "@/lib/apiError";
import { useT } from "@/i18n";

const CONVERSATION_POLL_MS = 8_000;

export function AnalysisConversation({ cardId, read, cardState }: {
  cardId: string;
  read?: AnalysisReadModel;
  cardState: CardStateKind | undefined;
}) {
  const analysis = read?.analysis;
  const fleetMayRun = cardMayRunFleet(cardState);
  const conversationQuery = useQuery({
    queryKey: cardAnalysisConversationKey(cardId),
    queryFn: () => boardApi.readAnalysisConversation(cardId),
    refetchInterval: (query) => {
      const conversation = query.state.data;
      const fleetTalking = conversation ? !conversation.finished : false;
      const awaitsFleet = analysisConversationRounds(analysis, fleetMayRun, conversation).gatheringRound !== undefined;
      return awaitsFleet || fleetTalking ? CONVERSATION_POLL_MS : false;
    },
  });
  const conversation = conversationQuery.data;
  const rounds = analysisConversationRounds(analysis, fleetMayRun, conversation);
  const [gatheredRound, setGatheredRound] = React.useState<number>();
  if (rounds.gatheringRound !== undefined && rounds.gatheringRound !== gatheredRound) setGatheredRound(rounds.gatheringRound);
  const entries = conversation ? analysisFleetChat(conversation) : [];
  const bottomContent = `${entries.map((entry) => entry.id).join("|")}:${read?.timeline.length ?? 0}`;
  const stick = useStickToBottom(bottomContent, { smooth: true });
  const fleet = (
    <FleetSection
      isPending={conversationQuery.isPending}
      error={conversationQuery.error}
      conversation={conversation ?? null}
      conversationRound={rounds.conversationRound}
      gathering={rounds.gatheringRound !== undefined}
      entries={entries}
      speechesArriveLive={gatheredRound === rounds.conversationRound}
    />
  );
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={stick.scrollerRef}
        onScroll={stick.onScroll}
        data-testid="analysis-conversation-scroller"
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden pr-1"
      >
        {rounds.conversationOfAskedRound ? null : fleet}
        {read ? <AnalysisTimeline timeline={read.timeline} analysis={read.analysis} cardState={cardState} /> : null}
        {rounds.conversationOfAskedRound ? fleet : null}
        {rounds.gatheringRound === undefined ? null : <FleetGatheringRound round={rounds.gatheringRound} />}
      </div>
      <JumpToLatest stick={stick} />
    </div>
  );
}

function FleetSection({ isPending, error, conversation, conversationRound, gathering, entries, speechesArriveLive }: {
  isPending: boolean;
  error: Error | null;
  conversation: Conversation | null;
  conversationRound: number;
  gathering: boolean;
  entries: FleetChatEntry[];
  speechesArriveLive: boolean;
}) {
  const t = useT();
  if (isPending) return <FleetChatSkeleton />;
  if (error) return <p className="text-xs text-destructive">{apiErrorMessage(error)}</p>;
  if (conversation) {
    return (
      <>
        {conversationRound > 1 ? <AnalysisRoundDivider round={conversationRound} /> : null}
        <FleetConversation key={conversation.runId} conversation={conversation} entries={entries} speechesArriveLive={speechesArriveLive} />
      </>
    );
  }
  if (gathering) return null;
  return <p className="text-xs text-muted-foreground">{t("analysis.conversation.empty")}</p>;
}

function FleetGatheringRound({ round }: { round: number }) {
  const t = useT();
  return (
    <>
      {round > 1 ? <AnalysisRoundDivider round={round} /> : null}
      <FleetGathering title={t("analysis.conversation.gathering.title")} body={t("analysis.conversation.gathering.body")} />
    </>
  );
}

function FleetConversation({ conversation, entries, speechesArriveLive }: {
  conversation: Conversation;
  entries: FleetChatEntry[];
  speechesArriveLive: boolean;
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
      <FleetChat entries={entries} label={t("analysis.conversation.aria")} allArriveLive={speechesArriveLive} />
    </div>
  );
}
