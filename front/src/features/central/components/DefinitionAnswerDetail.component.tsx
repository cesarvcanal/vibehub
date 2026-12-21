import type { DefinitionRequest } from "@/api/types";
import { getLanguage, useT } from "@/i18n";
import { dateUtils } from "@/utils/date.util";

const LABEL_CLASS = "text-[11px] font-medium leading-snug text-muted-foreground";
const VALUE_CLASS = "whitespace-pre-wrap break-words text-[13px] leading-snug text-foreground";

export function DefinitionAnswerDetail({
  request,
}: { request: Pick<DefinitionRequest, "options" | "answer" | "instruction" | "answeredBy" | "answeredAt"> }) {
  const t = useT();
  const answerLabel = request.options === undefined ? t("definitionRequest.answer.written") : t("definitionRequest.answer.chosenOption");

  return (
    <div className="space-y-1.5">
      <dl className="space-y-1.5">
        {request.answer === undefined ? null : (
          <div>
            <dt className={LABEL_CLASS}>{answerLabel}</dt>
            <dd className={VALUE_CLASS}>{request.answer}</dd>
          </div>
        )}
        {request.instruction === undefined ? null : (
          <div>
            <dt className={LABEL_CLASS}>{t("definitionRequest.answer.instruction")}</dt>
            <dd className={VALUE_CLASS}>{request.instruction}</dd>
          </div>
        )}
      </dl>
      <p className="break-words text-[11px] leading-snug text-muted-foreground">
        {t("definitionRequest.answer.by", { name: request.answeredBy?.username ?? t("definitionRequest.someone") })}
        {request.answeredAt === undefined ? null : (
          <>
            {" · "}
            <time dateTime={new Date(request.answeredAt).toISOString()}>{dateUtils.formatShortDateTime(request.answeredAt, getLanguage())}</time>
          </>
        )}
      </p>
    </div>
  );
}
