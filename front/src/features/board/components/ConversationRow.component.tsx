import { Check, GitMerge, Hourglass, Lock, LockOpen, Moon, MoreHorizontal, Pause, Pencil, RotateCw, Share2, Trash2, Users } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { BADGE_TEXT } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cardRunnerHint, type BoardCard } from "@/features/board/api";
import {
  ContextMenu,
  useContextMenuPoint,
  useLongPress,
  type ContextMenuItem,
} from "@/features/board/components/ContextMenu";
import { SELECTED_ROW, cardHref, cardState } from "@/features/board/lib/board";
import { cardWaitPhase } from "@/features/board/lib/cardWait";
import { donePurgeAt, purgeCountdown } from "@/features/board/lib/doneRetention";
import { reviewPill } from "@/features/board/lib/review";
import { conversationRule, type ConversationTone } from "@/features/board/rules/conversation.rule";
import { findQueuedMergeOrder } from "@/features/review/lib/queuedMergeOrder";
import { useT } from "@/i18n";
import { dateUtils } from "@/utils/date.util";

export interface ConversationRowActions {
  onOpen: (card: BoardCard) => void;
  onOpenReview: (card: BoardCard) => void;
  onRename: (card: BoardCard) => void;
  onPause: (card: BoardCard) => void;
  onRestart: (card: BoardCard) => void;
  onHibernate: (card: BoardCard) => void;
  onFinish: (card: BoardCard) => void;
  onSwitchAccount: (card: BoardCard) => void;
  onToggleLock: (card: BoardCard) => void;
  onShare: (card: BoardCard) => void;
  onDelete: (card: BoardCard) => void;
}

const TONE_DOT_CLASS: Record<Exclude<ConversationTone, "finished">, string> = {
  awaiting_user: "bg-amber-400",
  working: "animate-pulse bg-sky-400",
  dormant: "border-[1.5px] border-dormant",
  idle: "bg-muted-foreground/40",
};

const TONE_LABEL_CLASS: Record<ConversationTone, string> = {
  awaiting_user: BADGE_TEXT.warn,
  working: BADGE_TEXT.info,
  dormant: "text-dormant",
  finished: BADGE_TEXT.muted,
  idle: BADGE_TEXT.muted,
};

const ACTIONS_BUTTON_CLASS = cn(
  "relative z-10 -my-1 flex h-11 w-11 shrink-0 items-center justify-center self-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground lg:h-7 lg:w-7",
  "lg:[@media(hover:hover)]:absolute lg:[@media(hover:hover)]:bottom-0.5 lg:[@media(hover:hover)]:right-1.5 lg:[@media(hover:hover)]:my-0 lg:[@media(hover:hover)]:h-6 lg:[@media(hover:hover)]:border lg:[@media(hover:hover)]:border-border/70 lg:[@media(hover:hover)]:bg-popover lg:[@media(hover:hover)]:opacity-0 lg:[@media(hover:hover)]:shadow-md",
  "lg:[@media(hover:hover)]:hover:bg-accent lg:[@media(hover:hover)]:focus-visible:opacity-100 lg:[@media(hover:hover)]:group-focus-within:opacity-100 lg:[@media(hover:hover)]:group-hover:opacity-100 lg:[@media(hover:hover)]:aria-expanded:opacity-100",
);

const PURGE_UNIT_KEY = {
  minutes: "card.purgeMinutes",
  hours: "card.purgeHours",
  days: "card.purgeDays",
} as const;

export function ConversationRow({
  card,
  projectName,
  active,
  now,
  doneRetentionDays,
  canManage,
  deleting,
  actions,
}: {
  card: BoardCard;
  projectName?: string;
  active: boolean;
  now: number;
  doneRetentionDays?: number;
  canManage: boolean;
  deleting: boolean;
  actions: ConversationRowActions;
}) {
  const t = useT();
  const state = cardState(card);
  const stateKind = state ? state.kind : null;
  const tone = conversationRule.reduceStateToTone(stateKind, card.column);
  const lastMessageAt = conversationRule.readLastMessageAt(card);
  const elapsedTime = dateUtils.readElapsedTime(lastMessageAt, now);
  const elapsedLabel = t(`conversations.elapsed.${elapsedTime.unit}`, elapsedTime.unit === "now" ? undefined : { n: elapsedTime.value });
  const purgeAt = donePurgeAt(card, doneRetentionDays);
  const timeUntilPurge = purgeAt === null ? null : purgeCountdown(purgeAt, now);
  const purgeLabel =
    timeUntilPurge === null
      ? undefined
      : timeUntilPurge.unit === "now"
        ? t("card.purgeSoon")
        : t("card.purgeIn", { time: t(PURGE_UNIT_KEY[timeUntilPurge.unit], { n: timeUntilPurge.value }) });
  const agentSummary = state?.summary;

  const hasLiveSession = Boolean(card.openedAt) && !card.pausedAt && !card.hibernatedAt;
  const pausePending = conversationRule.isPausePending(card);
  const waitPhase = card.waitingFor ? cardWaitPhase(card.waitingFor, card) : null;
  const waitFailure = waitPhase === "failed" ? card.waitingFor?.failure : undefined;
  const waitedCard = card.waitTargetTitle ? t("cardWait.namedCard", { title: card.waitTargetTitle }) : t("cardWait.unnamedCard");
  const pauseNotice = pausePending ? t("card.pausingWhenIdle") : undefined;
  const waitNotice = waitFailure
    ? t("cardWait.failed", { card: waitedCard, reason: waitFailure.reason })
    : waitPhase
      ? t("card.waitChip", { title: card.waitTargetTitle ?? t("cardWait.anotherCard") })
      : undefined;
  const lastSpeakerLabel = card.lastMessageFrom ? t(`conversations.lastFrom.${card.lastMessageFrom}`) : undefined;
  const linkDescription = [
    card.title,
    lastSpeakerLabel,
    purgeLabel,
    projectName,
    agentSummary,
    pauseNotice,
    waitNotice,
    card.branch,
    cardRunnerHint(card),
  ]
    .filter(Boolean)
    .join("\n");
  const menuItems: ContextMenuItem[] = [
    { key: "rename", label: t("card.rename"), icon: Pencil, onSelect: () => actions.onRename(card) },
    ...(hasLiveSession && !pausePending
      ? [{ key: "pause", label: t("card.pause"), icon: Pause, onSelect: () => actions.onPause(card) }]
      : []),
    ...(hasLiveSession
      ? [
          { key: "restart", label: t("card.restart"), icon: RotateCw, onSelect: () => actions.onRestart(card) },
          { key: "hibernate", label: t("card.hibernate"), icon: Moon, onSelect: () => actions.onHibernate(card) },
        ]
      : []),
    ...(card.column !== "done"
      ? [{ key: "finish", label: t("card.finish"), icon: Check, onSelect: () => actions.onFinish(card) }]
      : []),
    ...(canManage
      ? [
          { key: "account", label: t("card.claudeAccountMenu"), icon: Users, onSelect: () => actions.onSwitchAccount(card) },
          {
            key: "lock",
            label: card.locked ? t("card.unlockMenu") : t("card.lockMenu", { branch: card.base ?? "" }),
            icon: card.locked ? LockOpen : Lock,
            onSelect: () => actions.onToggleLock(card),
          },
          { key: "share", label: t("card.share"), icon: Share2, onSelect: () => actions.onShare(card) },
          { key: "delete", label: t("card.deleteCard"), icon: Trash2, danger: true, onSelect: () => actions.onDelete(card) },
        ]
      : []),
  ];
  const { point, openAt, openAtPoint, close } = useContextMenuPoint();
  const longPress = useLongPress(openAtPoint);

  const review = card.review && card.review.phase !== "cancelled" ? card.review : null;
  const queuedMergeOrder = findQueuedMergeOrder(card);
  const pill = reviewPill(review ?? undefined, { authorWorking: review?.authorWorking === true, gate: review?.mergeGateState });
  const reviewHintKey = review?.side ? `review.side.hint.${review.side}` : "review.sidebar.hint";
  const reviewSidePrefix = review?.side ? `${t(`review.side.${review.side}`)} · ` : "";

  return (
    <li
      data-conversation-row={card.id}
      data-tone={tone}
      aria-busy={deleting || undefined}
      onContextMenu={openAt}
      {...longPress.handlers}
      className={cn(
        "group relative flex gap-2.5 py-[5px] pl-3 pr-2 transition-colors lg:pr-3",
        active ? SELECTED_ROW : "hover:bg-card/60",
        deleting && "pointer-events-none opacity-50",
      )}
    >
      {tone === "finished" ? (
        <Check aria-hidden strokeWidth={3} className="-mx-px mt-[3px] h-2.5 w-2.5 shrink-0 text-muted-foreground/80" />
      ) : (
        <span aria-hidden className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", TONE_DOT_CLASS[tone])} />
      )}
      <div className="min-w-0 flex-1">
        <a
          href={cardHref(card.projectId, card.id)}
          title={linkDescription}
          aria-current={active ? "true" : undefined}
          aria-disabled={deleting || undefined}
          tabIndex={deleting ? -1 : undefined}
          onClick={(event) => {
            if (isNewTabClick(event) && !deleting) return;
            event.preventDefault();
            if (deleting) return;
            if (longPress.swallowClick()) return;
            if (event.detail > 1) return;
            actions.onOpen(card);
          }}
          className={cn(
            "line-clamp-2 break-words text-[13px] font-medium leading-[1.3] [-webkit-touch-callout:none] after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
            card.column === "done" && !active ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {card.title}
        </a>
        <p data-testid="conversation-meta" className="truncate pt-px text-[11px] leading-snug text-muted-foreground">
          <span data-testid="conversation-state" className={cn("font-medium", TONE_LABEL_CLASS[tone])}>
            {t(conversationRule.readStateLabelKey(stateKind, card.column))}
          </span>
          {" · "}
          <time dateTime={new Date(lastMessageAt).toISOString()} className="tabular-nums">
            {elapsedLabel}
          </time>
          {purgeLabel ? ` · ${purgeLabel}` : null}
          {projectName ? ` · ${projectName}` : null}
        </p>
        {agentSummary ? (
          <p data-testid="conversation-context" className="truncate pt-px text-xs leading-snug text-foreground/80">
            {agentSummary}
          </p>
        ) : null}
        {pauseNotice ? <p className="truncate pt-px text-[11px] leading-snug text-muted-foreground">{pauseNotice}</p> : null}
        {waitFailure ? (
          <p
            role="alert"
            data-wait={waitPhase}
            className="flex items-start gap-1.5 pt-0.5 text-[11px] font-medium leading-snug text-destructive"
          >
            <Hourglass aria-hidden className="mt-px h-3 w-3 shrink-0" />
            <span className="line-clamp-2">{waitNotice}</span>
          </p>
        ) : waitNotice ? (
          <p
            data-testid="conversation-wait"
            data-wait={waitPhase}
            className={cn("flex items-center gap-1.5 pt-px text-[11px] leading-snug", BADGE_TEXT.info)}
          >
            <Hourglass aria-hidden className="h-3 w-3 shrink-0" />
            <span className="truncate">{waitNotice}</span>
          </p>
        ) : null}
        {card.analysisMerging ? (
          <p className={cn("flex items-center gap-1.5 pt-0.5 text-[11px]", BADGE_TEXT.ok)}>
            <GitMerge aria-hidden className="h-3 w-3 shrink-0 animate-pulse" />
            <span className="truncate">{t("analysis.sidebar.merging")}</span>
          </p>
        ) : null}
        {queuedMergeOrder ? (
          <p className={cn("flex items-start gap-1.5 pt-0.5 text-[11px]", BADGE_TEXT.info)}>
            <GitMerge aria-hidden className="mt-px h-3 w-3 shrink-0" />
            <span>{t("card.mergeQueued", { target: queuedMergeOrder.target })}</span>
          </p>
        ) : null}
        {review ? (
          <a
            href={cardHref(card.projectId, card.id, { review: true })}
            title={t(reviewHintKey, { num: review.prNumber })}
            onClick={(event) => {
              if (isNewTabClick(event)) return;
              event.preventDefault();
              if (longPress.swallowClick()) return;
              actions.onOpenReview(card);
            }}
            className={cn(
              "relative z-10 flex items-center gap-1.5 pt-0.5 text-[11px] [-webkit-touch-callout:none] hover:underline",
              BADGE_TEXT[pill.tone],
            )}
          >
            <span aria-hidden className="shrink-0">
              ↳
            </span>
            <span className="truncate">
              PR #{review.prNumber} · {reviewSidePrefix}
              {t(pill.key, pill.vars)}
            </span>
          </a>
        ) : null}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t("card.actionsFor", { title: card.title })}
            disabled={deleting}
            className={ACTIONS_BUTTON_CLASS}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[12rem]">
          {menuItems.map((item) => (
            <DropdownMenuItem
              key={item.key}
              onSelect={item.onSelect}
              className={cn("min-h-11 lg:min-h-0", item.danger && "text-destructive focus:text-destructive")}
            >
              {item.icon ? <item.icon aria-hidden /> : null}
              {item.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <ContextMenu point={point} items={menuItems} ariaLabel={t("card.actionsFor", { title: card.title })} onClose={close} />
    </li>
  );
}
