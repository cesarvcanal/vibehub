import { useQuery } from "@tanstack/react-query";
import { boardApi } from "@/features/board/api";
import { cardAnalysisConversationKey } from "@/features/board/lib/analysis";

const CONVERSATION_POLL_MS = 8_000;

export function useAnalysisConversation(cardId: string, { followTalk, enabled }: { followTalk: boolean; enabled: boolean }) {
  return useQuery({
    queryKey: cardAnalysisConversationKey(cardId),
    enabled,
    queryFn: () => boardApi.readAnalysisConversation(cardId),
    refetchInterval: (query) => {
      const savedConversationTalking = query.state.data ? !query.state.data.finished : false;
      return followTalk && savedConversationTalking ? CONVERSATION_POLL_MS : false;
    },
  });
}
