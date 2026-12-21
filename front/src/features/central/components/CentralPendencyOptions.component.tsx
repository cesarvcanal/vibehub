import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

export function CentralPendencyOptions({
  question, options, recommendedOption, replyId, sendingReply, disabled, onReply,
}: PendencyReplyControls & { question: string; options: string[]; recommendedOption?: string }) {
  const t = useT();
  const [writtenInstruction, setWrittenInstruction] = React.useState("");
  const instruction = writtenInstruction.trim();
  const instructionFieldId = `central-pendency-instruction-${replyId}`;

  return (
    <div className="space-y-2">
      <div role="group" aria-label={question} className="flex flex-wrap gap-2">
        {options.map((option, position) => (
          <Button
            key={option}
            size="sm"
            variant={position === 0 ? "default" : "outline"}
            disabled={disabled}
            onClick={() => onReply({ answer: option, ...(instruction ? { instruction } : {}) })}
            className={cn(
              "h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left lg:min-h-9",
              position === 0 && "bg-amber-500 text-amber-950 shadow-none hover:bg-amber-400",
            )}
          >
            {sendingReply?.answer === option ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {option}
            {option === recommendedOption ? ` ${t("central.pendencies.recommended")}` : null}
          </Button>
        ))}
      </div>
      <label htmlFor={instructionFieldId} className="sr-only">
        {t("central.pendencies.instructionLabel")}
      </label>
      <textarea
        id={instructionFieldId}
        rows={1}
        value={writtenInstruction}
        onChange={(event) => setWrittenInstruction(event.target.value)}
        placeholder={t("central.pendencies.instructionLabel")}
        disabled={disabled}
        className="block min-h-9 w-full resize-y rounded-md border border-amber-500/25 bg-transparent px-2.5 py-1.5 text-xs leading-snug text-foreground placeholder:text-muted-foreground focus-visible:border-amber-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      />
      {instruction ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p className="min-w-0 break-words text-[11px] leading-snug text-muted-foreground">{t("central.pendencies.instructionHint")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => onReply({ instruction })}
            className="h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left lg:min-h-8"
          >
            {sendingReply !== null && sendingReply.answer === undefined ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {t("central.pendencies.instructionSendAlone")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
