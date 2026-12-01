import { useT } from "@/i18n";
import type { FindingOrigin, FindingProgress } from "@/features/review/types/findingProgress";

const PROGRESS_TEXT: Record<FindingProgress, string | null> = {
  with_human: "review.progress.with_human",
  unanswered: "review.progress.unanswered",
  answered: "review.progress.answered",
  contested: "review.progress.contested",
  claimed_fixed: "review.progress.claimed_fixed",
  fixed: "review.progress.fixed",
  closed: null,
  refuted: null,
};

export function FindingOriginLine({ origin, progress }: { origin: FindingOrigin; progress: FindingProgress }) {
  const t = useT();
  const born = t("review.origin.born", {
    round: origin.round,
    extraCheck: origin.extraCheck !== undefined ? t("review.origin.extraCheck", { n: origin.extraCheck }) : "",
    commit: origin.sha !== undefined ? t("review.origin.commit", { sha: origin.sha.slice(0, 7) }) : "",
  });
  const progressKey = PROGRESS_TEXT[progress];
  return (
    <p data-testid="finding-origin" className="text-[11px] text-muted-foreground">
      {progressKey ? `${born} ${t(progressKey)}` : born}
    </p>
  );
}
