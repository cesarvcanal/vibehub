import * as React from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Link } from "react-router-dom";
import {
  AudioLines, Bell, Bot, Check, ChevronRight, Circle, CircleCheck, Copy, Download, File, FileSpreadsheet, FileText, Loader2, MessageSquare,
  Presentation, TerminalSquare, UserRound, Wrench, type LucideIcon,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { cn } from "@/lib/utils";
import { wsUrl } from "@/lib/ws";
import { apiErrorMessage } from "@/lib/apiError";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/providers/auth";
import { boardApi } from "@/features/board/api";
import { cardHref } from "@/features/board/lib/board";
import { TerminalComposer } from "@/features/board/components/TerminalComposer";
import { JumpToLatest, useStickToBottom } from "@/features/board/components/JumpToLatest";
import { createReconnectBackoff, type ConnectionState } from "@/features/board/lib/reconnect";
import {
  groupChatRows,
  originRole,
  parseChatFrame,
  pendingPhase,
  readPending,
  writePending,
  type ChatEvent,
  type MessageOrigin,
  type PendingMessage,
  unechoedPending,
  unseenEvents,
  userEventIdsSaying,
} from "@/features/board/lib/chat";
import {
  answerMarkdown,
  linkifyTokens,
  remarkEscapeHtml,
  hasAttachmentPreview,
  splitAttachments,
  uploadDisplayName,
  uploadImageUrl,
  uploadKind,
  type MdToken,
  type PanelImage,
  type UploadKind,
} from "@/features/board/lib/markdown";
import { AudioAttachment } from "@/features/board/components/AudioAttachment";
import { ChatImage } from "@/features/attachments/components/ChatImage.component";
import { ImageViewerProvider } from "@/features/attachments/providers/ImageViewer.provider";
import { UltraText } from "@/features/board/components/UltraText";
import { copyText } from "@/features/board/lib/terminalZoom";
import { t as translate, useT } from "@/i18n";

/**
 * The card's session, read as a conversation.
 *
 * This is the SAME agent the terminal pane shows — same tmux session, same process, same history.
 * What changes is what crosses the wire: the terminal streams a repainting screen (a spinner alone
 * is thousands of frames an hour, and a phone rasterises every one of them), while this streams one
 * event per message. That is why the switch exists, and why leaving this mounted instead of the
 * terminal is the cheap state to sit in.
 *
 * What it CANNOT show is the TUI's own interactive moments: a permission prompt, a plan approval,
 * `/login`. Those never reach the transcript because they are drawn on the screen, so when the
 * agent goes quiet mid-turn this view says so and points at the terminal instead of pretending.
 */

/** After this long with no new event while the agent is "working", offer the terminal. */
export const QUIET_HINT_MS = 60_000;

/**
 * How long a freshly connected stream is given to replay its tail before an empty screen is called
 * empty. Long enough for the server's first frames, short enough that a genuinely new card does not
 * sit staring at a spinner.
 */
export const REPLAY_GRACE_MS = 600;

/** The longest a received event waits for its animation frame — a background tab gets none. */
const EVENT_FLUSH_MAX_MS = 100;

export interface ChatViewProps {
  cardId: string;
  /**
   * Is this card the one on screen? Card views stay mounted behind the one you are reading (the
   * deck), so the transcript keeps streaming — but the composer under it must not take the keyboard
   * away from the card that IS on screen.
   */
  active?: boolean;
  /** true = the agent's turn is running (the card's status dot is green). */
  working: boolean;
  /** Uploads an image and resolves with its path inside the runner (appended to the message). */
  onUploadImage?: (file: File) => Promise<string | null>;
  onStatus?: (state: ConnectionState) => void;
  /** Switches the card to the terminal — the way out of everything this view cannot do. */
  onOpenTerminal?: () => void;
  /**
   * Rendered right above the composer: what belongs to the CARD and not to the conversation (the
   * PR blocks). The composer lives in here, so this is the only way to sit next to it from outside.
   */
  footer?: React.ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function ChatView({
  cardId,
  active = true,
  working,
  onUploadImage,
  onStatus,
  onOpenTerminal,
  footer,
  ariaLabel,
  className,
}: ChatViewProps) {
  const t = useT();
  const [events, setEvents] = React.useState<ChatEvent[]>([]);
  /**
   * Messages sent from here that the transcript has not echoed back yet. Claude Code writes the
   * user line as the turn starts, so this lasts a moment — but without it the field empties and
   * NOTHING appears, which reads as a message that went nowhere.
   */
  // Seeded from localStorage so a message you sent while Claude was busy — queued by Claude Code,
  // not in the transcript yet — is still on screen after a tab switch, a remount or a reload.
  const [pending, setPending] = React.useState<PendingMessage[]>(() => readPending(cardId));
  // Persist every change (keyed by card), so the bubbles outlive this component.
  React.useEffect(() => {
    writePending(cardId, pending);
  }, [cardId, pending]);
  const [lastEventAt, setLastEventAt] = React.useState(() => Date.now());
  /**
   * Has the transcript had its say yet?
   *
   * The stream replays its tail the moment it connects, so the first instant of a card is not "no
   * messages" — it is "not known yet", and printing the empty state there tells you a card is empty
   * when it is merely young. This flips once the socket has opened AND either an event arrived or a
   * short grace has passed with nothing.
   */
  const [settled, setSettled] = React.useState(false);

  const statusRef = React.useRef<ChatViewProps["onStatus"]>(onStatus);
  statusRef.current = onStatus;

  /* ------------------------------------------------------------- websocket */

  React.useEffect(() => {
    setEvents([]);
    setSettled(false);
    let socket: WebSocket | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    // Reset only by a connection that HOLDS (see STABLE_CONNECTION_MS): the back accepts the socket
    // and closes it right away when it cannot open the chat, and resetting on the bare `open` made
    // that a reconnect at the base interval forever.
    const backoff = createReconnectBackoff(Math.random);
    let disposed = false;
    const setStatus = (state: ConnectionState): void => statusRef.current?.(state);
    /**
     * The stream REPLAYS its tail (up to 400 lines) on every connect, one socket frame per event —
     * so what arrives waits here and lands once per animation frame, and only the events not drawn
     * yet are news: a reconnect replaying the same history renders nothing and does not count as
     * activity for the quiet hint. `seenIds` mirrors the ids in `events`, which only ever grow by
     * the flush below and are cleared together with it when this effect re-runs.
     */
    const seenIds = new Set<string>();
    let received: ChatEvent[] = [];
    let flushFrame: number | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelFlush = (): void => {
      if (flushFrame !== null) cancelAnimationFrame(flushFrame);
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushFrame = null;
      flushTimer = null;
    };
    const flushReceived = (): void => {
      cancelFlush();
      const fresh = unseenEvents(received, seenIds);
      received = [];
      if (fresh.length === 0) return;
      for (const event of fresh) seenIds.add(event.id);
      setEvents((prev) => [...prev, ...fresh]);
      setLastEventAt(Date.now());
      setSettled(true);
    };
    const queueReceived = (event: ChatEvent): void => {
      received.push(event);
      if (flushTimer !== null) return;
      if (typeof requestAnimationFrame === "function") flushFrame = requestAnimationFrame(flushReceived);
      flushTimer = setTimeout(flushReceived, EVENT_FLUSH_MAX_MS);
    };

    const connect = (): void => {
      if (disposed || socket || typeof WebSocket === "undefined") return;
      setStatus(backoff.attempt === 0 ? "connecting" : "reconnecting");
      let next: WebSocket;
      try {
        next = new WebSocket(wsUrl(`/api/cards/${encodeURIComponent(cardId)}/chat`));
      } catch {
        scheduleRetry();
        return;
      }
      socket = next;
      next.onopen = () => {
        backoff.opened();
        setStatus("open");
        // Connected: the replay is on its way. If nothing has arrived shortly, the card really is
        // empty and the empty state is the truth rather than a guess.
        if (!grace) grace = setTimeout(() => setSettled(true), REPLAY_GRACE_MS);
      };
      next.onmessage = (event: MessageEvent) => {
        if (typeof event.data !== "string") return;
        const parsed = parseChatFrame(event.data);
        if (!parsed) return; // the heartbeat, or a line that is not an event
        queueReceived(parsed);
      };
      next.onerror = () => {
        /* onclose always follows; the retry is decided there so it happens once */
      };
      next.onclose = () => {
        backoff.closed();
        if (socket === next) socket = null;
        if (disposed) return;
        scheduleRetry();
      };
    };

    const scheduleRetry = (): void => {
      if (disposed || retry) return;
      setStatus("reconnecting");
      retry = setTimeout(() => {
        retry = null;
        connect();
      }, backoff.next());
    };

    connect();
    return () => {
      disposed = true;
      cancelFlush();
      if (grace) clearTimeout(grace);
      if (retry) clearTimeout(retry);
      backoff.dispose();
      try { socket?.close(); } catch { /* already closing */ }
      setStatus("closed");
    };
  }, [cardId]);

  /** An optimistic bubble dies when the real message for it arrives. Matched on the COLLAPSED
   * text (`matchKeyOf`): the transcript's echo may re-flow whitespace, a slash command comes back
   * plugin-qualified, and a mismatch here was one of the ways a delivered message kept spinning as
   * "enviando" forever. And only a line that was not there at the send is its echo (see
   * `unechoedPending`) — an old "sim" in the history is not the echo of the "sim" sent now. */
  React.useEffect(() => {
    setPending((prev) => (prev.length ? unechoedPending(prev, events) : prev));
  }, [events]);

  /* ------------------------------------------------------------- sending */

  const sendMutation = useMutation({
    mutationFn: (message: PendingMessage) => boardApi.sendCardChat(cardId, message.text),
    onError: (error, failed) => {
      // THIS bubble only: another one with the same words may be on its way just fine.
      setPending((prev) => prev.filter((p) => p.id !== failed.id));
      const message = apiErrorMessage(error, translate("chat.sendError"));
      // A menu is open in the terminal (resume / compact / permission): sending would have pressed
      // Enter on an option. Say so plainly — the composer keeps the words (see `deliver`).
      toast.error(/awaiting choice/i.test(message) ? translate("chat.awaitingChoice") : message);
    },
  });

  const stopMutation = useMutation({
    mutationFn: () => boardApi.sendCardChatKey(cardId, "escape"),
    onError: (error) => toast.error(apiErrorMessage(error, translate("chat.stopError"))),
  });

  /** Tells apart two sends in the same millisecond (the pending id must be unique). */
  const sendSeqRef = React.useRef(0);
  const send = async (raw: string): Promise<void> => {
    // The composer speaks terminal ("\r" submits); here the Enter is the server's job.
    const text = raw.replace(/\r$/, "").trim();
    if (!text) return;
    sendSeqRef.current += 1;
    const message: PendingMessage = {
      id: `local:${Date.now()}:${sendSeqRef.current}`,
      text,
      at: Date.now(),
      seenIds: userEventIdsSaying(events, text),
    };
    setPending((prev) => [...prev, message]);
    // Await so a REJECTED send (e.g. the terminal is on a menu) propagates to the composer, which
    // then keeps the draft instead of clearing it. onError still handles the toast + the pending row.
    await sendMutation.mutateAsync(message);
  };

  /** The overdue bubble's "Reenviar": drop the stuck entry, send the same words again fresh. */
  const resendPending = (message: PendingMessage): void => {
    setPending((prev) => prev.filter((p) => p.id !== message.id));
    void send(message.text).catch(() => undefined); // failures surface via the mutation's toast
  };
  const discardPending = (message: PendingMessage): void => {
    setPending((prev) => prev.filter((p) => p.id !== message.id));
  };

  /* ------------------------------------------------------------ scrolling */

  /**
   * Sticky-bottom + the floating "jump to latest" arrow (shared with the native chat). Scrolling
   * up to re-read something and being yanked back down by the next tool line is the single most
   * annoying thing a live transcript can do — so away from the end nothing moves, and new content
   * only badges the arrow.
   */
  const scrollContent = React.useMemo(() => [events, pending, working] as const, [events, pending, working]);
  const stick = useStickToBottom(scrollContent);

  /* --------------------------------------------------------------- quiet */

  // A clock only while it can change something: working (the quiet hint), or a pending bubble
  // whose "enviando" has a deadline to keep honest.
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!working && pending.length === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [working, pending.length]);
  const quietFor = working ? now - lastEventAt : 0;
  const quiet = quietFor >= QUIET_HINT_MS;

  const empty = events.length === 0 && pending.length === 0;
  const rows = React.useMemo(() => groupChatRows(events), [events]);

  return (
    <ImageViewerProvider sendChatMessage={send}>
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={stick.scrollerRef}
        onScroll={stick.onScroll}
        onLoadCapture={stick.onContentLoad}
        role="log"
        aria-label={ariaLabel ?? t("chat.aria")}
        aria-live="polite"
        data-testid="chat-scroller"
        // `relative` is load-bearing: it makes the scroller the containing block of anything
        // absolute inside the conversation (the diff card's `sr-only` label, for one). Without it
        // those anchor to the wrapper outside, keep their place deep in the history, and give the
        // whole page an empty scroll below the composer.
        className="relative min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain rounded-md border border-border/60 bg-card/30 px-3 py-3"
      >
        {empty && !settled ? (
          // Connecting, or the replay has not landed yet. Saying "no messages" here would be a lie
          // that lasts exactly as long as the thing you are waiting for.
          <div
            data-testid="chat-loading"
            className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            <p>{t("chat.loading")}</p>
          </div>
        ) : null}

        {empty && settled ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-center text-sm text-muted-foreground">
            <MessageSquare className="h-5 w-5 opacity-60" />
            <p>{t("chat.empty")}</p>
            <p className="max-w-sm text-xs opacity-70">{t("chat.emptyHint")}</p>
          </div>
        ) : null}

        {/* Folded: a run of tool calls is ONE block, not fifteen lines that push the reply off the
            screen. See `groupChatRows` — the fold is a pure function of the event list. */}
        {rows.map((row) =>
          row.kind === "tools" ? (
            <ToolGroup key={row.id} events={row.events} />
          ) : (
            <ChatRow key={row.id} event={row.event} />
          ),
        )}
        {pending.map((p) =>
          pendingPhase(p, now) === "sending" ? (
            <ChatRow key={p.id} event={{ id: p.id, kind: "user", at: 0, text: p.text }} sending />
          ) : (
            /* OVERDUE: the transcript never echoed it. Claude may have restarted, the terminal may
               have eaten it at a menu — whatever it was, an eternal "enviando" is a lie. The words
               stay on screen with the honest label and the two ways out. */
            <PendingStuck key={p.id} text={p.text} onResend={() => resendPending(p)} onDiscard={() => discardPending(p)} />
          ),
        )}

        {working ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="chat-working">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("chat.working")}
          </div>
        ) : null}

        {quiet ? (
          <div className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
            <p>{t("chat.quiet")}</p>
            {onOpenTerminal ? (
              <Button size="sm" variant="outline" className="h-7 self-start text-xs" onClick={onOpenTerminal}>
                <TerminalSquare className="mr-1 h-3.5 w-3.5" />
                {t("chat.openTerminal")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <JumpToLatest stick={stick} />
      </div>

      {footer}

      {/* The stop button lives INSIDE the composer now — right column, above the microphone —
          instead of floating loose at the row's edge. The Escape round-trip is still this view's. */}
      <TerminalComposer
        className="mt-1.5"
        cardId={cardId}
        active={active}
        onSend={send}
        onUploadImage={onUploadImage}
        interrupt={{
          active: working,
          disabled: stopMutation.isPending,
          onInterrupt: () => stopMutation.mutate(),
          testId: "chat-stop",
        }}
      />
    </div>
    </ImageViewerProvider>
  );
}

/**
 * A message that was sent but never confirmed by the transcript within the deadline. The bubble
 * keeps the words (nothing is silently dropped) and hands the person the two honest moves.
 */
function PendingStuck({ text, onResend, onDiscard }: { text: string; onResend: () => void; onDiscard: () => void }) {
  const t = useT();
  return (
    <div className="flex flex-col items-end gap-1" data-testid="chat-pending-stuck">
      <div className="max-w-[85%] select-text whitespace-pre-wrap break-words rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
        {text}
      </div>
      <div className="flex max-w-[85%] items-center gap-2 text-xs text-amber-500">
        <span>{t("chat.pendingStuck")}</span>
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          data-testid="chat-pending-resend"
          onClick={onResend}
        >
          {t("chat.resend")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs text-muted-foreground"
          data-testid="chat-pending-discard"
          onClick={onDiscard}
        >
          {t("chat.discard")}
        </Button>
      </div>
    </div>
  );
}

/**
 * A run of tool calls, folded.
 *
 * What an agent's turn mostly IS, in lines on a screen, is tools: reads, greps, edits, a dozen bash
 * invocations. Rendered flat they bury the two sentences you opened the card for. So the run
 * collapses into one row that says how many and shows the last one — enough to know what it is
 * doing — and clicking it unfolds every call in place. Nothing is hidden, and nothing is lost when
 * it grows: the block keeps its identity while the turn adds to it, so a block you opened stays
 * open.
 */
function ToolGroup({ events }: { events: ChatEvent[] }) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const last = events[events.length - 1];

  return (
    <div data-testid="chat-tool-group" data-count={events.length} className="pl-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t("chat.actionsHide", { n: events.length }) : t("chat.actionsShow", { n: events.length })}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded text-left text-xs text-muted-foreground/80 hover:text-foreground"
      >
        <ChevronRight className={cn("h-3 w-3 shrink-0 transition-transform", open && "rotate-90")} />
        <Wrench className="h-3 w-3 shrink-0 opacity-70" />
        <span className="shrink-0 font-medium">{t("chat.actions", { n: events.length })}</span>
        {/* Folded, the LAST call is the useful one: it is what the agent is doing right now. */}
        {!open && last ? (
          <span className="min-w-0 truncate font-mono opacity-70">
            {last.tool}
            {last.text ? ` ${last.text}` : ""}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="mt-1 space-y-1 border-l border-border/60 pl-2">
          {events.map((event) => (
            <ChatRow key={event.id} event={event} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The name tag on a message that came from somewhere else: robot + card name for an agent's send
 * (clicking it goes to that card), a plain name for another person's. Exported for the native chat,
 * which draws its bubbles with the same rules.
 */
export function SenderTag({ from }: { from: MessageOrigin }) {
  const t = useT();
  const isAgent = from.kind === "agent";
  const isSystem = from.kind === "system";
  const name = isSystem
    ? t("chat.systemSender")
    : from.name || (isAgent ? t("chat.agentFallback") : t("chat.userFallback"));
  return (
    <div
      data-testid="chat-sender"
      className={cn(
        "mb-1 flex items-center gap-1 text-[11px] font-medium",
        isAgent ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
      )}
    >
      {isAgent ? <Bot className="h-3 w-3 shrink-0" /> : isSystem ? <Bell className="h-3 w-3 shrink-0" /> : <UserRound className="h-3 w-3 shrink-0" />}
      {isAgent && from.sourceProjectId && from.sourceCardId ? (
        <Link
          to={cardHref(from.sourceProjectId, from.sourceCardId)}
          data-testid="chat-sender-link"
          title={t("chat.openSenderCard")}
          className="min-w-0 truncate underline-offset-2 hover:underline"
        >
          {name}
        </Link>
      ) : (
        <span className="min-w-0 truncate">{name}</span>
      )}
    </div>
  );
}

/** One entry: a message from either side, or the one line a tool call is worth. */
function ChatRow({ event, sending }: { event: ChatEvent; sending?: boolean }) {
  const t = useT();
  // Whose screen this is: their own messages render unlabelled, everyone else's carry the sender.
  const viewer = useAuth().user?.username;
  const when = event.at ? new Date(event.at).toLocaleString() : undefined;

  if (event.kind === "tool") {
    return (
      <div
        title={when}
        data-testid="chat-tool"
        className="flex items-baseline gap-1.5 pl-0.5 text-xs text-muted-foreground/80"
      >
        <Wrench className="h-3 w-3 shrink-0 translate-y-0.5 opacity-70" />
        <span className="font-mono">{event.tool}</span>
        {event.text ? <span className="min-w-0 truncate opacity-80">{event.text}</span> : null}
      </div>
    );
  }

  if (event.kind === "system") {
    // The harness talking (a background-task notification), not the person. A quiet centered note,
    // never a message bubble, so it reads as an event and not as something the user typed.
    return (
      <div
        data-testid="chat-system"
        title={when}
        className="flex items-center justify-center gap-1.5 py-0.5 text-center text-xs text-muted-foreground/70"
      >
        <Bell className="h-3 w-3 shrink-0 opacity-70" />
        <span className="min-w-0 truncate italic">{event.text}</span>
      </div>
    );
  }

  if (event.kind === "user") {
    // WHO said it, for THIS reader: their own messages keep the familiar right-aligned primary
    // bubble; an agent's (another card's AI) or another person's sit on the left with a name tag.
    const role = originRole(event.from, viewer);
    if (role !== "self" && event.from) {
      return (
        <div className="group flex flex-col items-start" title={when} data-testid="chat-user" data-role={role}>
          <div
            className={cn(
              "max-w-[85%] select-text whitespace-pre-wrap break-words rounded-lg border px-3 py-2 text-sm",
              role === "agent" ? "border-emerald-500/40 bg-emerald-500/10" : "border-border/70 bg-muted/50",
            )}
          >
            <SenderTag from={event.from} />
            <LinkifiedText text={event.text} />
          </div>
          <CopyButton text={event.text} />
        </div>
      );
    }
    return (
      <div className="group flex flex-col items-end" title={when}>
        <div
          data-testid="chat-user"
          className={cn(
            "max-w-[85%] select-text whitespace-pre-wrap break-words rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-sm",
            sending && "opacity-60",
          )}
        >
          <LinkifiedText text={event.text} />
          {sending ? <span className="ml-2 text-[10px] uppercase opacity-70">{t("chat.sending")}</span> : null}
        </div>
        {sending ? null : <CopyButton text={event.text} />}
      </div>
    );
  }

  return (
    <div data-testid="chat-assistant" title={when} className="group max-w-full select-text text-sm leading-relaxed">
      <Markdown text={event.text} />
      <CopyButton text={event.text} />
    </div>
  );
}

/**
 * Copy a message's SOURCE text — the reliable path when a hand selection over rendered markdown
 * comes out scrambled or refuses to copy at all. Hidden until the message row is hovered or the
 * button itself gets keyboard focus (`group-hover` / `focus-visible`) — note that a touch screen has
 * neither, so on a phone it stays invisible; flips to a check for a moment on success.
 *
 * Goes through `copyText`, like the code blocks: over plain http there is no `navigator.clipboard`,
 * and without the execCommand fallback this button could never copy there.
 */
function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // The copy is async: a row can unmount (reconnect, transcript replay) before it settles, and a
  // timer armed after the cleanup ran would never be cleared.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  async function copy() {
    const ok = await copyText(text);
    if (!ok) toast.error(t("chat.copyError"));
    if (!mounted.current) return;
    if (timer.current) clearTimeout(timer.current);
    // A failure right after a success must not leave the button saying "Copied".
    setCopied(ok);
    if (ok) timer.current = setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={t("chat.copy")}
      title={t("chat.copy")}
      className="mt-1 inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? t("chat.copied") : t("chat.copy")}
    </button>
  );
}

/**
 * Plain text with its URLs (and the panel's own `/preview/<port>/` paths) clickable, its uploaded
 * images shown as images, and Claude Code's two reserved words in the colours the CLI gives them —
 * the render for a USER'S message, where markdown must NOT be interpreted but a pasted link must
 * still be a link. Only what `linkifyTokens` recognises (http/https, preview paths) ever becomes
 * an href, so `javascript:` and friends stay literal text. Exported for the native SDK chat.
 */
export function LinkifiedText({ text, compact = false }: { text: string; compact?: boolean }) {
  const tokens = linkifyTokens(text);
  // The tray (compact) keeps the attachments inline and small: it has a height cap to respect.
  if (compact) return <>{tokens.map((token, i) => renderUserToken(token, i, true))}</>;
  const { words, attachments } = splitAttachments(tokens);
  return (
    <>
      {/* A path left mid-sentence is drawn small (chip, thumbnail) so the sentence still reads. */}
      {words.map((token, i) => renderUserToken(token, i, token.type === "image" || token.type === "file"))}
      {attachments.length > 0 && (
        <span
          data-testid="chat-attachments"
          className={cn("flex flex-wrap items-start gap-2 whitespace-normal", words.length > 0 && "mt-2.5")}
        >
          {attachments.map((token, i) => renderUserToken(token, i, false))}
        </span>
      )}
    </>
  );
}

function renderUserToken(token: MdToken, i: number, compact: boolean): React.ReactNode {
  if (token.type === "link") {
    return (
      <a key={i} href={token.value} target="_blank" rel="noreferrer noopener" className="text-primary underline underline-offset-2">
        {token.value}
      </a>
    );
  }
  if (token.type === "image") {
    // Keyed by the path too: a queued row is rewritten IN PLACE (same id) when it is edited,
    // and a new image at the same index must not inherit the old one's `broken`.
    return (
      <UploadedImage
        key={`${i}:${token.value}`}
        cardId={token.cardId}
        file={token.file}
        runnerPath={token.value}
        compact={compact}
      />
    );
  }
  if (token.type === "file") {
    return <UploadedFile key={`${i}:${token.value}`} cardId={token.cardId} file={token.file} compact={compact} />;
  }
  // The two reserved words are painted only in the field and the bubble (see UltraText).
  return compact ? <React.Fragment key={i}>{token.value}</React.Fragment> : <UltraText key={i} text={token.value} />;
}

/**
 * An image this composer uploaded, shown as the image.
 *
 * What went into the message is a runner path — the only form Claude can open — so the bubble used
 * to come back as `/work/.uploads/…/1790375978854-image.png` and you could not see what you had
 * just attached.
 *
 * `onError` is the case that matters: the card was deleted, the runner is down, the file was
 * cleaned up. The path comes back as text then — still the truth, never a broken-image icon.
 *
 * `compact` is the thumbnail for tight spots (the queue tray above the composer): enough to tell
 * which screenshot is waiting, without a 256px picture eating the tray's height cap. Its height is
 * FIXED, not a max — the tray is a sibling of the conversation scroller, and a lazy image that grew
 * it on arrival would push the agent's latest lines below the fold. Inline, so two screenshots sit
 * side by side instead of stacking past the row's own cap.
 */
function UploadedImage({
  cardId,
  file,
  runnerPath,
  compact = false,
}: {
  cardId: string;
  file: string;
  runnerPath: string;
  compact?: boolean;
}) {
  return (
    <ChatImage
      src={uploadImageUrl(cardId, file)}
      imagePath={runnerPath}
      displayName={uploadDisplayName(file)}
      fallback={runnerPath}
      compact={compact}
    />
  );
}

/**
 * Icon, tint and label of each kind of attachment drawn as a card, so a PDF and a spreadsheet tell
 * apart at a glance. Pictures and audios have their own renders (the image, the player).
 */
const ATTACHMENT_LOOK: Record<Exclude<UploadKind, "image" | "audio">, { icon: LucideIcon; tone: string; label: string }> = {
  pdf: { icon: FileText, tone: "bg-red-500/15 text-red-400", label: "chat.kind.pdf" },
  spreadsheet: { icon: FileSpreadsheet, tone: "bg-emerald-500/15 text-emerald-400", label: "chat.kind.spreadsheet" },
  document: { icon: FileText, tone: "bg-sky-500/15 text-sky-400", label: "chat.kind.document" },
  presentation: { icon: Presentation, tone: "bg-amber-500/15 text-amber-400", label: "chat.kind.presentation" },
  text: { icon: FileText, tone: "bg-muted text-muted-foreground", label: "chat.kind.text" },
  file: { icon: File, tone: "bg-muted text-muted-foreground", label: "chat.kind.file" },
};

/**
 * A file this composer uploaded (a PDF, a spreadsheet, an audio), shown as what it is.
 *
 * Same story as the image: the message carries the runner path, and seven PDFs of an admission came
 * back as seven lines of `/work/.uploads/…/1793817742302-contrato.pdf`. In the bubble each one is a
 * card with its kind (icon, tint, label) and name: an audio plays there, an office document opens the
 * extracted text, anything else opens in a tab — the panel serves PDF and text inline, the rest as a
 * download. In the queue tray, or left mid-sentence (`compact`), it is a one-line chip, audio included. A file that is gone
 * (card deleted, runner cleaned) answers 404 in that tab; there is no cheap way to know before the
 * click, and the name is still the truth.
 */
function UploadedFile({ cardId, file, compact }: { cardId: string; file: string; compact: boolean }) {
  const t = useT();
  const kind = uploadKind(file);
  if (kind === "audio" && !compact) return <AudioAttachment cardId={cardId} file={file} />;
  if (hasAttachmentPreview(file)) return <AttachedDocument cardId={cardId} file={file} compact={compact} />;
  return (
    <a
      href={uploadImageUrl(cardId, file)}
      target="_blank"
      rel="noreferrer noopener"
      title={t("chat.openAttachedFile")}
      data-testid="chat-file"
      className={attachmentFrame(compact)}
    >
      <AttachmentFace file={file} compact={compact} />
    </a>
  );
}

function attachmentFrame(compact: boolean): string {
  return compact
    ? "my-0.5 mr-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1 align-middle text-xs hover:bg-muted"
    : "flex w-64 max-w-full items-center gap-3 rounded-lg border border-border/70 bg-background/60 p-2 pr-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
}

/** The inside of a file's card (or chip): its kind's icon, its name, and in the card the kind's label. */
function AttachmentFace({ file, compact }: { file: string; compact: boolean }) {
  const t = useT();
  const kind = uploadKind(file);
  const look = ATTACHMENT_LOOK[kind === "image" || kind === "audio" ? "file" : kind];
  const name = uploadDisplayName(file);
  if (compact) {
    // In the tray an audio is a chip too (the player would break its height cap).
    const Icon = kind === "audio" ? AudioLines : look.icon;
    return (
      <>
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate">{name}</span>
      </>
    );
  }
  return (
    <>
      <span className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-md", look.tone)}>
        <look.icon className="h-5 w-5" aria-hidden />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium text-foreground" title={name}>{name}</span>
        <span className="text-xs text-muted-foreground">{t(look.label)}</span>
      </span>
    </>
  );
}

/**
 * An attached spreadsheet, Word or PowerPoint file: the browser cannot open it, so the card opens a
 * preview with the text the runner extracted (the same the agent reads), and the original is one
 * click away. The text is only fetched when the preview opens.
 */
function AttachedDocument({ cardId, file, compact }: { cardId: string; file: string; compact: boolean }) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const displayName = uploadDisplayName(file);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={t("chat.previewAttachedFile")}
        data-testid="chat-file-preview"
        className={attachmentFrame(compact)}
      >
        <AttachmentFace file={file} compact={compact} />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[85vh] max-w-5xl flex-col">
          <DialogHeader>
            <DialogTitle className="truncate pr-6">{displayName}</DialogTitle>
            <DialogDescription className="flex items-center gap-3">
              {t("chat.previewHint")}
              <a href={uploadImageUrl(cardId, file)} download={displayName} className="inline-flex items-center gap-1 underline">
                <Download className="h-3.5 w-3.5" aria-hidden />
                {t("chat.downloadAttachedFile")}
              </a>
            </DialogDescription>
          </DialogHeader>
          {open && <AttachmentPreviewBody cardId={cardId} file={file} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function AttachmentPreviewBody({ cardId, file }: { cardId: string; file: string }) {
  const t = useT();
  const preview = useQuery({
    queryKey: ["attachment-preview", cardId, file],
    queryFn: () => boardApi.readAttachmentPreview(cardId, file),
    staleTime: Infinity,
    retry: false,
  });
  if (preview.isPending) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t("chat.previewLoading")}
      </div>
    );
  }
  if (preview.isError) {
    return <p className="py-4 text-sm text-destructive">{apiErrorMessage(preview.error, t("chat.previewFailed"))}</p>;
  }
  return (
    <div className="min-h-0 overflow-auto text-sm" data-testid="chat-file-preview-body">
      {preview.data.texto ? <Markdown text={preview.data.texto} /> : <p className="text-muted-foreground">{t("chat.previewEmpty")}</p>}
      {preview.data.truncado && <p className="mt-3 text-xs text-muted-foreground">{t("chat.previewTruncated")}</p>}
    </div>
  );
}

/* `remark-breaks` keeps a single newline a line break. CommonMark folds it into a space, which is
   right for a document and wrong for a chat: an agent listing three paths on three lines would come
   back as one run-on sentence, and that is how the hand-rolled renderer used to behave. */
const MD_PLUGINS = [remarkGfm, remarkBreaks, remarkEscapeHtml, answerMarkdown.remarkPanelPaths];
const MD_REHYPE_PLUGINS = [answerMarkdown.rehypeLinkedImages];

const AnswerShownAtContext = React.createContext<number | null>(null);

interface MarkdownProps {
  text: string;
  variant?: "chat" | "document";
  shownAt?: number;
}

/**
 * One answer, rendered as markdown.
 *
 * GFM, not CommonMark. Claude answers with tables (a comparison, a list of files, a plan with
 * columns), `~~strike~~` and bare links all the time, and none of those three are standard
 * markdown — a CommonMark-only renderer prints the `|---|---|` separator at the person, which is
 * the bug this exists to close.
 *
 * Nothing here can inject HTML: react-markdown builds React nodes (never `dangerouslySetInnerHTML`),
 * `remarkEscapeHtml` turns raw `<script>` in the source into visible, inert text, and `safeUrl`
 * allowlists the only three href shapes we trust. Exported so the native SDK chat renders answers
 * exactly the way this view does.
 *
 * Memoised on the text: a live transcript re-renders on every streamed token, and the parse (remark
 * plus the whole plugin chain) is the expensive part of a row — a message that did not change has
 * nothing new to parse.
 */
export const Markdown = React.memo(function Markdown({ text, variant = "chat", shownAt }: MarkdownProps) {
  const [mountedAt] = React.useState(() => Date.now());
  const isDocument = variant === "document";
  return (
    <div className={isDocument ? "space-y-2.5 leading-relaxed" : "space-y-2"} data-testid="chat-markdown">
      <AnswerShownAtContext.Provider value={shownAt ?? mountedAt}>
        <ReactMarkdown remarkPlugins={MD_PLUGINS} rehypePlugins={MD_REHYPE_PLUGINS} urlTransform={answerMarkdown.safeUrl} components={isDocument ? MD_DOCUMENT_COMPONENTS : MD_COMPONENTS}>
          {String(text ?? "")}
        </ReactMarkdown>
      </AnswerShownAtContext.Provider>
    </div>
  );
});

/** The slice of hast a `pre` hands us — only `value`/`children` are read. */
interface HastNode {
  value?: unknown;
  children?: HastNode[];
}

/**
 * A fenced block's text exactly as the agent wrote it, read off the hast node rather than the DOM:
 * indentation and blank lines intact, no fences. mdast-util-to-hast appends one `\n` to every
 * non-empty code value (it is not in the source); that one is stripped. The "copia SÓ o conteúdo
 * do bloco" test pins this, so an upgrade that stops appending it fails loudly. PURE, TOTAL.
 */
function codeBlockSource(node: HastNode | undefined): string {
  const text = (n: HastNode | undefined): string =>
    !n ? "" : typeof n.value === "string" ? n.value : (n.children ?? []).map(text).join("");
  return text(node).replace(/\n$/, "");
}

/**
 * A toast id that moves on once its toast is gone. Reusing an id is how a toast is REPLACED instead
 * of stacked — but sonner keeps a closing toast around for its exit animation, and anything
 * published under that id in that window vanishes with it. So the id is retired the moment its toast
 * closes and the next one starts fresh. Wire `retire` to `onAutoClose` (timer) and `onDismiss`
 * (swipe / close button) — and call it yourself after a programmatic `toast.dismiss(id)`: sonner
 * 1.x does NOT fire `onDismiss` for that one.
 */
function renewingToastId(prefix: string) {
  let generation = 0;
  return {
    current: () => `${prefix}-${generation}`,
    retire: () => {
      generation += 1;
    },
  };
}

/** One "copied" toast for the whole chat: copying four blocks in a row replaces, never stacks. */
const copiedToast = renewingToastId("chat-code-copied");

/**
 * A fenced block with its own copy button. The agent often hands over a prompt, a command or a
 * config inside a block, and that block — not the whole answer — is what you want; selecting a
 * long one by hand inside a scroller is miserable. Always visible (a phone has no hover), quiet
 * until touched. A toast confirms, and only when something actually reached the clipboard.
 */
function CodeBlock({ source, children }: { source: string; children: React.ReactNode }) {
  const t = useT();
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // The copy is async: a row can unmount (reconnect, transcript replay) before it settles, and a
  // timer armed after the cleanup ran would never be cleared.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  // The toast rules, each one a scenario that bit:
  //  - ONE success toast for the whole chat (`copiedToast`).
  //  - ONE error toast per block (this instance), whatever its text has streamed on to: failures
  //    replace each other, and B's success never erases A's failure (you would paste thinking A was
  //    copied).
  //  - A success dismisses its own block's error: never "could not copy" and "copied" for one block.
  //    (An unmounted instance's error is left to time out — as on main, where error toasts were
  //    never dismissed at all.)
  const blockId = React.useId();
  // useState, not useMemo: the generation counter is STATE, and a memo is a cache React may drop.
  const [errorToast] = React.useState(() => renewingToastId(`chat-code-copy-error-${blockId}`));
  // Only dismiss what was published: each dismiss leaves an entry in sonner's dismissed set.
  const errorShown = React.useRef(false);
  // The race: a FAILURE only speaks if no newer click came after it — an old failure must not undo
  // a newer "copied". A late SUCCESS speaks if it copied the text the latest click was after (it
  // hung on a permission prompt, then really put that text on the clipboard); a success for text
  // that has since streamed on put a stale version there and stays quiet.
  const latest = React.useRef({ request: 0, text: "" });
  async function copy() {
    const request = latest.current.request + 1;
    const text = source;
    latest.current = { request, text };
    const ok = await copyText(text);
    if (request !== latest.current.request && !(ok && text === latest.current.text)) return;
    if (ok) {
      if (errorShown.current) {
        toast.dismiss(errorToast.current());
        errorToast.retire(); // programmatic dismiss: sonner 1.x does not call onDismiss
        errorShown.current = false;
      }
      toast.success(t("chat.codeCopied"), {
        id: copiedToast.current(),
        onAutoClose: copiedToast.retire,
        onDismiss: copiedToast.retire,
      });
    } else {
      errorShown.current = true;
      const closed = () => {
        errorToast.retire();
        errorShown.current = false;
      };
      toast.error(t("chat.copyError"), { id: errorToast.current(), onAutoClose: closed, onDismiss: closed });
    }
    if (!mounted.current) return;
    if (timer.current) clearTimeout(timer.current);
    // A failure right after a success must not leave the button saying "Copied".
    setCopied(ok);
    if (ok) timer.current = setTimeout(() => setCopied(false), 1500);
  }
  const frame = "overflow-x-auto rounded-md border border-border/60 bg-background/60 p-2 text-xs";
  // A blank block has nothing to copy, and a "copied!" for it would be a small lie. Blank means
  // ASCII whitespace ONLY: any other invisible character (NBSP, narrow NBSP, ideographic space, BOM...)
  // may be exactly what the block exists to hand you, and you cannot select it by hand.
  if (/^[ \t\n\r\f\v]*$/.test(source)) return <pre className={frame}>{children}</pre>;
  const label = copied ? t("chat.copied") : t("chat.copyCode");
  return (
    <div className="relative">
      {/* `pr-9` keeps the first line out from under the button. */}
      <pre className={cn(frame, "pr-9")}>{children}</pre>
      <button
        type="button"
        onClick={copy}
        aria-label={label}
        title={label}
        className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded border border-border/60 bg-background/80 text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

function AnswerLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className="text-primary underline underline-offset-2">
      {children}
    </a>
  );
}

interface AnswerImageProps {
  image: PanelImage;
  imagePath: string;
  caption?: string;
  fallback: React.ReactNode;
}

function AnswerImage({ image, imagePath, caption, fallback }: AnswerImageProps) {
  const shownAt = React.useContext(AnswerShownAtContext);
  if (shownAt === null) throw new Error("AnswerImage needs the instant its Markdown was shown");
  return (
    <ChatImage
      src={image.canChange ? answerMarkdown.imageUrlReadAt(image.src, shownAt) : image.src}
      imagePath={imagePath}
      displayName={caption || image.displayName}
      fallback={fallback}
    />
  );
}

/**
 * The element map. Headings stay visually modest on purpose — an `#` inside a chat bubble is a
 * section of an answer, not a page title, and rendering it at document scale shouts.
 */
const MD_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>["components"] = {
  h1: ({ children }) => <p className="font-semibold text-sm">{children}</p>,
  h2: ({ children }) => <p className="font-semibold text-sm">{children}</p>,
  h3: ({ children }) => <p className="font-semibold text-[13px]">{children}</p>,
  h4: ({ children }) => <p className="font-semibold text-[13px]">{children}</p>,
  h5: ({ children }) => <p className="font-semibold text-[13px]">{children}</p>,
  h6: ({ children }) => <p className="font-semibold text-[13px]">{children}</p>,
  p: ({ children }) => <p className="break-words">{children}</p>,
  /* A GFM task list is marked by remark-gfm; it drops the bullet (the checkbox IS the marker)
     and the indent that goes with it. */
  ul: ({ className, children }) =>
    className?.includes("contains-task-list") ? (
      <ul className="space-y-1 [&_input]:mr-1.5 [&_input]:align-[-0.1em]">{children}</ul>
    ) : (
      <ul className="ml-4 list-disc space-y-1">{children}</ul>
    ),
  ol: ({ children }) => <ol className="ml-4 list-decimal space-y-1">{children}</ol>,
  li: ({ children }) => <li className="break-words">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="opacity-70">{children}</del>,
  hr: () => <hr className="border-border/60" />,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-border/70 pl-3 text-muted-foreground">{children}</blockquote>
  ),
  /* Wide code scrolls INSIDE its own box: a chat that scrolls sideways as a whole is unreadable on
     the phone this view exists for. `pre` owns the frame so the `code` inside stays unstyled. */
  pre: ({ node, children }) => <CodeBlock source={codeBlockSource(node)}>{children}</CodeBlock>,
  code: ({ className, children, ...rest }) => {
    // A fenced block arrives as <pre><code>; inline code arrives bare. Only the second gets a chip.
    const fenced = typeof className === "string" && className.includes("language-");
    if (fenced) return <code className={cn("font-mono", className)} {...rest}>{children}</code>;
    return (
      <code className="rounded bg-muted/60 px-1 py-0.5 font-mono text-[0.85em]" {...rest}>
        {children}
      </code>
    );
  },
  a: ({ href, children }) => {
    if (!href) return <>{children}</>;
    const image = answerMarkdown.readPanelImage(href);
    return (
      <>
        <AnswerLink href={image ? image.src : href}>{children}</AnswerLink>
        {image ? <AnswerImage key={href} image={image} imagePath={href} fallback={null} /> : null}
      </>
    );
  },
  img: ({ src, alt }) => {
    if (!src) return <>{alt}</>;
    const image = answerMarkdown.readPanelImage(src);
    const link = <AnswerLink href={image ? image.src : src}>{alt || src}</AnswerLink>;
    return image ? <AnswerImage key={src} image={image} imagePath={src} caption={alt} fallback={link} /> : link;
  },
  /* GFM tables. The wrapper is the important part: a table wider than the bubble scrolls on its
     own, instead of stretching the whole transcript sideways on a phone. */
  table: ({ children }) => (
    <div className="-mx-1 overflow-x-auto px-1 py-0.5">
      {/* `w-max` is what makes the scroller do its job: the table takes the width its content
          wants, so a column is never squeezed into a three-line word stack while the row still
          has room to the right. `min-w-full` keeps a narrow table from looking detached. */}
      <table className="w-max min-w-full border-collapse rounded-md border border-border/60 text-xs">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b border-border/60 bg-muted/70">{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  /* Zebra as a tint of the FOREGROUND, not of `muted`: one value that reads the same in both
     themes, instead of a stripe that vanishes into the dark background. */
  tr: ({ children }) => <tr className="border-b border-border/40 last:border-0 even:bg-foreground/[0.045]">{children}</tr>,
  /* `max-w-[42ch]` is the escape hatch for the other extreme — an agent putting a paragraph in a
     cell. Short cells never wrap; a long one wraps instead of scrolling the row off the planet. */
  th: ({ children, style }) => (
    <th style={style} className="max-w-[42ch] px-2.5 py-1.5 text-left align-bottom font-semibold">
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="max-w-[42ch] border-r border-border/25 px-2.5 py-1.5 align-top last:border-r-0">
      {children}
    </td>
  ),
};

const MD_DOCUMENT_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>["components"] = {
  ...MD_COMPONENTS,
  h1: ({ children }) => <h1 className="border-b border-border/60 pb-1.5 pt-4 text-[15px] font-semibold first:pt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="border-b border-border/60 pb-1.5 pt-4 text-[15px] font-semibold first:pt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="pt-3 text-sm font-semibold first:pt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="pt-2 text-[13px] font-semibold first:pt-0">{children}</h4>,
  ul: ({ className, children }) =>
    className?.includes("contains-task-list") ? (
      <ul className="space-y-1.5 rounded-md border border-border/60 bg-muted/30 px-3 py-2.5">{children}</ul>
    ) : (
      <ul className="ml-4 list-disc space-y-1.5 marker:text-muted-foreground">{children}</ul>
    ),
  li: ({ className, children }) => (
    <li className={cn("break-words", className?.includes("task-list-item") && "flex items-start gap-2")}>{children}</li>
  ),
  input: ({ checked }) => {
    const Mark = checked ? CircleCheck : Circle;
    return (
      <span data-testid="markdown-task-mark" data-checked={checked ? "true" : "false"} className="mt-0.5 inline-flex shrink-0">
        <Mark aria-hidden className={cn("h-4 w-4", checked ? "text-emerald-400" : "text-muted-foreground/60")} />
      </span>
    );
  },
};
