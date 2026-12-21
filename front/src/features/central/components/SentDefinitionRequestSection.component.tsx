import * as React from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { Card, ProjectDefinitionRequest } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { cn } from "@/lib/utils";
import { cardHref } from "@/features/board/lib/board";
import { DefinitionAnswerDetail } from "@/features/central/components/DefinitionAnswerDetail.component";
import { useSentDefinitionRequests } from "@/features/central/hooks/useSentDefinitionRequests.hook";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";
import { useT } from "@/i18n";

const SECTION_CLASS = "space-y-2 border-t border-border/60 pt-4";
const TITLE_ID = "central-sent-definition-requests-title";
const OLDER_ANSWERS_ID = "central-older-sent-answers";

export function SentDefinitionRequestSection({ central }: { central: Pick<Card, "id" | "projectId"> }) {
  const t = useT();
  const sentRequests = useSentDefinitionRequests(central);
  const [olderShown, setOlderShown] = React.useState(false);

  if (sentRequests.status === "loading") return null;
  if (sentRequests.status === "failed") {
    return (
      <div role="alert" className={cn(SECTION_CLASS, "text-xs text-muted-foreground")}>
        <p className="font-medium text-foreground">{t("definitionRequest.sent.loadError")}</p>
        <p className="break-words">{apiErrorMessage(sentRequests.error)}</p>
        <Button size="sm" variant="outline" onClick={sentRequests.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  const { awaitingAnswer, recentAnswers, olderAnswers } = sentRequests;
  if (awaitingAnswer.length + recentAnswers.length === 0) return null;
  const OlderChevron = olderShown ? ChevronDown : ChevronRight;
  const shownRequests = [...awaitingAnswer, ...recentAnswers, ...(olderShown ? olderAnswers : [])];

  return (
    <section aria-labelledby={TITLE_ID} className={SECTION_CLASS}>
      <h2 id={TITLE_ID} className="flex items-baseline gap-1.5 text-[13px] font-semibold text-foreground">
        {t("definitionRequest.sent.title")}
        {awaitingAnswer.length > 0 ? <span className="tabular-nums text-muted-foreground">{awaitingAnswer.length}</span> : null}
      </h2>
      <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("definitionRequest.sent.hint")}</p>
      <div id={OLDER_ANSWERS_ID} className="space-y-2">
        {shownRequests.map((request) => (
          <SentRequest key={request.id} request={request} projectId={central.projectId} />
        ))}
      </div>
      {olderAnswers.length > 0 ? (
        <button
          type="button"
          aria-expanded={olderShown}
          aria-controls={OLDER_ANSWERS_ID}
          onClick={() => setOlderShown((shown) => !shown)}
          className="flex min-h-11 w-full items-center gap-1.5 rounded px-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-8"
        >
          <OlderChevron aria-hidden className="h-3.5 w-3.5 shrink-0" />
          {t("definitionRequest.sent.older", { n: olderAnswers.length })}
        </button>
      ) : null}
    </section>
  );
}

function SentRequest({ request, projectId }: { request: ProjectDefinitionRequest; projectId: string }) {
  const t = useT();
  const answered = request.state === "answered";

  return (
    <article aria-label={request.question} className="space-y-1.5 rounded-lg border border-border/80 bg-card/60 px-3 py-2">
      <p className={cn("break-words text-[11px] font-semibold leading-snug", answered ? "text-emerald-500" : "text-amber-500")}>
        {answered ? t("definitionRequest.sent.answered") : t("definitionRequest.sent.awaiting")}
      </p>
      <p className="break-words text-[13px] font-medium leading-snug text-foreground">{request.question}</p>
      {answered ? <DefinitionAnswerDetail request={request} /> : null}
      <p className="break-words text-[11px] leading-snug text-muted-foreground">
        <SentRequestOrigin request={request} projectId={projectId} />
      </p>
      {answered ? (
        <p className="break-words text-[11px] leading-snug text-muted-foreground">
          {t(`definitionRequest.panel.delivery.${definitionRequestRule.readDelivery(request)}`)}
        </p>
      ) : null}
    </article>
  );
}

function SentRequestOrigin({ request, projectId }: { request: ProjectDefinitionRequest; projectId: string }) {
  const t = useT();
  if (request.fromCentral) return <>{t("definitionRequest.sent.originCentral")}</>;
  if (!request.cardReachable || request.cardId === undefined) return <>{t("definitionRequest.sent.originUnreachable")}</>;
  return (
    <>
      <span>{t("definitionRequest.sent.origin")}</span>{" "}
      <Link
        to={cardHref(projectId, request.cardId)}
        className="font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {request.cardTitle}
      </Link>
    </>
  );
}
