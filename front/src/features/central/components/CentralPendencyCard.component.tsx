import type { CentralPendency } from "@/api/types";
import { apiErrorMessage } from "@/lib/apiError";
import { CentralPendencyAnswerForm } from "@/features/central/components/CentralPendencyAnswerForm.component";
import { CentralPendencyOptions } from "@/features/central/components/CentralPendencyOptions.component";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { useT } from "@/i18n";

export function CentralPendencyCard({
  pendency, replyControls, failedAnswer,
}: { pendency: CentralPendency; replyControls: PendencyReplyControls; failedAnswer: { error: unknown } | null }) {
  const t = useT();

  return (
    <div data-pendency={pendency.id} className="space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("central.pendencies.blocks", { blocks: pendency.blocks })}</p>
      <p className="break-words text-sm leading-snug text-foreground">{pendency.question}</p>
      {pendency.options ? (
        <CentralPendencyOptions
          question={pendency.question} options={pendency.options} recommendedOption={pendency.recommendedOption} {...replyControls}
        />
      ) : (
        <CentralPendencyAnswerForm {...replyControls} />
      )}
      {failedAnswer ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("central.pendencies.answerError", { reason: apiErrorMessage(failedAnswer.error) })}
        </p>
      ) : null}
    </div>
  );
}
