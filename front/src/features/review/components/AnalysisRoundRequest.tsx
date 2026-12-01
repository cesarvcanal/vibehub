import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitCompareArrows, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AnalysisReadModel } from "@/api/types";
import { boardApi } from "@/features/board/api";
import { cardAnalysisKey } from "@/features/board/lib/analysis";
import { apiErrorMessage } from "@/lib/apiError";
import { useT } from "@/i18n";

export function AnalysisRoundRequest({ cardId, read }: { cardId: string; read: AnalysisReadModel }) {
  const t = useT();
  const queryClient = useQueryClient();
  const requestRound = useMutation({
    mutationFn: () => boardApi.requestAnalysisRound(cardId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: cardAnalysisKey(cardId) }),
  });
  const askedRound = read.analysis.nextRound?.round;
  if (askedRound !== undefined) {
    return (
      <p role="status" className="flex shrink-0 items-center gap-1.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300">
        <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" /> {t("analysis.round.requested", { n: askedRound })}
      </p>
    );
  }
  if (!read.canRequestRound) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 rounded-md border border-border/60 bg-background/40 px-2.5 py-1.5 text-xs">
        <p className="min-w-0 flex-1 basis-48 text-muted-foreground">{t("analysis.round.newCommits")}</p>
        <Button
          type="button" size="sm" variant="outline" className="h-7 shrink-0 gap-1.5 px-2.5 text-xs [&_svg]:size-3.5"
          disabled={requestRound.isPending} onClick={() => requestRound.mutate()}
        >
          {requestRound.isPending ? <Loader2 className="animate-spin" /> : <GitCompareArrows />}
          {t("analysis.round.request")}
        </Button>
      </div>
      {requestRound.isError ? <p role="alert" className="whitespace-pre-wrap text-xs text-destructive">{apiErrorMessage(requestRound.error)}</p> : null}
    </div>
  );
}
