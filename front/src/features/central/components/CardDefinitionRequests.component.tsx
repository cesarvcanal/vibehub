import * as React from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import type { DefinitionRequest } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { DefinitionAnswerDetail } from "@/features/central/components/DefinitionAnswerDetail.component";
import { DefinitionBlockingMark } from "@/features/central/components/DefinitionBlockingMark.component";
import { DefinitionRequestOptions } from "@/features/central/components/DefinitionRequestOptions.component";
import { DefinitionRequestReply } from "@/features/central/components/DefinitionRequestReply.component";
import { useCardDefinitionRequests, type CardDefinitionRequestsState } from "@/features/central/hooks/useCardDefinitionRequests.hook";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { useT } from "@/i18n";

type ReadyRequests = Extract<CardDefinitionRequestsState, { status: "ready" }>;

const BLOCK_CLASS = "space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3";
const ACTION_BUTTON_CLASS = "min-h-11 lg:min-h-9";
const QUIET_BLOCK_CLASS = "space-y-1 rounded-lg border border-border/80 bg-card/60 px-3 py-2";
const RECEIVED_ANSWERS_ID = "card-received-definition-answers";

export function CardDefinitionRequests({ cardId }: { cardId: string }) {
  const t = useT();
  const requests = useCardDefinitionRequests(cardId);
  const [receivedShown, setReceivedShown] = React.useState(false);

  if (requests.status === "loading") return null;
  if (requests.status === "failed") {
    return (
      <div role="alert" className="mt-2 space-y-2 rounded-lg border border-border/80 px-3 py-2 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">{t("definitionRequest.card.loadError")}</p>
        <p className="break-words">{apiErrorMessage(requests.error)}</p>
        <Button size="sm" variant="outline" onClick={requests.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  const { drafts, awaitingAnswer, awaitingDelivery, delivered } = requests.groups;
  if (drafts.length + awaitingAnswer.length + awaitingDelivery.length + delivered.length === 0) return null;
  const ReceivedChevron = receivedShown ? ChevronDown : ChevronRight;
  return (
    <div className="mt-2 flex max-h-[40vh] flex-col gap-2 overflow-y-auto overflow-x-hidden">
      {awaitingDelivery.map((request) => (
        <AnsweredRequest key={request.id} request={request} requests={requests} />
      ))}
      {drafts.map((request) => (
        <DraftRequest key={request.id} request={request} requests={requests} />
      ))}
      {awaitingAnswer.map((request) =>
        requests.canAnswer ? (
          <div key={request.id} role="group" aria-label={request.question} className={BLOCK_CLASS}>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-[11px] font-medium leading-snug text-amber-500">
              {t("definitionRequest.card.awaiting", { kind: t(`definitionRequest.kind.${request.kind}`) })}
              {request.blocksWorkNow ? <DefinitionBlockingMark /> : null}
            </p>
            <p className="break-words text-sm leading-snug text-foreground">{request.question}</p>
            <p className="break-words text-[11px] leading-snug text-muted-foreground">{t("central.pendencies.blocks", { blocks: request.blocks })}</p>
            <DeciderReply request={request} requests={requests} />
          </div>
        ) : (
          <div key={request.id} role="group" aria-label={request.question} className={QUIET_BLOCK_CLASS}>
            <p className="break-words text-[11px] font-medium leading-snug text-muted-foreground">
              {t("definitionRequest.card.awaiting", { kind: t(`definitionRequest.kind.${request.kind}`) })}
            </p>
            <p className="break-words text-[13px] leading-snug text-foreground">{request.question}</p>
          </div>
        ),
      )}
      {delivered.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={receivedShown}
            aria-controls={RECEIVED_ANSWERS_ID}
            onClick={() => setReceivedShown((shown) => !shown)}
            className="flex min-h-11 w-full items-center gap-1.5 rounded px-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-8"
          >
            <ReceivedChevron aria-hidden className="h-3.5 w-3.5 shrink-0" />
            {t("definitionRequest.card.received", { n: delivered.length })}
          </button>
          {receivedShown ? (
            <div id={RECEIVED_ANSWERS_ID} className="space-y-2">
              {delivered.map((request) => (
                <div key={request.id} role="group" aria-label={request.question} className={QUIET_BLOCK_CLASS}>
                  <p className="break-words text-[13px] font-medium leading-snug text-foreground">{request.question}</p>
                  <DefinitionAnswerDetail request={request} />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DraftRequest({ request, requests }: { request: DefinitionRequest; requests: ReadyRequests }) {
  const t = useT();
  const busy = requests.busy;
  const sending = requests.runningAction?.requestId === request.id && requests.runningAction.kind === "send";

  return (
    <div role="group" aria-label={request.question} className={BLOCK_CLASS}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-[11px] font-medium leading-snug text-amber-500">
        {t("definitionRequest.card.draft", { kind: t(`definitionRequest.kind.${request.kind}`) })}
        {request.blocksWorkNow ? <DefinitionBlockingMark /> : null}
      </p>
      <p className="break-words text-sm leading-snug text-foreground">{request.question}</p>
      <p className="break-words text-[11px] leading-snug text-muted-foreground">{t("central.pendencies.blocks", { blocks: request.blocks })}</p>
      {requests.canAnswer ? <DeciderReply request={request} requests={requests} /> : <DefinitionRequestOptions request={request} />}
      <div className="flex flex-wrap gap-2">
        {requests.canAnswer ? null : (
          <Button size="sm" disabled={busy} onClick={() => requests.runAction({ requestId: request.id, kind: "send" })} className={ACTION_BUTTON_CLASS}>
            {sending ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {t("definitionRequest.card.send")}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => requests.runAction({ requestId: request.id, kind: "discard" })}
          className={ACTION_BUTTON_CLASS}
        >
          {t("definitionRequest.card.discard")}
        </Button>
      </div>
      <ActionError request={request} requests={requests} />
    </div>
  );
}

function AnsweredRequest({ request, requests }: { request: DefinitionRequest; requests: ReadyRequests }) {
  const t = useT();
  const delivering = requests.runningAction?.requestId === request.id;

  return (
    <div role="group" aria-label={request.question} className={BLOCK_CLASS}>
      <p className="break-words text-[13px] leading-snug text-muted-foreground">{request.question}</p>
      <DefinitionAnswerDetail request={request} />
      {request.deliveryError ? (
        <p className="break-words text-xs leading-snug text-muted-foreground">
          {t("definitionRequest.card.notDelivered", { reason: request.deliveryError })}
        </p>
      ) : null}
      {request.deliveryInProgress ? (
        <p className="flex items-center gap-1.5 break-words text-xs leading-snug text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin" />
          {t("definitionRequest.card.delivering")}
        </p>
      ) : (
        <Button
          size="sm"
          disabled={requests.busy}
          onClick={() => requests.runAction({ requestId: request.id, kind: "deliver" })}
          className={ACTION_BUTTON_CLASS}
        >
          {delivering ? <Loader2 aria-hidden className="animate-spin" /> : null}
          {t("definitionRequest.card.deliver")}
        </Button>
      )}
      <ActionError request={request} requests={requests} />
    </div>
  );
}

function DeciderReply({ request, requests }: { request: DefinitionRequest; requests: ReadyRequests }) {
  const t = useT();
  const replyControls: PendencyReplyControls = {
    replyId: request.id,
    sendingReply: requests.sendingAnswer?.requestId === request.id ? requests.sendingAnswer : null,
    disabled: requests.busy,
    onReply: (reply) => requests.answerRequest({ requestId: request.id, ...reply }),
  };
  return (
    <>
      <p className="break-words text-xs leading-snug text-muted-foreground">{t("definitionRequest.card.deciderHint")}</p>
      <DefinitionRequestReply request={request} replyControls={replyControls} />
      {requests.failedAnswer?.requestId === request.id ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("definitionRequest.panel.answerError", { reason: apiErrorMessage(requests.failedAnswer.error) })}
        </p>
      ) : null}
    </>
  );
}

function ActionError({ request, requests }: { request: DefinitionRequest; requests: ReadyRequests }) {
  const t = useT();
  if (requests.failedAction?.requestId !== request.id) return null;
  return (
    <p role="alert" className="break-words text-xs leading-snug text-destructive">
      {t("definitionRequest.card.actionError", { reason: apiErrorMessage(requests.failedAction.error) })}
    </p>
  );
}
