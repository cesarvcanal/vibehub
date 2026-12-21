import * as React from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import type { Card, ProjectDefinitionRequest } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { cn } from "@/lib/utils";
import { cardHref } from "@/features/board/lib/board";
import { DefinitionBlockingMark } from "@/features/central/components/DefinitionBlockingMark.component";
import { DefinitionRequestOptions } from "@/features/central/components/DefinitionRequestOptions.component";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";
import { useProjectDefinitionRequests, type ProjectDefinitionRequestsReady } from "@/features/central/hooks/useProjectDefinitionRequests.hook";
import { useT } from "@/i18n";

const SECTION_CLASS = "space-y-2 border-b border-border/60 pb-4";
const TITLE_ID = "central-definition-requests-title";

export function DefinitionRequestSection({ central }: { central: Pick<Card, "id" | "projectId"> }) {
  const t = useT();
  const requests = useProjectDefinitionRequests(central);
  const [answeredShown, setAnsweredShown] = React.useState(false);

  if (requests.status === "loading") return null;
  if (requests.status === "failed") {
    return (
      <div role="alert" className={cn(SECTION_CLASS, "text-xs text-muted-foreground")}>
        <p className="font-medium text-foreground">{t("definitionRequest.panel.loadError")}</p>
        <p className="break-words">{apiErrorMessage(requests.error)}</p>
        <Button size="sm" variant="outline" onClick={requests.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  const { awaitingAnswer, answered, canAnswer } = requests;
  if (!canAnswer && awaitingAnswer.length + answered.length === 0) return null;
  const AnsweredChevron = answeredShown ? ChevronDown : ChevronRight;

  return (
    <section aria-labelledby={TITLE_ID} className={SECTION_CLASS}>
      <h2 id={TITLE_ID} className="flex items-baseline gap-1.5 text-[13px] font-semibold text-foreground">
        {t("definitionRequest.panel.title")}
        {awaitingAnswer.length > 0 ? <span className="tabular-nums text-amber-500">{awaitingAnswer.length}</span> : null}
      </h2>
      {canAnswer ? null : <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("definitionRequest.panel.readOnly")}</p>}
      {canAnswer && awaitingAnswer.length === 0 ? (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("definitionRequest.panel.empty")}</p>
      ) : null}
      {awaitingAnswer.map((request) => (
        <AwaitingRequest key={request.id} request={request} requests={requests} projectId={central.projectId} />
      ))}
      {answered.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={answeredShown}
            aria-controls="central-answered-definition-requests"
            onClick={() => setAnsweredShown((shown) => !shown)}
            className="flex min-h-11 w-full items-center gap-1.5 rounded px-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-8"
          >
            <AnsweredChevron aria-hidden className="h-3.5 w-3.5 shrink-0" />
            {t("definitionRequest.panel.answered", { n: answered.length })}
          </button>
          {answeredShown ? (
            <ul id="central-answered-definition-requests" className="space-y-2">
              {answered.map((request) => (
                <li key={request.id} className="space-y-0.5 rounded-md px-1.5 py-1 text-[13px] leading-snug">
                  <p className="break-words font-medium text-muted-foreground">{request.question}</p>
                  <p className="whitespace-pre-wrap break-words text-foreground">
                    {t("definitionRequest.answeredBy", {
                      name: request.answeredBy?.username ?? t("definitionRequest.someone"),
                      answer: request.answer ?? "",
                    })}
                  </p>
                  <p className="break-words text-[11px] text-muted-foreground">{t(`definitionRequest.panel.delivery.${definitionRequestRule.readDelivery(request)}`)}</p>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function AwaitingRequest({
  request, requests, projectId,
}: { request: ProjectDefinitionRequest; requests: ProjectDefinitionRequestsReady; projectId: string }) {
  const t = useT();
  const failedAnswer = requests.failedAnswer?.requestId === request.id ? requests.failedAnswer : null;
  const requesterName = request.requestedBy?.username ?? t("definitionRequest.someone");

  return (
    <div role="group" aria-label={request.question} className="space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      {request.blocksWorkNow ? (
        <p>
          <DefinitionBlockingMark />
        </p>
      ) : null}
      <p className="break-words text-[11px] leading-snug text-muted-foreground">
        {request.cardTitle === undefined ? (
          t("definitionRequest.panel.originGone", { name: requesterName })
        ) : (
          <>
            <span>{t("definitionRequest.panel.origin", { name: requesterName })}</span>{" "}
            {request.cardReachable ? (
              <Link
                to={cardHref(projectId, request.cardId)}
                className="font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {request.cardTitle}
              </Link>
            ) : (
              <span className="font-medium text-foreground">{request.cardTitle}</span>
            )}
          </>
        )}
      </p>
      {request.kind === "validation" ? (
        <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("definitionRequest.panel.validation")}</p>
      ) : null}
      <p className="break-words text-sm leading-snug text-foreground">{request.question}</p>
      <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("central.pendencies.blocks", { blocks: request.blocks })}</p>
      {requests.canAnswer ? <AnswerControls request={request} requests={requests} /> : <DefinitionRequestOptions request={request} />}
      {failedAnswer ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("definitionRequest.panel.answerError", { reason: apiErrorMessage(failedAnswer.error) })}
        </p>
      ) : null}
    </div>
  );
}

function AnswerControls({ request, requests }: { request: ProjectDefinitionRequest; requests: ProjectDefinitionRequestsReady }) {
  const t = useT();
  const [writtenAnswer, setWrittenAnswer] = React.useState("");
  const sendingThisAnswer = requests.sendingAnswer?.requestId === request.id ? requests.sendingAnswer.answer : null;
  const sendingAnyAnswer = requests.sendingAnswer !== null;
  const answerFieldId = `central-definition-answer-${request.id}`;

  if (request.options) {
    return (
      <div className="flex flex-wrap gap-2">
        {request.options.map((option, position) => (
          <Button
            key={option}
            size="sm"
            variant={position === 0 ? "default" : "outline"}
            disabled={sendingAnyAnswer}
            onClick={() => requests.answerRequest({ requestId: request.id, answer: option })}
            className={cn(
              "h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left lg:min-h-9",
              position === 0 && "bg-amber-500 text-amber-950 shadow-none hover:bg-amber-400",
            )}
          >
            {sendingThisAnswer === option ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {option}
            {option === request.recommendedOption ? ` ${t("central.pendencies.recommended")}` : null}
          </Button>
        ))}
      </div>
    );
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        requests.answerRequest({ requestId: request.id, answer: writtenAnswer });
      }}
    >
      <label htmlFor={answerFieldId} className="sr-only">
        {t("central.pendencies.answerLabel")}
      </label>
      <textarea
        id={answerFieldId}
        rows={3}
        value={writtenAnswer}
        onChange={(event) => setWrittenAnswer(event.target.value)}
        placeholder={t("central.pendencies.answerLabel")}
        disabled={sendingAnyAnswer}
        className="w-full resize-y rounded-md border border-input bg-background px-2.5 py-2 text-sm leading-snug text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      />
      <Button type="submit" size="sm" disabled={sendingAnyAnswer || writtenAnswer.trim() === ""} className="min-h-11 lg:min-h-9">
        {sendingThisAnswer !== null ? <Loader2 aria-hidden className="animate-spin" /> : null}
        {t("central.pendencies.answerSend")}
      </Button>
    </form>
  );
}
