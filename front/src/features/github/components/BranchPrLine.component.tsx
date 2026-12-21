import { CircleCheck, CircleDashed, CircleX, ExternalLink, type LucideIcon } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import type { BranchPrChecks, BranchPrChecksState, BranchPrState } from "@/api/types";
import { useCardBranchPr } from "@/features/github/hooks/useCardBranchPr.hook";
import { useT } from "@/i18n";

const STATE_TONE: Record<BranchPrState, BadgeTone> = { open: "ok", draft: "muted", merged: "info", closed: "critical" };

const CHECKS_TONE: Record<BranchPrChecksState, BadgeTone> = { passed: "ok", failed: "critical", pending: "warn" };

const CHECKS_ICON: Record<BranchPrChecksState, LucideIcon> = { passed: CircleCheck, failed: CircleX, pending: CircleDashed };

export function BranchPrLine({ cardId, cardPrUrls, active }: { cardId: string; cardPrUrls: string[]; active: boolean }) {
  const t = useT();
  const branchPrQuery = useCardBranchPr(cardId, { active });
  const branchPr = branchPrQuery.data;
  if (branchPrQuery.isError && !branchPr) {
    return (
      <div data-testid="branch-pr-error" className="mt-1.5 shrink-0 px-2.5 text-xs text-muted-foreground">
        {t("github.branchPr.readFailed")}
      </div>
    );
  }
  if (!branchPr?.kind || !branchPr.pr) return null;
  const { pr } = branchPr;
  const isListedOnCard = cardPrUrls.includes(pr.url);
  if (isListedOnCard) return null;
  return (
    <div
      data-testid="branch-pr-line"
      className="mt-1.5 flex shrink-0 flex-col gap-0.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 font-semibold text-amber-400">PR #{pr.number}</span>
        <span className="min-w-0 break-words text-muted-foreground">{t(`github.branchPr.${branchPr.kind}`)}</span>
        <Badge tone={STATE_TONE[pr.state]} className="ml-auto shrink-0">{t(`github.branchPr.state.${pr.state}`)}</Badge>
        {pr.checks ? <ChecksBadge checks={pr.checks} checksUrl={`${pr.url}/checks`} /> : null}
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          aria-label={t("review.github", { n: pr.number })}
          title={t("review.github", { n: pr.number })}
          className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>
      <p className="break-words text-foreground/90">{pr.title}</p>
    </div>
  );
}

function ChecksBadge({ checks, checksUrl }: { checks: BranchPrChecks; checksUrl: string }) {
  const t = useT();
  const label = t(`github.branchPr.checks.${checks.state}`, { passed: checks.passed, total: checks.total });
  const ChecksIcon = CHECKS_ICON[checks.state];
  return (
    <a href={checksUrl} target="_blank" rel="noreferrer" aria-label={label} title={label} className="shrink-0">
      <Badge tone={CHECKS_TONE[checks.state]} className="gap-1">
        <ChecksIcon aria-hidden className="h-3 w-3" />
        {checks.passed}/{checks.total}
      </Badge>
    </a>
  );
}
