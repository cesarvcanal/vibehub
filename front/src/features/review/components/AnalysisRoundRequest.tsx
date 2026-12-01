import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitCompareArrows, Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AnalysisReadModel } from "@/api/types";
import { boardApi } from "@/features/board/api";
import { cardAnalysisKey } from "@/features/board/lib/analysis";
import { analysisRoundRefusalCode } from "@/features/review/lib/analysisRounds";
import { apiErrorMessage } from "@/lib/apiError";
import { useT, type Translate } from "@/i18n";

const ROUND_BUTTON_CLASS = "h-7 shrink-0 gap-1.5 px-2.5 text-xs [&_svg]:size-3.5";

function refusalText(err: unknown, t: Translate): string {
  const code = analysisRoundRefusalCode(err);
  return code ? t(`analysis.round.error.${code}`) : apiErrorMessage(err);
}

export function AnalysisRoundRequest({ cardId, read, cardWorking }: { cardId: string; read: AnalysisReadModel; cardWorking: boolean }) {
  const t = useT();
  const queryClient = useQueryClient();
  const requestRound = useMutation({
    mutationFn: () => boardApi.requestAnalysisRound(cardId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: cardAnalysisKey(cardId) }),
  });
  const askedRound = read.analysis.nextRound;
  const failure = requestRound.isError ? <p role="alert" className="whitespace-pre-wrap text-xs text-destructive">{refusalText(requestRound.error, t)}</p> : null;
  if (askedRound) {
    const askedText = askedRound.sinceSha ? "analysis.round.requested" : "analysis.round.requestedWholePr";
    return (
      <div className="flex shrink-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs">
          <p role="status" className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 text-sky-300">
            <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" /> {t(askedText, { n: askedRound.round })}
          </p>
          {cardWorking ? null : (
            <Button
              type="button" size="sm" variant="outline" className={ROUND_BUTTON_CLASS}
              disabled={requestRound.isPending} onClick={() => requestRound.mutate()}
            >
              {requestRound.isPending ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              {t("analysis.round.redeliver")}
            </Button>
          )}
        </div>
        {failure}
      </div>
    );
  }
  if (!read.canRequestRound) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 rounded-md border border-border/60 bg-background/40 px-2.5 py-1.5 text-xs">
        <p className="min-w-0 flex-1 basis-48 text-muted-foreground">{t("analysis.round.newCommits")}</p>
        <Button
          type="button" size="sm" variant="outline" className={ROUND_BUTTON_CLASS}
          disabled={requestRound.isPending} onClick={() => requestRound.mutate()}
        >
          {requestRound.isPending ? <Loader2 className="animate-spin" /> : <GitCompareArrows />}
          {t("analysis.round.request")}
        </Button>
      </div>
      {failure}
    </div>
  );
}
