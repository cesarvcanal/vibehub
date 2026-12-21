import { Link } from "react-router-dom";
import { ChevronLeft, FolderGit2, Loader2 } from "lucide-react";
import type { AwaitingAnswersProject } from "@/api/types";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/apiError";
import { AwaitingDefinitionRequest } from "@/features/central/components/AwaitingDefinitionRequest.component";
import { CentralPendencyCard } from "@/features/central/components/CentralPendencyCard.component";
import { useAwaitingAnswers, type AwaitingAnswersReady, type AwaitingItemAnswer } from "@/features/central/hooks/useAwaitingAnswers.hook";
import { centralLocationRule } from "@/features/central/rules/centralLocation.rule";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";
import { useT } from "@/i18n";

const ORIGIN_TITLE_CLASS = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground";

export function AllProjectsAwaiting({ onBack }: { onBack: () => void }) {
  const t = useT();
  const awaiting = useAwaitingAnswers();

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden p-3">
      <div className="space-y-1">
        <button
          type="button"
          onClick={onBack}
          className="-ml-1 flex min-h-11 items-center gap-1 rounded px-1 text-xs font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-8"
        >
          <ChevronLeft aria-hidden className="h-3.5 w-3.5" />
          {t("central.allProjects.back")}
        </button>
        <h2 className="flex items-baseline gap-1.5 text-[13px] font-semibold text-foreground">
          {t("central.allProjects.title")}
          {awaiting.status === "ready" && awaiting.awaitingCount > 0 ? (
            <span className="tabular-nums text-amber-500">{awaiting.awaitingCount}</span>
          ) : null}
        </h2>
        <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("central.allProjects.hint")}</p>
      </div>
      {awaiting.status === "loading" ? (
        <div role="status" aria-label={t("central.allProjects.loading")} className="flex justify-center py-10">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : null}
      {awaiting.status === "failed" ? (
        <div role="alert" className="space-y-2 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">{t("central.allProjects.loadError")}</p>
          <p className="break-words">{apiErrorMessage(awaiting.error)}</p>
          <Button size="sm" variant="outline" onClick={awaiting.retry}>
            {t("common.tryAgain")}
          </Button>
        </div>
      ) : null}
      {awaiting.status === "ready" && awaiting.projects.length === 0 ? (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("central.allProjects.empty")}</p>
      ) : null}
      {awaiting.status === "ready"
        ? awaiting.projects.map((project) => <ProjectAwaiting key={project.projectId} project={project} awaiting={awaiting} />)
        : null}
    </div>
  );
}

function ProjectAwaiting({ project, awaiting }: { project: AwaitingAnswersProject; awaiting: AwaitingAnswersReady }) {
  const t = useT();
  const replyControlsOf = (target: AwaitingItemAnswer): PendencyReplyControls => ({
    replyId: target.itemId,
    sendingReply: awaiting.sendingAnswer?.itemId === target.itemId ? awaiting.sendingAnswer : null,
    disabled: awaiting.sendingAnswer !== null,
    onReply: (reply) => awaiting.sendAnswer({ ...target, ...reply }),
  });
  const failedAnswerOf = (itemId: string) => (awaiting.failedAnswer?.itemId === itemId ? awaiting.failedAnswer : null);

  return (
    <section aria-label={project.projectName} className="space-y-2.5 border-t border-border/60 pt-3">
      <h3 className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-foreground">
        <FolderGit2 aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Link
          to={centralLocationRule.toHref(project.projectId)}
          className="min-w-0 break-words underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {project.projectName}
        </Link>
        <span aria-hidden className="tabular-nums text-amber-500">{project.requests.length + project.pendencies.length}</span>
      </h3>
      {project.requests.length > 0 ? (
        <div className="space-y-2">
          <h4 className={ORIGIN_TITLE_CLASS}>{t("definitionRequest.panel.title")}</h4>
          {project.requests.map((request) => (
            <AwaitingDefinitionRequest
              key={request.id}
              request={request}
              replyControls={replyControlsOf({ origin: "person", projectId: project.projectId, itemId: request.id })}
              failedAnswer={failedAnswerOf(request.id)}
            />
          ))}
        </div>
      ) : null}
      {project.pendencies.length > 0 ? (
        <div className="space-y-2">
          <h4 className={ORIGIN_TITLE_CLASS}>{t("central.pendencies.title")}</h4>
          {project.pendencies.map((pendency) => (
            <CentralPendencyCard
              key={pendency.id}
              pendency={pendency}
              replyControls={replyControlsOf({ origin: "coordinator", centralId: pendency.centralId, itemId: pendency.id })}
              failedAnswer={failedAnswerOf(pendency.id)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
