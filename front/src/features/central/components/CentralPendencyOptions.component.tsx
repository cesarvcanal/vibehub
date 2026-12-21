import * as React from "react";
import { Loader2 } from "lucide-react";
import type { CentralPendency } from "@/api/types";
import { Button } from "@/components/ui/button";
import type { CentralPanelReady } from "@/features/central/hooks/useCentralPanel.hook";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

export function CentralPendencyOptions({ pendency, options, panel }: { pendency: CentralPendency; options: string[]; panel: CentralPanelReady }) {
  const t = useT();
  const [writtenInstruction, setWrittenInstruction] = React.useState("");
  const instruction = writtenInstruction.trim();
  const sendingReply = panel.sendingAnswer?.pendencyId === pendency.id ? panel.sendingAnswer : null;
  const sendingAnyAnswer = panel.sendingAnswer !== null;
  const instructionFieldId = `central-pendency-instruction-${pendency.id}`;

  return (
    <div className="space-y-2">
      <div role="group" aria-label={pendency.question} className="flex flex-wrap gap-2">
        {options.map((option, position) => (
          <Button
            key={option}
            size="sm"
            variant={position === 0 ? "default" : "outline"}
            disabled={sendingAnyAnswer}
            onClick={() => panel.answerPendency({ pendencyId: pendency.id, answer: option, ...(instruction ? { instruction } : {}) })}
            className={cn(
              "h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left lg:min-h-9",
              position === 0 && "bg-amber-500 text-amber-950 shadow-none hover:bg-amber-400",
            )}
          >
            {sendingReply?.answer === option ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {option}
            {option === pendency.recommendedOption ? ` ${t("central.pendencies.recommended")}` : null}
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
        disabled={sendingAnyAnswer}
        className="block min-h-9 w-full resize-y rounded-md border border-amber-500/25 bg-transparent px-2.5 py-1.5 text-xs leading-snug text-foreground placeholder:text-muted-foreground focus-visible:border-amber-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      />
      {instruction ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p className="min-w-0 break-words text-[11px] leading-snug text-muted-foreground">{t("central.pendencies.instructionHint")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={sendingAnyAnswer}
            onClick={() => panel.answerPendency({ pendencyId: pendency.id, instruction })}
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
