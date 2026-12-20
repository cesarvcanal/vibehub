import { Loader2 } from "lucide-react";
import type { WorkStepTimelineResponse, WorkStepView } from "@/api/types";
import { AgentTimelineView } from "@/features/board/components/SdkDetail";
import { useWorkStepTimeline } from "@/features/review/hooks/useWorkStepTimeline.hook";
import { apiErrorMessage } from "@/lib/apiError";
import { useT } from "@/i18n";

const NOTE_CLASS = "text-xs italic text-muted-foreground";

export function WorkStepTimeline({ cardId, step }: { cardId: string; step: WorkStepView }) {
  const t = useT();
  const { query, unavailable } = useWorkStepTimeline(cardId, step);
  if (query.isPending) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t("sdk.detail.loading")}
      </p>
    );
  }
  if (unavailable) return <p className={NOTE_CLASS}>{t("review.workSteps.timeline.unavailable")}</p>;
  if (query.isError) return <p className="text-xs text-destructive [overflow-wrap:anywhere]">{apiErrorMessage(query.error)}</p>;
  return <TimelineBody read={query.data} step={step} />;
}

function TimelineBody({ read, step }: { read: WorkStepTimelineResponse; step: WorkStepView }) {
  const t = useT();
  if ("timeline" in read && !read.timeline.found) return <p className={NOTE_CLASS}>{t("sdk.detail.agentNotFound")}</p>;
  const items = "timeline" in read ? read.timeline.items : read.items;
  const partial = "timeline" in read && read.timeline.partial === true;
  return (
    <>
      {partial ? <p className={`mb-2 ${NOTE_CLASS}`}>{t("sdk.detail.partial")}</p> : null}
      {items.length === 0 ? <p className={NOTE_CLASS}>{t("sdk.detail.noSteps")}</p> : null}
      <AgentTimelineView items={items} agentName={t(`review.workSteps.kind.${step.kind}`)} />
      {step.status === "running" ? (
        <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin text-primary" />
          {t("sdk.detail.live")}
        </p>
      ) : null}
    </>
  );
}
