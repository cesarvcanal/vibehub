import * as React from "react";
import type { WorkStepSide, WorkStepView } from "@/api/types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { FleetRow } from "@/features/board/components/SdkDetail";
import { toolHeadline } from "@/features/board/lib/sdkChat";
import { formatDuration } from "@/features/board/lib/sdkDetail";
import { RoundSeparator } from "@/features/review/components/RoundSeparator.component";
import { workStepsRule } from "@/features/review/rules/workSteps.rule";
import { useNow, usePageVisible } from "@/lib/useNow";
import type { WorkStepSides } from "@/features/review/types/workStep.types";
import { useT, type Translate } from "@/i18n";

function nowColumnText(step: WorkStepView, t: Translate): string {
  if (step.status === "running") return step.currentTool ? toolHeadline(step.currentTool.name, step.currentTool.input).title : "";
  if (step.status === "done") return step.summary ?? "";
  const statusText = t(`review.workSteps.status.${step.status}`);
  return step.summary === undefined ? statusText : t("review.workSteps.statusWithSummary", { status: statusText, summary: step.summary });
}

export function WorkSteps({ steps, sides, timeline }: {
  steps: WorkStepView[];
  sides: WorkStepSides | undefined;
  timeline: (step: WorkStepView) => React.ReactNode;
}) {
  const t = useT();
  const [openStepId, setOpenStepId] = React.useState<string | null>(null);
  const anyRunning = steps.some((step) => step.status === "running");
  const visible = usePageVisible();
  const now = useNow(anyRunning && visible);
  const rounds = workStepsRule.groupByRound(steps);
  const openStep = steps.find((step) => step.id === openStepId);
  const sideLabel = (side: WorkStepSide | undefined): string | null =>
    side && sides ? t(`review.workSteps.side.${side}`, { name: sides[side] }) : null;

  return (
    <>
      {rounds.map((round) => (
        <section key={round.round} aria-label={t("review.workSteps.aria", { round: round.round })} className="flex min-w-0 flex-col gap-2.5">
          <RoundSeparator round={round.round} at={round.startedAt} />
          {round.groups.map((group) => (
            <div key={group.side ?? "analysis"} className="flex min-w-0 flex-col gap-1">
              <SideLabel label={sideLabel(group.side)} />
              <div className="rounded-md border border-border/70 bg-muted/40 px-1.5 py-1 text-xs">
                {group.steps.map((step) => (
                  <FleetRow
                    key={step.id}
                    testId="work-step"
                    status={workStepsRule.rowStatus(step)}
                    name={t(`review.workSteps.kind.${step.kind}`)}
                    now={nowColumnText(step, t)}
                    nowWraps
                    actions={step.actions}
                    durationMs={workStepsRule.elapsedMs(step, now)}
                    onClick={() => setOpenStepId(step.id)}
                  />
                ))}
              </div>
            </div>
          ))}
        </section>
      ))}
      <Dialog open={openStep !== undefined} onOpenChange={(open) => { if (!open) setOpenStepId(null); }}>
        <DialogContent
          data-testid="work-step-timeline"
          className="flex h-[min(86vh,820px)] w-[min(960px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0"
        >
          {openStep ? (
            <>
              <TimelineHeader step={openStep} sideLabel={sideLabel(workStepsRule.sideOf(openStep))} elapsedMs={workStepsRule.elapsedMs(openStep, now)} />
              <div className="min-h-0 flex-1 overflow-auto px-5 py-4 text-sm">{timeline(openStep)}</div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SideLabel({ label }: { label: string | null }) {
  if (!label) return null;
  return <p className="px-1 text-[11px] font-medium text-muted-foreground">{label}</p>;
}

function TimelineHeader({ step, sideLabel, elapsedMs }: { step: WorkStepView; sideLabel: string | null; elapsedMs: number | undefined }) {
  const t = useT();
  return (
    <div className="shrink-0 border-b border-border/70 px-5 pb-3 pt-4">
      <DialogTitle className="min-w-0 break-words pr-8 text-base font-semibold">
        {t("review.workSteps.timeline.title", { kind: t(`review.workSteps.kind.${step.kind}`), round: step.round })}
      </DialogTitle>
      <DialogDescription asChild>
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {sideLabel ? <span>{sideLabel}</span> : null}
          <span>{t(`review.workSteps.status.${step.status}`)}</span>
          {step.actions ? <span>{t("sdk.result.actions", { n: step.actions })}</span> : null}
          {elapsedMs ? <span>{formatDuration(elapsedMs)}</span> : null}
        </div>
      </DialogDescription>
    </div>
  );
}
