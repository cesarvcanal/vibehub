import { Check, GitPullRequest, Lock, LockOpen, MessageCircleQuestion, Moon, MoreHorizontal, Pause, Pencil, RotateCw, Share2, Trash2, Users } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cardRunnerHint, type BoardCard } from "@/features/board/api";
import {
  ContextMenu,
  useContextMenuPoint,
  useLongPress,
  type ContextMenuItem,
} from "@/features/board/components/ContextMenu";
import { SELECTED_ROW, cardHref } from "@/features/board/lib/board";
import { conversationRule, type ConversationTone } from "@/features/board/rules/conversation.rule";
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
  in_call: "animate-pulse bg-rose-500 dark:bg-rose-400",
  awaiting_user: "bg-amber-400",
  working: "animate-pulse bg-sky-400",
  dormant: "border-[1.5px] border-dormant",
  idle: "bg-muted-foreground/40",
};

const ACTIONS_BUTTON_CLASS = cn(
  "relative z-10 -my-1 flex h-11 w-11 shrink-0 items-center justify-center self-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-expanded:bg-accent aria-expanded:text-foreground lg:h-7 lg:w-7",
  "lg:[@media(hover:hover)]:absolute lg:[@media(hover:hover)]:bottom-0.5 lg:[@media(hover:hover)]:right-1.5 lg:[@media(hover:hover)]:my-0 lg:[@media(hover:hover)]:h-6 lg:[@media(hover:hover)]:border lg:[@media(hover:hover)]:border-border/70 lg:[@media(hover:hover)]:bg-popover lg:[@media(hover:hover)]:opacity-0 lg:[@media(hover:hover)]:shadow-md",
  "lg:[@media(hover:hover)]:hover:bg-accent lg:[@media(hover:hover)]:focus-visible:opacity-100 lg:[@media(hover:hover)]:group-focus-within:opacity-100 lg:[@media(hover:hover)]:group-hover:opacity-100 lg:[@media(hover:hover)]:aria-expanded:opacity-100",
);

export function ConversationRow({
  card,
  projectName,
  active,
  now,
  doneRetentionDays,
  canManage,
  deleting,
  hasDefinitionDraft,
  actions,
}: {
  card: BoardCard;
  projectName?: string;
  active: boolean;
  now: number;
  doneRetentionDays?: number;
  canManage: boolean;
  deleting: boolean;
  hasDefinitionDraft: boolean;
  actions: ConversationRowActions;
}) {
  const t = useT();
  const { tone, labelKey } = conversationRule.readMarker(card);
  const stateLabel = t(labelKey);
  const lastMessageAt = conversationRule.readLastMessageAt(card);
  const elapsedTime = dateUtils.readElapsedTime(lastMessageAt, now);
  const elapsedLabel = t(`conversations.elapsed.${elapsedTime.unit}`, elapsedTime.unit === "now" ? undefined : { n: elapsedTime.value });
  const purgeDeadline = conversationRule.readPurgeDeadline(card, doneRetentionDays, now, t);

  const hasLiveSession = Boolean(card.openedAt) && !card.pausedAt && !card.hibernatedAt;
  const pausePending = conversationRule.isPausePending(card);
  const hasReview = card.review !== undefined && card.review.phase !== "cancelled";
  const lastSpeakerLabel = card.lastMessageFrom ? t(`conversations.lastFrom.${card.lastMessageFrom}`) : undefined;
  const linkDescription = [card.title, stateLabel, lastSpeakerLabel, projectName, card.branch, cardRunnerHint(card)]
    .filter(Boolean)
    .join("\n");
  const menuItems: ContextMenuItem[] = [
    { key: "rename", label: t("card.rename"), icon: Pencil, onSelect: () => actions.onRename(card) },
    ...(hasReview
      ? [{ key: "review", label: t("review.openPanel"), icon: GitPullRequest, onSelect: () => actions.onOpenReview(card) }]
      : []),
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
        <span role="img" aria-label={stateLabel} className="-mx-px mt-[3px] flex h-2.5 w-2.5 shrink-0">
          <Check aria-hidden strokeWidth={3} className="h-2.5 w-2.5 text-muted-foreground/80" />
        </span>
      ) : (
        <span role="img" aria-label={stateLabel} className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", TONE_DOT_CLASS[tone])} />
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
          <time dateTime={new Date(purgeDeadline ? purgeDeadline.purgeAt : lastMessageAt).toISOString()} className="tabular-nums">
            {purgeDeadline ? purgeDeadline.label : elapsedLabel}
          </time>
          {projectName ? ` · ${projectName}` : null}
          {hasDefinitionDraft ? (
            <MessageCircleQuestion
              role="img"
              aria-label={t("definitionRequest.card.draftMark")}
              className="ml-1.5 inline h-3 w-3 align-[-2px] text-amber-500"
            />
          ) : null}
        </p>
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
