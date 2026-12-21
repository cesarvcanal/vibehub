import { GitMerge } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { BADGE_TEXT } from "@/components/ui/badge";
import type { BoardCard } from "@/features/board/api";
import { cardHref, cardState } from "@/features/board/lib/board";
import { donePurgeAt, purgeCountdown } from "@/features/board/lib/doneRetention";
import { reviewPill } from "@/features/board/lib/review";
import { conversationRule } from "@/features/board/rules/conversation.rule";
import { useT } from "@/i18n";

const PURGE_UNIT_KEY = {
  minutes: "card.purgeMinutes",
  hours: "card.purgeHours",
  days: "card.purgeDays",
} as const;

export function ConversationNotices({
  card,
  doneRetentionDays,
  onOpenReview,
}: {
  card: BoardCard;
  doneRetentionDays?: number;
  onOpenReview: () => void;
}) {
  const t = useT();
  const state = cardState(card);
  const agentSummary = state ? state.summary : undefined;
  const pausePending = conversationRule.isPausePending(card);
  const review = card.review && card.review.phase !== "cancelled" ? card.review : null;
  const pill = reviewPill(review ?? undefined, { authorWorking: review?.authorWorking === true, gate: review?.mergeGateState });
  const reviewHintKey = review?.side ? `review.side.hint.${review.side}` : "review.sidebar.hint";
  const reviewSidePrefix = review?.side ? `${t(`review.side.${review.side}`)} · ` : "";
  const purgeAt = donePurgeAt(card, doneRetentionDays);
  const timeUntilPurge = purgeAt === null ? null : purgeCountdown(purgeAt, Date.now());
  const purgeLabel =
    timeUntilPurge === null
      ? undefined
      : timeUntilPurge.unit === "now"
        ? t("card.purgeSoon")
        : t("card.purgeIn", { time: t(PURGE_UNIT_KEY[timeUntilPurge.unit], { n: timeUntilPurge.value }) });

  if (!agentSummary && !pausePending && !card.analysisMerging && !review && !purgeLabel) return null;

  return (
    <div
      data-testid="conversation-notices"
      className="mb-1.5 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-1 text-xs leading-snug text-muted-foreground"
    >
      {agentSummary ? <p className="min-w-0 basis-full break-words text-foreground/80">{agentSummary}</p> : null}
      {pausePending ? <p>{t("card.pausingWhenIdle")}</p> : null}
      {card.analysisMerging ? (
        <p className={cn("flex items-center gap-1.5", BADGE_TEXT.ok)}>
          <GitMerge aria-hidden className="h-3 w-3 shrink-0 animate-pulse" />
          {t("analysis.sidebar.merging")}
        </p>
      ) : null}
      {review ? (
        <a
          href={cardHref(card.projectId, card.id, { review: true })}
          title={t(reviewHintKey, { num: review.prNumber })}
          onClick={(event) => {
            if (isNewTabClick(event)) return;
            event.preventDefault();
            onOpenReview();
          }}
          className={cn("min-w-0 break-words rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", BADGE_TEXT[pill.tone])}
        >
          {t("conversations.notice.review", { num: review.prNumber, status: `${reviewSidePrefix}${t(pill.key, pill.vars)}` })}
        </a>
      ) : null}
      {purgeLabel ? <p>{purgeLabel}</p> : null}
    </div>
  );
}
