import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Hourglass, Lock, LockOpen, Moon, MoreHorizontal, Pause, RotateCw, Share2, Trash2, Users } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cardHref, cardState, declaredStateChip } from "@/features/board/lib/board";
import { CardStateIcon } from "@/features/board/components/CardStateIcon";
import { cardWaitPhase } from "@/features/board/lib/cardWait";
import {
  ContextMenu,
  useContextMenuPoint,
  type ContextMenuItem,
} from "@/features/board/components/ContextMenu";
import { boardApi, FEATURES_KEY, type BoardCard } from "@/features/board/api";
import { donePurgeAt, purgeCountdown } from "@/features/board/lib/doneRetention";
import { useT } from "@/i18n";
import { useAuth } from "@/providers/auth";
import { ShareDialog } from "@/features/board/components/ShareDialog";

/**
 * One card on the board: a state icon and a title, and nothing else it can avoid saying.
 *
 * It is a REAL link, so the operating system's habits work — Cmd/Ctrl/Shift-click and middle-click
 * open the card in another tab, hovering shows where it goes. A plain left click is intercepted and
 * handled by the router; dragging moves it between columns (a click without movement is not a drag,
 * so both live on the same element).
 *
 * The actions live in ONE `⋯` menu that appears on hover or focus, rather than as three icon
 * buttons on the face of the card: with a dozen cards on screen, a row of controls per card is what
 * turns a board into a control panel. RIGHT-CLICK is the shortcut for the three that matter while
 * an agent is running — Pause · Restart · Finish. Restart is only ever there and in an open card:
 * it acts on a live session, not on the card record.
 *
 * The card carries no line repeating its own column ("Working" under a card sitting in the Working
 * column is a word that has already been read) and no chip for a setting it merely inherited. It
 * speaks up only when something is true that neither the position nor the state icon can show: a pause
 * waiting for the turn to end, or a configuration change that lands at the next restart.
 */
export function CardTile({
  card,
  onOpen,
  onDone,
  onPause,
  onRestart,
  onHibernate,
  onAccount,
  onLock,
  onDelete,
  onDragStart,
  onDragEnd,
  selected,
  onToggleSelect,
  projectLabel,
  deleting,
}: {
  card: BoardCard;
  onOpen: (card: BoardCard) => void;
  onDone?: (card: BoardCard) => void;
  onPause?: (card: BoardCard) => void;
  /** Kills and recreates the session — same conversation, fresh brain/MCP configuration. */
  onRestart?: (card: BoardCard) => void;
  /** Closes the session and leaves the card where it is — the manual form of the idle sweep. */
  onHibernate?: (card: BoardCard) => void;
  /** Opens the dialog that switches this card's Claude account. */
  onAccount?: (card: BoardCard) => void;
  /** Locks the card to its base (or unlocks it). Owner-only, and reversible — see `card.locked`. */
  onLock?: (card: BoardCard) => void;
  onDelete?: (card: BoardCard) => void;
  /** The event rides along so the board can swap the drag ghost for a bulk move. */
  onDragStart?: (card: BoardCard, e: React.DragEvent) => void;
  onDragEnd?: () => void;
  /** Part of the board's multi-selection: draws the ring. Selection is the BOARD's state. */
  selected?: boolean;
  /** Shift-click — the card joins or leaves the selection instead of opening. */
  onToggleSelect?: (card: BoardCard) => void;
  /** Owning project's name — only shown where cards from several projects are mixed. */
  projectLabel?: string;
  /** This card's purge is running on the server: it is on its way out, and cannot be opened. */
  deleting?: boolean;
}) {
  const t = useT();
  // Sharing is the owner's: a member has been given this card, not the right to hand it on.
  const { isOwner } = useAuth();
  const [shareOpen, setShareOpen] = React.useState(false);
  const state = cardState(card);
  /** The agent's own word on where the work stands (`vibehub_report`). Null = it has said nothing. */
  const stateChip = declaredStateChip(card);
  const paused = Boolean(card.pausedAt);
  /** No session behind it any more: it was left alone long enough for the sweep to close it. */
  const hibernated = Boolean(card.hibernatedAt);
  /**
   * Moved to Paused while the agent was still working: the runner ends the session once the
   * current turn finishes, so the card is on its way there rather than already parked.
   */
  const pausingWhenIdle = !paused && card.column === "paused" && Boolean(card.openedAt);
  /**
   * The brain or the MCP set changed while this card was mid-turn. Claude reads either one only at
   * start-up, so the server flagged the card instead of interrupting it — it restarts itself the
   * moment the turn ends. Not shown when a pending pause already owns the line: the pause wins on
   * the server, so its text is the one that is true.
   */
  const updatePending = !paused && !pausingWhenIdle && Boolean(card.restartPendingAt);
  const dependenciesRemoved = card.idleCleanup?.dependenciesRemoved === true;
  const canPause = Boolean(card.openedAt) && !paused && !hibernated;
  // Same precondition: there is only a session to restart once the card has been opened.
  const canRestart = canPause;
  const draggable = Boolean(onDragStart);

  /** The `⋯` menu: card management. Each item exists only where the board offers the handler. */
  const menuItems: ContextMenuItem[] = [
    ...(onDone && card.column !== "done"
      ? [{ key: "finish", label: t("card.finishToDone"), icon: Check, onSelect: () => onDone(card) }]
      : []),
    ...(onPause && canPause
      ? [{ key: "pause", label: t("card.pauseEndsSession"), icon: Pause, onSelect: () => onPause(card) }]
      : []),
    ...(onHibernate && canPause
      ? [{ key: "hibernate", label: t("card.hibernateEndsSession"), icon: Moon, onSelect: () => onHibernate(card) }]
      : []),
    // Switching the account, sharing and deleting are the OWNER's — the routes behind them (the
    // account list, the shares, DELETE /api/cards/:id) all answer 403/owner-only to a member.
    ...(onAccount && isOwner ? [{ key: "account", label: t("card.claudeAccountMenu"), icon: Users, onSelect: () => onAccount(card) }] : []),
    // The lock, both ways: a card locked by accident must be one menu away from being free again.
    ...(onLock && isOwner
      ? [{
          key: "lock",
          label: card.locked ? t("card.unlockMenu") : t("card.lockMenu", { branch: card.base ?? "" }),
          icon: card.locked ? LockOpen : Lock,
          onSelect: () => onLock(card),
        }]
      : []),
    ...(isOwner ? [{ key: "share", label: t("card.share"), icon: Share2, onSelect: () => setShareOpen(true) }] : []),
    ...(onDelete && isOwner
      ? [{ key: "delete", label: t("card.deleteCard"), icon: Trash2, danger: true, onSelect: () => onDelete(card) }]
      : []),
  ];

  /** Right-click: the three live-session actions, in that order. Independent of the `⋯` menu. */
  const contextItems: ContextMenuItem[] = [
    ...(onPause && canPause
      ? [{ key: "pause", label: t("card.pause"), icon: Pause, onSelect: () => onPause(card) }]
      : []),
    ...(onRestart && canRestart
      ? [{ key: "restart", label: t("card.restart"), icon: RotateCw, onSelect: () => onRestart(card) }]
      : []),
    ...(onDone && card.column !== "done"
      ? [{ key: "finish", label: t("card.finish"), icon: Check, onSelect: () => onDone(card) }]
      : []),
  ];
  const { point, openAt, close } = useContextMenuPoint();

  return (
    <a
      href={cardHref(card.projectId, card.id)}
      // Named by its TITLE, not by everything printed on it: the chips and the pending-state line
      // are context for the eye, and reading them out as part of the link's name buries the title.
      aria-label={card.title}
      data-card-id={card.id}
      data-selected={selected ? "true" : undefined}
      data-deleting={deleting ? "true" : undefined}
      aria-busy={deleting || undefined}
      // `pointer-events-none` (below) only stops the mouse: out of the Tab order and announced as
      // disabled too, or Enter would still open a card the server is already purging.
      aria-disabled={deleting || undefined}
      tabIndex={deleting ? -1 : undefined}
      draggable={draggable && !deleting}
      onClick={(e) => {
        if (deleting) {
          e.preventDefault();
          return;
        }
        // Shift-click is the selection's, where the board offers one — it BEATS the browser's
        // shift-click-opens-a-window habit, which nobody uses on purpose on a kanban card.
        if (e.shiftKey && onToggleSelect) {
          e.preventDefault();
          onToggleSelect(card);
          return;
        }
        if (isNewTabClick(e)) return;
        e.preventDefault();
        onOpen(card);
      }}
      onKeyDown={(e) => {
        // Enter/Space coming from INSIDE (the `⋯` menu) is not "open the card".
        if (e.target !== e.currentTarget || deleting) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(card);
        }
      }}
      onContextMenu={contextItems.length > 0 && !deleting ? openAt : undefined}
      onDragStart={
        draggable
          ? (e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", card.id);
              onDragStart?.(card, e);
            }
          : undefined
      }
      onDragEnd={draggable ? () => onDragEnd?.() : undefined}
      className={cn(
        "group flex w-full items-start gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2 text-left transition-colors hover:border-border hover:bg-card",
        draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        selected && "border-primary/60 ring-2 ring-primary/60",
        /* Being purged: it fades and stops answering, so the delete that is already running is
           visible on the board instead of only in a toast seconds later. */
        deleting && "pointer-events-none animate-pulse opacity-50",
      )}
    >
      {/* No state means no element at all: an empty box in front of every backlog title is a
          column of nothing, indented for no reason. */}
      {state ? <CardStateIcon state={state} announce className="mt-1 h-3.5 w-3.5" /> : null}

      <div className="min-w-0 flex-1">
        <div title={card.title} className="line-clamp-2 text-sm font-medium leading-snug text-foreground">
          {card.title}
        </div>

        {/* Only ever a line the column header and the state icon cannot already tell you. */}
        {pausingWhenIdle ? (
          <div
            title={t("card.pausingWhenIdleHint")}
            className="mt-0.5 text-[11px] text-muted-foreground/80"
          >
            {t("card.pausingWhenIdle")}
          </div>
        ) : updatePending ? (
          <div
            title={t("card.updatingWhenFinishesHint")}
            className="mt-0.5 text-[11px] text-muted-foreground/80"
          >
            {t("card.updatingWhenFinishes")}
          </div>
        ) : null}

        {dependenciesRemoved ? (
          <div
            title={t("card.dependenciesRemovedHint")}
            className="mt-0.5 text-[11px] text-muted-foreground/80"
          >
            {t("card.dependenciesRemoved")}
          </div>
        ) : null}

        {/* A done card is deleted by the server after a day untouched: it says when. */}
        {card.column === "done" && !deleting ? <PurgeCountdownLine card={card} /> : null}

        {/* What the AGENT said about its own work (vibehub_report), colour-coded. The one-line
            summary rides in the tooltip; with no summary the tooltip repeats the state label. */}
        {stateChip ? (
          <span
            title={card.declaredSummary?.trim() || stateChip.label}
            className={cn(
              "mr-1 mt-1 inline-flex max-w-full items-center truncate rounded border px-1 py-px text-[10px] font-medium",
              stateChip.className,
            )}
          >
            {stateChip.label}
          </span>
        ) : null}

        {/* The owning project, only where cards from several projects share a column. */}
        {projectLabel ? (
          <span
            title={t("card.projectChip", { name: projectLabel })}
            className="mr-1 mt-1 inline-flex max-w-full items-center truncate rounded border border-primary/30 bg-primary/10 px-1 py-px text-[10px] font-medium text-primary"
          >
            {projectLabel}
          </span>
        ) : null}

        {/* LOCKED to its base. This one earns a chip where an inherited setting does not, because it
            changes what the card can DO: its delivery is a pull request against that branch and
            never a merge. The branch is the whole information, so it is the chip's text. */}
        {card.locked ? (
          <span
            title={t("card.lockedTo", { branch: card.base ?? "" })}
            className="mr-1 mt-1 inline-flex max-w-full items-center gap-1 truncate rounded border border-amber-500/40 bg-amber-500/10 px-1 py-px text-[10px] font-medium text-amber-600 dark:text-amber-400"
          >
            <Lock aria-hidden className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate font-mono">{card.base}</span>
          </span>
        ) : null}

        {card.waitingFor ? (
          <span
            title={t("card.waitChipTooltip", { instruction: card.waitingFor.instruction })}
            className={cn(
              "mr-1 mt-1 inline-flex max-w-full items-start gap-1 rounded border px-1 py-px text-[10px] font-medium",
              cardWaitPhase(card.waitingFor, card) === "failed"
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400",
            )}
          >
            <Hourglass aria-hidden className="mt-px h-2.5 w-2.5 shrink-0" />
            <span className="min-w-0 break-words">{t("card.waitChip", { title: card.waitTargetTitle ?? t("cardWait.anotherCard") })}</span>
          </span>
        ) : null}

        {/* The card's OWN account. An inherited one is not worth a chip on every card. */}
        {card.accountSlug ? (
          <span
            title={t("card.ownAccount")}
            className="mt-1 inline-flex max-w-full items-center truncate rounded border border-border/60 bg-muted/40 px-1 py-px font-mono text-[10px] text-muted-foreground"
          >
            {card.accountSlug}
          </span>
        ) : null}
      </div>

      {/* Stays visible while the menu is OPEN (`aria-expanded`), or moving the mouse to it would
          dismiss the thing being used. The wrapper cuts click/keyboard/drag off from the link, so
          choosing an item never also opens the card. */}
      {menuItems.length > 0 && !deleting ? (
        <span
          draggable={false}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onKeyDown={(e) => e.stopPropagation()}
          onDragStart={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [&:has([aria-expanded=true])]:opacity-100"
        >
          <ActionsMenu ariaLabel={t("card.actionsFor", { title: card.title })} items={menuItems} />
        </span>
      ) : null}

      <ContextMenu
        point={point}
        items={contextItems}
        ariaLabel={t("card.actionsFor", { title: card.title })}
        onClose={close}
      />

      {/* Mounted only while it is open. The dialog itself is portalled to the body, so it is not
          really inside this anchor — a click in it never navigates to the card. */}
      {shareOpen ? (
        <ShareDialog kind="card" targetId={card.id} title={card.title} open onOpenChange={setShareOpen} />
      ) : null}
    </a>
  );
}

/** How often the countdown re-reads the clock. Minutes are its finest unit. */
const COUNTDOWN_TICK_MS = 30_000;

/**
 * ONE clock for every countdown on the board: a column of 128 done cards runs one interval, not
 * 128, and their updates land in the same callback, so React renders them as one batch. The timer
 * exists only while some countdown is mounted.
 */
const countdownListeners = new Set<() => void>();
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function onCountdownTick(listener: () => void): () => void {
  countdownListeners.add(listener);
  countdownTimer ??= setInterval(() => countdownListeners.forEach((l) => l()), COUNTDOWN_TICK_MS);
  return () => {
    countdownListeners.delete(listener);
    if (countdownListeners.size === 0 && countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };
}

/**
 * "Deleted in 22 h" under a done card — the server's retention (GET /api/features), counted from
 * the same stamps the server counts from (lib/doneRetention). Mounted only on done cards, so the
 * other columns run neither the query nor the timer. Renders NOTHING while the retention is
 * unknown or off: no countdown beats a wrong one.
 */
function PurgeCountdownLine({ card }: { card: BoardCard }) {
  const t = useT();
  const features = useQuery({ queryKey: FEATURES_KEY, queryFn: boardApi.features, staleTime: 60_000 });
  const retentionDays = features.data?.doneRetentionDays;
  const purgeAt = donePurgeAt(card, retentionDays);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (purgeAt === null) return undefined;
    setNow(Date.now());
    return onCountdownTick(() => setNow(Date.now()));
  }, [purgeAt]);
  if (purgeAt === null || retentionDays === undefined) return null;

  const left = purgeCountdown(purgeAt, now);
  const label =
    left.unit === "now"
      ? t("card.purgeSoon")
      : t("card.purgeIn", {
          time: t(
            left.unit === "days" ? "card.purgeDays" : left.unit === "hours" ? "card.purgeHours" : "card.purgeMinutes",
            { n: left.value },
          ),
        });
  return (
    <div title={t("card.purgeHint", { n: retentionDays })} className="mt-0.5 text-[11px] text-muted-foreground/80">
      {label}
    </div>
  );
}

/** The `⋯` button and its menu. A dropdown, so it is keyboard-reachable and closes like every other. */
function ActionsMenu({ ariaLabel, items }: { ariaLabel: string; items: ContextMenuItem[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={ariaLabel}
          className="h-6 w-6 text-muted-foreground hover:text-foreground"
        >
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12rem]">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <DropdownMenuItem
              key={item.key}
              onSelect={item.onSelect}
              className={cn(item.danger && "text-destructive focus:bg-destructive/10 focus:text-destructive")}
            >
              {Icon ? <Icon className="opacity-70" /> : null}
              {item.label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
