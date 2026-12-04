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
import { conversationPredatesAskedRound, shownConversationRound } from "@/features/review/lib/analysisRounds";
import { apiErrorMessage } from "@/lib/apiError";
import { useT } from "@/i18n";

const CONVERSATION_POLL_MS = 8_000;

export function AnalysisConversation({ cardId, read, cardState }: {
  cardId: string;
  read?: AnalysisReadModel;
  cardState: CardStateKind | undefined;
}) {
  const askedRound = read?.analysis.nextRound;
  const fleetMayStillCome = (read === undefined || askedRound !== undefined) && cardMayRunFleet(cardState);
  const awaitsFleet = (shown: Conversation | null | undefined) =>
    fleetMayStillCome && shown !== undefined && (shown === null || conversationPredatesAskedRound(shown, askedRound));
  const conversationQuery = useQuery({
    queryKey: cardAnalysisConversationKey(cardId),
    queryFn: () => boardApi.readAnalysisConversation(cardId),
    refetchInterval: (query) => {
      const conversation = query.state.data;
      const fleetTalking = conversation ? !conversation.finished : false;
      return awaitsFleet(conversation) || fleetTalking ? CONVERSATION_POLL_MS : false;
    },
  });
  const conversation = conversationQuery.data;
  const [waitedForFleet, setWaitedForFleet] = React.useState(false);
  const fleetGathering = awaitsFleet(conversation);
  if (fleetGathering && !waitedForFleet) setWaitedForFleet(true);
  const entries = conversation ? analysisFleetChat(conversation) : [];
  const shownPredatesAskedRound = conversation ? conversationPredatesAskedRound(conversation, askedRound) : false;
  const conversationRound = shownConversationRound(read?.analysis, shownPredatesAskedRound);
  const gatheringRound = fleetGathering ? askedRound?.round ?? 1 : undefined;
  const bottomContent = `${entries.map((entry) => entry.id).join("|")}:${read?.timeline.length ?? 0}`;
  const stick = useStickToBottom(bottomContent, { smooth: true });
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={stick.scrollerRef}
        onScroll={stick.onScroll}
        data-testid="analysis-conversation-scroller"
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden pr-1"
      >
        <FleetSection
          isPending={conversationQuery.isPending}
          error={conversationQuery.error}
          conversation={conversation ?? null}
          conversationRound={conversationRound}
          gatheringRound={gatheringRound}
          entries={entries}
          speechesArriveLive={waitedForFleet}
        />
        {read ? <AnalysisTimeline timeline={read.timeline} analysis={read.analysis} cardState={cardState} /> : null}
      </div>
      <JumpToLatest stick={stick} />
    </div>
  );
}

function FleetSection({ isPending, error, conversation, conversationRound, gatheringRound, entries, speechesArriveLive }: {
  isPending: boolean;
  error: Error | null;
  conversation: Conversation | null;
  conversationRound: number;
  gatheringRound: number | undefined;
  entries: FleetChatEntry[];
  speechesArriveLive: boolean;
}) {
  const t = useT();
  if (isPending) return <FleetChatSkeleton />;
  if (error) return <p className="text-xs text-destructive">{apiErrorMessage(error)}</p>;
  if (!conversation && gatheringRound === undefined) {
    return <p className="text-xs text-muted-foreground">{t("analysis.conversation.empty")}</p>;
  }
  return (
    <>
      {conversation ? (
        <>
          {conversationRound > 1 ? <AnalysisRoundDivider round={conversationRound} /> : null}
          <FleetConversation conversation={conversation} entries={entries} speechesArriveLive={speechesArriveLive} />
        </>
      ) : null}
      {gatheringRound === undefined ? null : (
        <>
          {gatheringRound > 1 ? <AnalysisRoundDivider round={gatheringRound} /> : null}
          <FleetGathering title={t("analysis.conversation.gathering.title")} body={t("analysis.conversation.gathering.body")} />
        </>
      )}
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
