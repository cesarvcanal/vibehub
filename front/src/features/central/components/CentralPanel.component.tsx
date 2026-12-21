import * as React from "react";
import { Link } from "react-router-dom";
import { Check, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import type { CentralPendency, CentralTask } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { cn } from "@/lib/utils";
import { cardHref } from "@/features/board/lib/board";
import type { CentralPanelReady, CentralPanelState } from "@/features/central/hooks/useCentralPanel.hook";
import { centralPanelRule, type CentralTaskTone } from "@/features/central/rules/centralPanel.rule";
import { useT } from "@/i18n";

const TASK_DOT_CLASS: Record<Exclude<CentralTaskTone, "closed">, string> = {
  awaiting_owner: "bg-amber-400",
  working: "animate-pulse bg-sky-400",
  queued: "border-[1.5px] border-muted-foreground/60",
};

const TASK_STATE_CLASS: Record<CentralTaskTone, string> = {
  awaiting_owner: "text-amber-500",
  working: "text-sky-500",
  queued: "text-muted-foreground",
  closed: "text-muted-foreground",
};

const SECTION_TITLE_CLASS = "flex items-baseline gap-1.5 text-[13px] font-semibold text-foreground";

export function CentralPanel({ panelState, projectId, lead }: { panelState: CentralPanelState; projectId: string; lead: React.ReactNode }) {
  const t = useT();

  if (panelState.status === "loading") {
    return (
      <div role="status" aria-label={t("central.panel.loading")} className="flex flex-1 items-center justify-center py-10">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (panelState.status === "failed") {
    return (
      <div role="alert" className="space-y-2 px-4 py-6 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">{t("central.panel.loadError")}</p>
        <p className="break-words">{apiErrorMessage(panelState.error)}</p>
        <Button size="sm" variant="outline" onClick={panelState.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overflow-x-hidden p-3">
      {lead}
      <PendencySection panel={panelState} />
      <TaskSection panel={panelState} projectId={projectId} />
    </div>
  );
}

function PendencySection({ panel }: { panel: CentralPanelReady }) {
  const t = useT();
  const [pickedPendencyId, setPickedPendencyId] = React.useState<string | null>(null);
  const pickedPendency = panel.openPendencies.find((pendency) => pendency.id === pickedPendencyId);
  const expandedPendency = pickedPendency ?? panel.openPendencies[0];

  return (
    <section aria-labelledby="central-pendencies-title" className="space-y-2">
      <h2 id="central-pendencies-title" className={SECTION_TITLE_CLASS}>
        {t("central.pendencies.title")}
        {panel.openPendencies.length > 0 ? <span className="tabular-nums text-amber-500">{panel.openPendencies.length}</span> : null}
      </h2>
      {expandedPendency === undefined ? (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("central.pendencies.empty")}</p>
      ) : (
        <ul className="space-y-2">
          {panel.openPendencies.map((pendency) => (
            <li key={pendency.id}>
              {pendency.id === expandedPendency.id ? (
                <ExpandedPendency key={pendency.id} pendency={pendency} panel={panel} />
              ) : (
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={() => setPickedPendencyId(pendency.id)}
                  className="flex min-h-11 w-full flex-col gap-0.5 rounded-lg border border-border/80 bg-card/60 px-3 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="line-clamp-2 break-words text-[13px] font-medium leading-snug text-foreground">{pendency.question}</span>
                  <span className="break-words text-[11px] leading-snug text-amber-500">{t("central.pendencies.blocks", { blocks: pendency.blocks })}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ExpandedPendency({ pendency, panel }: { pendency: CentralPendency; panel: CentralPanelReady }) {
  const t = useT();
  const [writtenAnswer, setWrittenAnswer] = React.useState("");
  const sendingThisAnswer = panel.sendingAnswer?.pendencyId === pendency.id ? panel.sendingAnswer.answer : null;
  const sendingAnyAnswer = panel.sendingAnswer !== null;
  const failedAnswer = panel.failedAnswer?.pendencyId === pendency.id ? panel.failedAnswer : null;
  const answerFieldId = `central-pendency-answer-${pendency.id}`;

  return (
    <div data-pendency={pendency.id} className="space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="break-words text-[11px] font-medium leading-snug text-amber-500">{t("central.pendencies.blocks", { blocks: pendency.blocks })}</p>
      <p className="break-words text-sm leading-snug text-foreground">{pendency.question}</p>
      {pendency.options ? (
        <div role="group" aria-label={pendency.question} className="flex flex-wrap gap-2">
          {pendency.options.map((option, position) => (
            <Button
              key={option}
              size="sm"
              variant={position === 0 ? "default" : "outline"}
              disabled={sendingAnyAnswer}
              onClick={() => panel.answerPendency({ pendencyId: pendency.id, answer: option })}
              className={cn(
                "h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-left lg:min-h-9",
                position === 0 && "bg-amber-500 text-amber-950 shadow-none hover:bg-amber-400",
              )}
            >
              {sendingThisAnswer === option ? <Loader2 aria-hidden className="animate-spin" /> : null}
              {option}
              {option === pendency.recommendedOption ? ` ${t("central.pendencies.recommended")}` : null}
            </Button>
          ))}
        </div>
      ) : (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            panel.answerPendency({ pendencyId: pendency.id, answer: writtenAnswer });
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
      )}
      {failedAnswer ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("central.pendencies.answerError", { reason: apiErrorMessage(failedAnswer.error) })}
        </p>
      ) : null}
    </div>
  );
}

function TaskSection({ panel, projectId }: { panel: CentralPanelReady; projectId: string }) {
  const t = useT();
  const [closedShown, setClosedShown] = React.useState(false);
  const { open: openTasks, closed: closedTasks } = panel.taskGroups;
  const ClosedChevron = closedShown ? ChevronDown : ChevronRight;

  return (
    <section aria-labelledby="central-tasks-title" className="space-y-2 border-t border-border/60 pt-4">
      <h2 id="central-tasks-title" className={SECTION_TITLE_CLASS}>
        {t("central.tasks.title")}
        {openTasks.length > 0 ? <span className="tabular-nums text-muted-foreground">{openTasks.length}</span> : null}
      </h2>
      {openTasks.length === 0 ? (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">
          {closedTasks.length === 0 ? t("central.tasks.empty") : t("central.tasks.noneOpen")}
        </p>
      ) : (
        <ul aria-labelledby="central-tasks-title" className="space-y-0.5">
          {openTasks.map((task) => (
            <TaskRow key={task.id} task={task} projectId={projectId} openable={task.cardId !== undefined && panel.openableCardIds.has(task.cardId)} />
          ))}
        </ul>
      )}
      {closedTasks.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={closedShown}
            aria-controls="central-closed-tasks"
            onClick={() => setClosedShown((shown) => !shown)}
            className="flex min-h-11 w-full items-center gap-1.5 rounded px-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-8"
          >
            <ClosedChevron aria-hidden className="h-3.5 w-3.5 shrink-0" />
            {t("central.tasks.closed", { n: closedTasks.length })}
          </button>
          {closedShown ? (
            <ul id="central-closed-tasks" className="space-y-0.5">
              {closedTasks.map((task) => (
                <TaskRow key={task.id} task={task} projectId={projectId} openable={task.cardId !== undefined && panel.openableCardIds.has(task.cardId)} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function TaskRow({ task, projectId, openable }: { task: CentralTask; projectId: string; openable: boolean }) {
  const t = useT();
  const tone = centralPanelRule.readTaskTone(task.state);
  const stateLabel = t(`central.tasks.state.${task.state}`);
  const titleClass = cn(
    "line-clamp-2 break-words text-[13px] font-medium leading-[1.3]",
    tone === "closed" ? "text-muted-foreground" : "text-foreground",
    task.state === "cancelled" && "line-through",
  );

  return (
    <li data-task={task.id} data-tone={tone} className="group relative flex gap-2.5 rounded-md px-1.5 py-1.5 transition-colors has-[a]:hover:bg-card/60">
      {tone === "closed" ? (
        <span aria-hidden className="-mx-px mt-[3px] flex h-2.5 w-2.5 shrink-0">
          <Check strokeWidth={3} className="h-2.5 w-2.5 text-muted-foreground/80" />
        </span>
      ) : (
        <span aria-hidden className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", TASK_DOT_CLASS[tone])} />
      )}
      <div className="min-w-0 flex-1">
        {openable && task.cardId !== undefined ? (
          <Link
            to={cardHref(projectId, task.cardId)}
            title={t("central.tasks.openCard")}
            className={cn(titleClass, "after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring")}
          >
            {task.title}
          </Link>
        ) : (
          <p className={titleClass}>{task.title}</p>
        )}
        <p className="break-words pt-px text-[11px] leading-snug">
          <span className={TASK_STATE_CLASS[tone]}>{stateLabel}</span>
          {task.note ? <span className="text-muted-foreground">{` · ${task.note}`}</span> : null}
        </p>
      </div>
    </li>
  );
}
