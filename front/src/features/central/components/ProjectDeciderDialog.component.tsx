import { Loader2 } from "lucide-react";
import type { Project } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SELECT_CLASS } from "@/components/ui/select";
import { apiErrorMessage } from "@/lib/apiError";
import { useProjectDecider } from "@/features/central/hooks/useProjectDecider.hook";
import { useT } from "@/i18n";

const DECIDER_FIELD_ID = "project-decider";
const NOBODY = "";

export function ProjectDeciderDialog({
  project, open, onOpenChange,
}: { project: Pick<Project, "id" | "name">; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("definitionRequest.decider.title", { project: project.name })}</DialogTitle>
          <DialogDescription>{t("definitionRequest.decider.description")}</DialogDescription>
        </DialogHeader>
        <DeciderChoice projectId={project.id} />
      </DialogContent>
    </Dialog>
  );
}

function DeciderChoice({ projectId }: { projectId: string }) {
  const t = useT();
  const deciderState = useProjectDecider(projectId);

  if (deciderState.status === "loading") {
    return (
      <div role="status" aria-label={t("common.loading")} className="flex justify-center py-6">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (deciderState.status === "failed") {
    return (
      <div role="alert" className="space-y-2 text-sm text-muted-foreground">
        <p className="break-words">{apiErrorMessage(deciderState.error)}</p>
        <Button size="sm" variant="outline" onClick={deciderState.retry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <label htmlFor={DECIDER_FIELD_ID} className="text-sm font-medium text-foreground">
        {t("definitionRequest.decider.label")}
      </label>
      <select
        id={DECIDER_FIELD_ID}
        value={deciderState.decider?.id ?? NOBODY}
        disabled={deciderState.saving}
        onChange={(event) => deciderState.setDecider(event.target.value === NOBODY ? null : event.target.value)}
        className={SELECT_CLASS}
      >
        <option value={NOBODY}>{t("definitionRequest.decider.nobody")}</option>
        {deciderState.candidates.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>
            {candidate.username}
          </option>
        ))}
      </select>
      {deciderState.candidates.length === 0 ? (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">{t("definitionRequest.decider.noCandidates")}</p>
      ) : null}
      {deciderState.saveError ? (
        <p role="alert" className="break-words text-xs leading-snug text-destructive">
          {t("definitionRequest.decider.saveError", { reason: apiErrorMessage(deciderState.saveError) })}
        </p>
      ) : null}
    </div>
  );
}
