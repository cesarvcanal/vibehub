import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { useT } from "@/i18n";

export function CentralPendencyAnswerForm({ replyId, sendingReply, disabled, onReply }: PendencyReplyControls) {
  const t = useT();
  const [writtenAnswer, setWrittenAnswer] = React.useState("");
  const answerFieldId = `central-pendency-answer-${replyId}`;

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        onReply({ answer: writtenAnswer });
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
        disabled={disabled}
        className="w-full resize-y rounded-md border border-input bg-background px-2.5 py-2 text-sm leading-snug text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      />
      <Button type="submit" size="sm" disabled={disabled || writtenAnswer.trim() === ""} className="min-h-11 lg:min-h-9">
        {sendingReply !== null ? <Loader2 aria-hidden className="animate-spin" /> : null}
        {t("central.pendencies.answerSend")}
      </Button>
    </form>
  );
}
