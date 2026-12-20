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

const TONE_DOT_CLASS: Record<ConversationTone, string> = {
  awaiting_user: "bg-amber-400",
  working: "animate-pulse bg-sky-400",
  idle: "bg-muted-foreground/40",
};

const TONE_LABEL_CLASS: Record<ConversationTone, string> = {
  awaiting_user: BADGE_TEXT.warn,
  working: BADGE_TEXT.info,
  idle: BADGE_TEXT.muted,
};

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
  const tone = conversationRule.reduceStateToTone(stateKind);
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
  const contextLine = conversationRule.chooseContextLine({ purgeLabel, agentSummary: state?.summary, projectName, branch: card.branch });

  const hasLiveSession = Boolean(card.openedAt) && !card.pausedAt && !card.hibernatedAt;
  const pausePending = conversationRule.isPausePending(card);
  const waitPhase = card.waitingFor ? cardWaitPhase(card.waitingFor, card) : null;
  const waitedCard = card.waitTargetTitle ? t("cardWait.namedCard", { title: card.waitTargetTitle }) : t("cardWait.unnamedCard");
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
        "relative flex gap-2.5 py-2 pl-3 pr-2 transition-colors",
        active ? SELECTED_ROW : "hover:bg-card/60",
        deleting && "pointer-events-none opacity-50",
      )}
    >
      <span aria-hidden className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", TONE_DOT_CLASS[tone])} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <a
            href={cardHref(card.projectId, card.id)}
            title={`${card.title}\n${cardRunnerHint(card)}`}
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
              "min-w-0 flex-1 truncate text-sm font-medium leading-snug [-webkit-touch-callout:none] after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
              card.column === "done" && !active ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {card.title}
          </a>
          <time
            dateTime={new Date(lastMessageAt).toISOString()}
            className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
          >
            {elapsedLabel}
          </time>
        </div>
        {contextLine ? (
          <p data-testid="conversation-context" className="truncate text-xs leading-snug text-muted-foreground">
            {contextLine}
          </p>
        ) : null}
        <p className="truncate text-[11px] leading-snug text-muted-foreground">
          <span data-testid="conversation-state" className={cn("font-medium", TONE_LABEL_CLASS[tone])}>
            {t(conversationRule.readStateLabelKey(stateKind, card.column))}
          </span>
          {card.lastMessageFrom ? ` · ${t(`conversations.lastFrom.${card.lastMessageFrom}`)}` : null}
        </p>
        {pausePending ? <p className="pt-0.5 text-[11px] leading-snug text-muted-foreground">{t("card.pausingWhenIdle")}</p> : null}
        {waitPhase === "failed" ? (
          <p
            role="alert"
            data-wait={waitPhase}
            className="flex items-start gap-1.5 pt-0.5 text-[11px] font-medium leading-snug text-destructive"
          >
            <Hourglass aria-hidden className="mt-px h-3 w-3 shrink-0" />
            <span>{t("cardWait.failed", { card: waitedCard, reason: card.waitingFor?.failure?.reason ?? "" })}</span>
          </p>
        ) : waitPhase ? (
          <p
            data-testid="conversation-wait"
            data-wait={waitPhase}
            className={cn("flex items-start gap-1.5 pt-0.5 text-[11px] leading-snug", BADGE_TEXT.info)}
          >
            <Hourglass aria-hidden className="mt-px h-3 w-3 shrink-0" />
            <span>{t("card.waitChip", { title: card.waitTargetTitle ?? t("cardWait.anotherCard") })}</span>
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
            className="relative z-10 -my-1 flex h-11 w-11 shrink-0 items-center justify-center self-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground lg:h-7 lg:w-7"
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
