import { CheckCircle2 } from "lucide-react";
import type { DefinitionRequest } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { AnsweredRequest, AwaitingAnswerRequest, DraftRequest } from "@/features/central/components/CardDefinitionRequests.component";
import { definitionRequestRule } from "@/features/central/rules/definitionRequest.rule";
import { useCardDefinitionRequests } from "@/features/central/hooks/useCardDefinitionRequests.hook";
import { useT } from "@/i18n";

const SECTION_CLASS = "space-y-2 border-b border-border/60 pb-4";
const TITLE_ID = "central-own-definition-requests-title";

export function CentralDefinitionRequests({ centralId }: { centralId: string }) {
  const t = useT();
  const requests = useCardDefinitionRequests(centralId);

  if (requests.status === "loading") return null;
  if (requests.status === "failed") {
    return (
      <div role="alert" className={`${SECTION_CLASS} text-xs text-muted-foreground`}>
        <p className="font-medium text-foreground">{t("definitionRequest.card.loadError")}</p>
        <p className="break-words">{apiErrorMessage(requests.error)}</p>
        <Button size="sm" variant="outline" onClick={requests.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  const { drafts, awaitingAnswer, awaitingDelivery, answered } = requests.groups;
  if (drafts.length + awaitingAnswer.length + awaitingDelivery.length + answered.length === 0) return null;

  return (
    <section aria-labelledby={TITLE_ID} className={SECTION_CLASS}>
      <h2 id={TITLE_ID} className="text-[13px] font-semibold text-foreground">
        {t("definitionRequest.central.title")}
      </h2>
      {drafts.map((request) => (
        <DraftRequest key={request.id} request={request} requests={requests} />
      ))}
      {awaitingDelivery.map((request) => (
        <AnsweredRequest key={request.id} request={request} requests={requests} />
      ))}
      {awaitingAnswer.map((request) => (
        <AwaitingAnswerRequest key={request.id} request={request} />
      ))}
      {answered.map((request) => (
        <DeliveredAnswer key={request.id} request={request} />
      ))}
    </section>
  );
}

function DeliveredAnswer({ request }: { request: DefinitionRequest }) {
  const t = useT();
  return (
    <div role="group" aria-label={request.question} className="space-y-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2">
      <p className="flex items-center gap-1.5 text-[11px] font-medium leading-snug text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 aria-hidden className="h-3.5 w-3.5 shrink-0" />
        {t("definitionRequest.central.answered")}
      </p>
      <p className="break-words text-[13px] leading-snug text-muted-foreground">{request.question}</p>
      <p className="whitespace-pre-wrap break-words text-sm leading-snug text-foreground">
        {t("definitionRequest.answeredBy", {
          name: request.answeredBy?.username ?? t("definitionRequest.someone"), answer: definitionRequestRule.readReplyText(request),
        })}
      </p>
    </div>
  );
}
