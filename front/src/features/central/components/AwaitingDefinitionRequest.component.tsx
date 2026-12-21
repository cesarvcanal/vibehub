import { Link } from "react-router-dom";
import type { ProjectDefinitionRequest } from "@/api/types";
import { apiErrorMessage } from "@/lib/apiError";
import { cardHref } from "@/features/board/lib/board";
import { DefinitionBlockingMark } from "@/features/central/components/DefinitionBlockingMark.component";
import { DefinitionRequestOptions } from "@/features/central/components/DefinitionRequestOptions.component";
import { DefinitionRequestReply } from "@/features/central/components/DefinitionRequestReply.component";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { useT } from "@/i18n";

export function AwaitingDefinitionRequest({
  request, replyControls, failedAnswer,
}: { request: ProjectDefinitionRequest; replyControls: PendencyReplyControls | null; failedAnswer: { error: unknown } | null }) {
  const t = useT();
  const requesterName = request.requestedBy?.username ?? t("definitionRequest.someone");

  return (
    <article aria-label={request.question} className="space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      {request.blocksWorkNow ? (
        <p>
          <DefinitionBlockingMark />
        </p>
      ) : null}
      <p className="break-words text-[11px] leading-snug text-muted-foreground">
        {request.cardReachable && request.cardId !== undefined ? (
          <>
            <span className="font-medium text-foreground">{requesterName}</span> <span>{t("definitionRequest.panel.origin")}</span>{" "}
            <Link
              to={cardHref(request.projectId, request.cardId)}
              className="font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {request.cardTitle}
            </Link>
          </>
        ) : (
          t("definitionRequest.panel.originUnreachable")
        )}
      </p>
      {request.kind === "validation" ? (
        <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("definitionRequest.panel.validation")}</p>
      ) : null}
      <p className="break-words text-sm leading-snug text-foreground">{request.question}</p>
      <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("central.pendencies.blocks", { blocks: request.blocks })}</p>
      {replyControls ? <DefinitionRequestReply request={request} replyControls={replyControls} /> : <DefinitionRequestOptions request={request} />}
      {failedAnswer ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("definitionRequest.panel.answerError", { reason: apiErrorMessage(failedAnswer.error) })}
        </p>
      ) : null}
    </article>
  );
}
