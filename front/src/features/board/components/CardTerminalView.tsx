import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  GitMerge,
  Loader2,
  Lock,
  Menu,
  MonitorPlay,
  MoreHorizontal,
  Pause,
  RotateCw,
  Share2,
  TerminalSquare,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { conversationRule } from "@/features/board/rules/conversation.rule";
import { useAuth } from "@/providers/auth";
import { useIsMobile } from "@/lib/useIsMobile";
import { apiErrorMessage } from "@/lib/apiError";
import { UploadStalledError } from "@/features/board/lib/uploadWatchdog";
import { Button } from "@/components/ui/button";
import { BADGE_TEXT } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { XTerminal } from "@/features/board/components/XTerminal";
import { ChatView } from "@/features/board/components/ChatView";
import { SdkChatView } from "@/features/board/components/SdkChatView";
import { CardWaitNotice } from "@/features/board/components/CardWaitNotice.component";
import { ConversationNotices } from "@/features/board/components/ConversationNotices.component";
import { VncPanel } from "@/features/board/components/VncPanel";
import { PreviewChip, PreviewMenu } from "@/features/board/components/PreviewMenu";
import { ShareDialog } from "@/features/board/components/ShareDialog";
import { shareRule } from "@/features/auth/rules/share.rule";
import { TerminalComposer } from "@/features/board/components/TerminalComposer";
import { CardOutbox } from "@/features/board/components/CardOutbox";
import { SdkQueueTray } from "@/features/board/components/SdkQueueTray";
import { CardDefinitionRequests } from "@/features/central/components/CardDefinitionRequests.component";
import { cardDefinitionRequestsKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { PrReviewBlocks } from "@/features/review/components/PrReviewBlock.component";
import { ReviewColumn } from "@/features/board/components/ReviewColumn";
import { ReviewPanel } from "@/features/board/components/ReviewPanel";
import { AnalysisPanel } from "@/features/board/components/AnalysisPanel";
import { cardState, nextPosition, wantsReviewPanel, withoutReviewFlag } from "@/features/board/lib/board";
import { readsPerPr } from "@/features/board/lib/review";
import { findQueuedMergeOrder } from "@/features/review/lib/queuedMergeOrder";
import { CardStateIcon } from "@/features/board/components/CardStateIcon";
import { boardTitle, useDocumentTitle } from "@/features/board/lib/documentTitle";
import type { ConnectionState } from "@/features/board/lib/reconnect";
import { personOrigin, readCardMode, writeCardMode, type CardViewMode } from "@/features/board/lib/chat";
import { dequeue, enqueue, newQueueId, readQueue, writeQueue, type QueuedMessage } from "@/features/board/lib/sdkQueue";
import {
  ACCOUNTS_KEY,
  ACCOUNT_USAGE_KEY,
  CLAUDE_EFFORTS,
  CLAUDE_MODELS,
  DEFAULT_ACCOUNT_SLUG,
  accountInUseSlug,
  UPLOAD_MAX_BYTES,
  accountInUseName,
  accountLabel,
  boardApi,
  cardBrowserKey,
  cardKey,
  cardMessagesKey,
  cardNeedsOpen,
  cardOpensInstantly,
  cardRunnerHint,
  cardSessionKey,
  cardsKey,
  defaultAccountLabelOr,
  effortLabel,
  FEATURES_KEY,
  modelInUse,
  pinnedEffort,
  effortInUse,
  projectAccountSlug,
  whitelistModel,
  type BoardCard,
  type BoardProject,
} from "@/features/board/api";
import { AccountUsageBars, useMinuteTick } from "@/features/board/components/AccountUsageBars";
import { PlanUsageMeter, resetCardPlanUsage, setCardPlanUsage } from "@/features/board/components/PlanUsage";
import { pillPercent } from "@/features/board/lib/usage";
import type { AccountLoan, AccountsUsageResponse, CardColumn, CardSessionInfo } from "@/api/types";
import { accountsApi } from "@/features/accounts/api";
import { AccountLoanNotice } from "@/features/accounts/components/AccountLoanNotice";
import { t as translate, useT } from "@/i18n";

/**
 * Small, quiet pill in the card bar — configuration, not a call to action.
 *
 * These were native `<select>`s. A native menu on macOS opens OVER the control, anchored on the
 * checked row, so clicking a pill at the top of the bar drops a list on top of where you clicked;
 * a menu that opens BELOW the trigger is the whole reason these are Radix menus now.
 */
const PILL =
  "h-6 max-w-[10rem] shrink-0 truncate rounded-full border border-border/60 bg-muted/40 px-2 text-[11px] text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

/**
 * One card's terminal — the middle column of the board screen, between the card list and nothing.
 *
 * The bar above it is three zones of deliberately different weight: IDENTITY on the left (the dot
 * and the editable title, the only thing in prominent type), ACTIONS grouped in the middle, and
 * CONFIGURATION at the far end in the quietest form the page has — pills and a two-pixel dot. That
 * ordering is the whole design: the title is what you are looking at, the model is not.
 *
 * ## Instant open
 *
 * The websocket attaches with `tmux new-session -A`, a complete attach-or-create, so a card whose
 * worktree and session already exist in the runner does not need to wait for anything: the terminal
 * mounts immediately and `POST /open` runs alongside it, purely to refresh the record. Only a card
 * that has NEVER been opened (no `openedAt`, no `preparedAt`) waits — that call may have to clone a
 * whole repository, which is worth a message rather than a blank screen.
 *
 * Whether it is one case or the other is decided from the board's cache when the user arrived from
 * the board, and from a light `GET /api/cards/:id` when they arrived from a link. Never guessed.
 */
export function CardTerminalView({
  project,
  cardId,
  active = true,
  onBack,
  onOpenMenu,
  onClose,
  guest = false,
}: {
  project: BoardProject;
  cardId: string;
  /**
   * Is this the card ON TOP of the deck?
   *
   * Several card views are mounted at once — that is what makes switching cards instant — but only
   * one of them is on screen. Everything that reaches OUT of this component belongs to the visible
   * one alone: the tab title, the phone's scroll lock, the keyboard focus, and the polls that only
   * feed this bar. The websocket is deliberately NOT in that list: keeping the session attached
   * while you are looking at another card is the whole point.
   */
  active?: boolean;
  onBack: () => void;
  /**
   * Opens the navigation drawer. Only rendered on narrow screens, where the card list beside the
   * terminal is hidden and going "back to the board" is otherwise the only way to reach another
   * card — which is a long way round when the whole point is hopping between agents.
   */
  onOpenMenu?: () => void;
  /**
   * This card no longer has a session worth holding open — it was paused from here. The deck drops
   * it, so its socket stops reconnecting into a session that is gone.
   */
  onClose?: () => void;
  guest?: boolean;
}) {
  const t = useT();
  // A member has been given this card to work on, not the install around it: the account pill reads
  // the owner's accounts and plan usage, and switching it is a `PATCH` with `accountSlug` — all
  // three answer 403 to anybody else. So a member gets the MODEL pill and no account pill at all.
  const { isOwner, user } = useAuth();
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const boardKey = cardsKey(project.id);

  // Read-only view of the board cache: the sidebar owns the fetch and the polling.
  const { data: cards } = useQuery({
    queryKey: boardKey,
    queryFn: () => boardApi.listCards(project.id),
    enabled: false,
  });

  // WHICH chat the Chat tab mounts is an INSTALL flag now, not a per-card opt-in: with the global
  // sdkDriver switch on, every card's Chat tab is the native (SDK) chat; off is the classic chat.
  const features = useQuery({ queryKey: FEATURES_KEY, queryFn: boardApi.features, staleTime: 60_000 });

  // Decided ONCE, on mount, before anything can refetch underneath us.
  const [cachedInstant] = React.useState(() =>
    cardOpensInstantly(queryClient.getQueryData<BoardCard[]>(boardKey)?.find((c) => c.id === cardId)),
  );
  /**
   * Whether this open has any work to do — decided from the same snapshot, at the same moment, and
   * never revisited: a card that was live when you opened it does not need the runner touched, and
   * an answer that changed its mind two seconds later would fire the call for nothing. See
   * `cardNeedsOpen`.
   */
  const [cachedNeedsOpen] = React.useState(() =>
    cardNeedsOpen(queryClient.getQueryData<BoardCard[]>(boardKey)?.find((c) => c.id === cardId)),
  );
  const [cacheMiss] = React.useState(
    () => !queryClient.getQueryData<BoardCard[]>(boardKey)?.some((c) => c.id === cardId),
  );

  // Deep link or refresh: read the record itself. This route does NOT touch the runner, so it
  // answers in milliseconds and tells us whether we may attach straight away.
  const { data: fetchedCard, isLoading: fetchingCard } = useQuery({
    queryKey: cardKey(cardId),
    queryFn: () => boardApi.getCard(cardId),
    enabled: cacheMiss,
  });

  const instant = cachedInstant || cardOpensInstantly(fetchedCard);
  const undecided = cacheMiss && fetchingCard;

  const mirror = React.useCallback(
    (updated: BoardCard) => {
      queryClient.setQueryData<BoardCard[]>(boardKey, (prev) =>
        prev ? prev.map((c) => (c.id === updated.id ? updated : c)) : prev,
      );
      queryClient.setQueryData(cardKey(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: boardKey });
    },
    [queryClient, boardKey],
  );

  const openMutation = useMutation({
    mutationFn: () => boardApi.openCard(cardId),
    onSuccess: mirror,
    onError: (error) => {
      // In instant mode the terminal is already on screen, so a failed open is a warning, not a wall.
      if (instant) toast.error(apiErrorMessage(error, translate("cardView.refreshError")));
    },
  });

  /**
   * The open call, made only when it can change something.
   *
   * It used to run on every mount "to refresh the record". That refresh costs a full provisioning
   * script in the runner, serialized per project — so opening four live cards put four scripts in a
   * queue that the ONE card actually being provisioned then had to wait behind. What the record
   * needs is already true for a card that is open and live, and the terminal's own websocket
   * provisions by itself if the session turns out to be gone.
   */
  const needsOpen = cacheMiss ? cardNeedsOpen(fetchedCard) : cachedNeedsOpen;
  const open = openMutation.mutate;
  const asked = React.useRef(false);
  React.useEffect(() => {
    if (asked.current) return;
    // A deep link has to wait for the record before it can tell — `undecided` is that wait.
    if (cacheMiss && fetchingCard) return;
    asked.current = true;
    if (!needsOpen) return;
    open();
  }, [open, needsOpen, cacheMiss, fetchingCard]);

  const card: BoardCard | null =
    cards?.find((c) => c.id === cardId) ?? fetchedCard ?? null;
  const queuedMergeOrder = card ? findQueuedMergeOrder(card) : undefined;

  /**
   * The card was DELETED — from the board, the sidebar, another tab.
   *
   * A pane in the deck outlives the screen that opened it, so it has to notice this itself:
   * otherwise a terminal nobody can see keeps reconnecting to a session that was destroyed with the
   * worktree. Guarded by "we saw it in the list at least once", because a card created a moment ago
   * is legitimately missing from a list that has not refetched yet — closing on that would fight
   * the navigation that just opened it.
   */
  const seenInList = React.useRef(false);
  const goneRef = React.useRef({ onBack, onClose, active });
  goneRef.current = { onBack, onClose, active };
  const present = cards?.some((c) => c.id === cardId);
  React.useEffect(() => {
    if (present === undefined) return;
    if (present) {
      seenInList.current = true;
      return;
    }
    if (!seenInList.current) return;
    if (goneRef.current.active) goneRef.current.onBack();
    goneRef.current.onClose?.();
  }, [present]);

  // Only the visible card names the tab; the panes behind it are not what you are looking at.
  useDocumentTitle(boardTitle(project.name, card?.title), active);

  /* ------------------------------------------------------------- mutations */

  const titleMutation = useMutation({
    mutationFn: (title: string) => boardApi.patchCard(cardId, { title }),
    onSuccess: mirror,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardRenameError"))),
  });

  const pauseMutation = useMutation({
    mutationFn: () => boardApi.pauseCard(cardId),
    onSuccess: (updated) => {
      mirror(updated);
      toast.success(translate("toast.cardPaused"));
      onBack();
      // Pausing ENDS the session in the runner. Staying in the deck would leave a socket retrying
      // against nothing, so the pane goes with it.
      onClose?.();
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardPauseError"))),
  });

  const moveMutation = useMutation({
    mutationFn: (patch: { column: CardColumn; position: number }) => boardApi.patchCard(cardId, patch),
    onSuccess: mirror,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardMoveError"))),
  });

  const [reconnectNonce, setReconnectNonce] = React.useState(0);
  const restartMutation = useMutation({
    mutationFn: () => boardApi.restartCard(cardId),
    onSuccess: (updated) => {
      mirror(updated);
      // Only bump AFTER the server confirms, so the reattach cannot race the session being killed.
      setReconnectNonce((n) => n + 1);
      toast.success(translate("cardView.restarting"));
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("cardView.restartError"))),
  });

  /**
   * The account, the model and the intelligence all reach Claude only when the process STARTS, so the
   * server restarts a live session for the switch to be real — or flags it, when Claude is mid-task —
   * and the message follows what it actually did. The pill shows what is in USE, so the session the
   * switch just changed is read again.
   */
  function applySessionSwitch(
    { card: updated, session: change }: Awaited<ReturnType<typeof boardApi.patchCardSession>>,
    toastKey: { switched: string; pending: string; live?: string },
    vars?: { label: string },
  ) {
    mirror(updated);
    void queryClient.invalidateQueries({ queryKey: cardSessionKey(updated.id) });
    if (change === "restarted") setReconnectNonce((n) => n + 1);
    const key = change === "pending" ? toastKey.pending : change === "live" && toastKey.live ? toastKey.live : toastKey.switched;
    toast.success(translate(key, vars));
  }

  const accountLoan = card?.accountLoan;
  const accountReturnMutation = useMutation<Awaited<ReturnType<typeof accountsApi.returnCardAccount>>, Error, AccountLoan>({
    mutationFn: () => accountsApi.returnCardAccount(cardId),
    onSuccess: (result, loan) => {
      resetCardPlanUsage(queryClient, cardId);
      applySessionSwitch(result, { switched: "accounts.loan.returned", pending: "accounts.loan.returnPending" }, { label: loan.originalEffectiveAccount });
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("accounts.loan.returnError"))),
  });

  const accountMutation = useMutation({
    mutationFn: (accountSlug: string | null) => boardApi.patchCardSession(cardId, { accountSlug }),
    onMutate: (accountSlug) => {
      const slug = accountInUseSlug({ accountSlug }, null, projectAccountSlug(project));
      const usage = queryClient.getQueryData<AccountsUsageResponse>(ACCOUNT_USAGE_KEY)?.bySlug[slug];
      if (usage) setCardPlanUsage(queryClient, cardId, { slug, usage });
    },
    onSuccess: (result) => {
      resetCardPlanUsage(queryClient, cardId);
      applySessionSwitch(result, { switched: "cardView.accountSwitched", pending: "cardView.accountSwitchPending" });
    },
    onError: (error) => {
      resetCardPlanUsage(queryClient, cardId);
      toast.error(apiErrorMessage(error, translate("cardView.accountSwitchError")));
    },
  });

  const modelMutation = useMutation({
    mutationFn: (model: string | null) => boardApi.patchCardSession(cardId, { model }),
    onSuccess: (result) => {
      const label =
        CLAUDE_MODELS.find((m) => m.id === result.card.model)?.label ?? translate("cardView.accountDefault");
      applySessionSwitch(result, { switched: "cardView.modelSwitched", pending: "cardView.modelSwitchPending" }, { label });
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("cardView.modelSwitchError"))),
  });

  const effortMutation = useMutation({
    mutationFn: (effort: string | null) => boardApi.patchCardSession(cardId, { effort }),
    onSuccess: (result) => {
      const level = pinnedEffort(result.card);
      const label = level ? effortLabel(level) : translate("cardView.accountDefault");
      // The pill reads the SESSION first, and its last reading is the old level until the refetch
      // lands. A switch to a level is what the server answers from now on (the pin is newer than any
      // reply), so the pill says it at once — the layout follows the click, not the next poll.
      if (level) {
        queryClient.setQueryData<CardSessionInfo>(cardSessionKey(result.card.id), (info) =>
          info ? { ...info, effort: level } : info,
        );
      }
      applySessionSwitch(
        result,
        { switched: "cardView.effortSwitched", pending: "cardView.effortSwitchPending", live: "cardView.effortSwitchedLive" },
        { label },
      );
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("cardView.effortSwitchError"))),
  });

  /**
   * What the session is REALLY running. Polled while the card is open, because the model can change
   * underneath us — the first reply is what reveals it, and `/model` inside the terminal changes it
   * without anything on this screen being touched. A server that does not offer the route yet
   * simply leaves the pills on their fallbacks, so this never retries into a wall.
   */
  const { data: session } = useQuery({
    queryKey: cardSessionKey(cardId),
    queryFn: () => boardApi.cardSessionInfo(cardId),
    // Only while this card is the one on screen: the pills it feeds are in THIS bar, and a deck of
    // six hidden cards each polling every five seconds is traffic nobody can see the result of.
    refetchInterval: active ? 5_000 : false,
    enabled: active,
    retry: false,
  });

  // The install's Claude accounts are the OWNER's: which profile a card runs on, and how much of
  // whose plan is left, is their business and their route (403 for anybody else). A member
  // working on a card they were given simply does not get the account pill, nor its usage reading.
  const { data: accountsData } = useQuery({
    queryKey: ACCOUNTS_KEY, queryFn: boardApi.listAccounts, enabled: isOwner,
  });
  const accounts = accountsData?.accounts ?? [];
  // What the empty option stands for: the project's account if it pins one, otherwise the install's
  // name for the runner's built-in profile.
  const inheritedAccount = projectAccountSlug(project) ?? defaultAccountLabelOr(accountsData?.defaultLabel);

  // The two pills answer "what am I talking to", never "what was typed into this card".
  const model = modelInUse(card, session);
  // Which ROW of the menu the model in use belongs to — by family, so the alias settings.json keeps
  // ("opus") and a dated transcript id both tick the whitelisted row instead of growing a second one.
  const modelRow = whitelistModel(model.id);
  const modelUnlisted = !modelRow;
  // Like the model: the level the session RUNS on (the transcript stamps it on every turn), so an
  // unpinned card still ticks its row instead of leaving the operator guessing.
  const effort = effortInUse(card, session);
  const accountName = accountInUseName(card, session, accounts, inheritedAccount);
  const defaultAccountName = defaultAccountLabelOr(accountsData?.defaultLabel);

  /**
   * PLAN USAGE, polled while a card is open. This is the number that decides whether opening a card
   * on this account is a good idea, and the owner hit a limit precisely because it lived nowhere.
   * 60s, matching the server's cache: the usage endpoint throttles by caller, so a tighter poll
   * would only earn a back-off.
   */
  const { data: usageData } = useQuery({
    queryKey: ACCOUNT_USAGE_KEY,
    queryFn: boardApi.accountsUsage,
    enabled: Boolean(card) && active && isOwner,
    refetchInterval: 60_000,
    staleTime: 55_000,
    retry: false,
  });
  const usageBySlug = usageData?.bySlug ?? {};
  const inUseSlug = accountInUseSlug(card, session, projectAccountSlug(project));
  const inUseUsage = usageBySlug[inUseSlug];
  const usagePercent = pillPercent(inUseUsage);
  const now = useMinuteTick();

  const menuPercent = (slug: string) => pillPercent(usageBySlug[slug]);

  /* ------------------------------------------------------------------ state */

  const [editingTitle, setEditingTitle] = React.useState<string | null>(null);
  const [shellOpen, setShellOpen] = React.useState(false);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [browserOpen, setBrowserOpen] = React.useState(false);
  /**
   * The PR review's panel — a column to the right, like the browser's. Asked for by clicking the
   * block of a PR under review, or by a link carrying `?review=1` (the sidebar's PR line).
   */
  const [reviewOpen, setReviewOpen] = React.useState(false);
  /**
   * WHICH PR's review the panel shows, on a card that reads one per PR (`readsPerPr`): the line that
   * was clicked. Undefined = the card's review, as on every other card.
   */
  const [reviewPr, setReviewPr] = React.useState<number | undefined>(undefined);
  const openReview = React.useCallback((prNumber?: number) => {
    // Only a real number: anything else (a click event handed over by mistake) is "the card's review".
    setReviewPr(typeof prNumber === "number" ? prNumber : undefined);
    setReviewOpen(true);
  }, []);
  // The link's request is read ONCE: the panel opens and the flag leaves the URL, so closing it by
  // hand sticks. Only the card the URL names answers — the deck keeps the others mounted behind.
  const [searchParams, setSearchParams] = useSearchParams();
  const reviewRequested = wantsReviewPanel(searchParams, cardId);
  React.useEffect(() => {
    if (!reviewRequested) return;
    // The link names the card, not a PR: on a card with one review per PR, the most recent one.
    setReviewPr(card && readsPerPr(card) ? card.review?.prNumber : undefined);
    setReviewOpen(true);
    setSearchParams((current) => withoutReviewFlag(current), { replace: true });
    // `card` is read at that moment only: the flag is taken once, and its later polls must not re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewRequested, setSearchParams]);
  /**
   * The PRs the card delivered, one line each, ALWAYS right above the composer: in the terminal that
   * is this file's own composer; in the chat the composer lives inside the chat view, which takes
   * these as its `footer`. Null for a card that never opened a PR.
   */
  const prBlocks = card ? <PrReviewBlocks card={card} onOpenPanel={openReview} active={active} /> : null;
  const analysisCard = card?.pushBranch !== undefined;
  const [connection, setConnection] = React.useState<ConnectionState>("connecting");

  /**
   * TERMINAL or CHAT — the same session, rendered two ways, and the choice is the person's on every
   * screen rather than something guessed from the width. It is remembered per card and per device
   * (see `lib/chat.ts`): a phone can live in chat while the desktop stays on the terminal.
   *
   * Switching to chat UNMOUNTS the terminal, which closes its websocket. That is the point: an idle
   * TUI still repaints, and a card left in chat stops paying for frames nobody is reading.
   */
  const [mode, setMode] = React.useState<CardViewMode>(() => readCardMode(cardId));
  React.useEffect(() => setMode(readCardMode(cardId)), [cardId]);
  const switchMode = React.useCallback(
    (next: CardViewMode) => {
      setMode(next);
      writeCardMode(cardId, next);
      // The indicator belongs to whichever socket is mounted; the new one has not connected yet.
      setConnection("connecting");
    },
    [cardId],
  );

  const state = card ? cardState(card) : null;
  /**
   * Is the agent's turn running? The card record answers on a desktop, where the sidebar polls the
   * board; on a phone the sidebar is not mounted, so the session poll (every 5s, already running
   * for the pills) is what keeps this true.
   */
  const working = session?.situation === "working" || card?.status === "working";
  // Claude EXITED and left a bare shell (server probed the tree). The card still looks "open", so
  // without this it is a mute terminal that silently queues whatever you type — J. The banner turns
  // that into "Claude parou — Reiniciar".
  //
  // Only where the bare shell is the thing being TYPED INTO, though (production, 2026-10-02): the
  // native chat talks to a driver that is a child of the back, not to this pane, and its next
  // message spawns one and resumes the same conversation. On that screen the banner was a false
  // alarm hanging over a session that was answering normally — so in the native chat it is not
  // drawn. The Terminal tab (and the classic chat, which really does type into the pane) keeps it.
  const typesIntoThePane = mode === "terminal" || !features.data?.sdkChat;
  const stopped = session?.situation === "stopped" && typesIntoThePane;
  const hasLiveSession = Boolean(card?.openedAt && !card.pausedAt);
  const canFinish = Boolean(card && card.column !== "done");
  const showTerminal = instant || openMutation.isSuccess;

  /**
   * Is this card's browser up in the runner, and is something clicking in it RIGHT NOW? The server
   * answers from memory, so this is cheap to poll — and it is the only thing that puts an agent's
   * browser session on this bar: the agent drives that Chromium over CDP, which moves nothing at
   * all on this screen.
   */
  const { data: browserStatus } = useQuery({
    queryKey: cardBrowserKey(cardId),
    queryFn: () => boardApi.cardBrowserStatus(cardId),
    refetchInterval: active && showTerminal ? 3_000 : false,
    enabled: active && showTerminal,
    retry: false,
  });
  const browserLive = Boolean(browserStatus?.live);
  const browserBusy = Boolean(browserStatus?.busy);
  // Who is clicking in there changes what the chip MEANS: the same blinking dot is "the agent is
  // working" or "you have the wheel", and saying the wrong one is worse than saying nothing.
  const browserTitle = !browserLive
    ? t("cardView.browserHint")
    : browserStatus?.control === "human"
      ? t("cardView.browserHeld", { name: browserStatus.controlBy ?? "" })
      : browserBusy
        ? t("cardView.paneBusy", { label: t("cardView.browser").toLowerCase() })
        : t("cardView.browserLiveHint");

  /**
   * A browser is up on this card and its pane is closed — open it, because "the agent went off
   * browsing" is the one thing you cannot follow from the terminal.
   *
   * It never steals a screen: it only ever opens a pane INSIDE the card you are already reading
   * (`active`), never on a background tab, and never on a phone, where the pane IS the screen.
   * Everywhere it holds back, the lit chip in the bar is what tells you — so nothing is lost, it
   * just waits for you. And once you close the pane by hand it stays closed until that browser is
   * really gone: an auto-open that argues with the person is worse than no auto-open.
   */
  const autoOpenSuppressed = React.useRef(false);
  React.useEffect(() => {
    if (!browserLive) {
      autoOpenSuppressed.current = false;
      return;
    }
    if (browserOpen || autoOpenSuppressed.current || isMobile || !active) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    setBrowserOpen(true);
  }, [browserLive, browserOpen, isMobile, active]);

  /** Closing the pane also kills the browser (VncPanel) — and disarms the auto-open until it is. */
  const closeBrowserPane = React.useCallback(() => {
    autoOpenSuppressed.current = true;
    setBrowserOpen(false);
  }, []);
  const toggleBrowserPane = React.useCallback(() => {
    if (browserOpen) closeBrowserPane();
    else setBrowserOpen(true);
  }, [browserOpen, closeBrowserPane]);

  /**
   * Changing the account, the model or the intelligence ends the session server-side (applySessionChange); changing
   * this key makes the terminal drop and reattach, which recreates it with the new environment in
   * the SAME conversation. The nonce covers the rest: an explicit restart, and a switch on a card
   * whose pin already had that value in the key.
   */
  const reconnectKey =
    `${card?.accountSlug ?? "-"}:${card?.model ?? "-"}:${card?.effort ?? "-"}` +
    (reconnectNonce ? `:r${reconnectNonce}` : "");

  function saveTitle() {
    if (editingTitle === null) return;
    const next = editingTitle.trim();
    setEditingTitle(null);
    if (!next || !card || next === card.title) return;
    titleMutation.mutate(next);
  }

  function finish(target: BoardCard) {
    const previous = { column: target.column, position: target.position ?? 0 };
    moveMutation.mutate({ column: "done", position: nextPosition(cards ?? [], "done") });
    toast.success(translate("toast.cardFinishedShort", { title: target.title }), {
      action: { label: translate("common.undo"), onClick: () => moveMutation.mutate(previous) },
    });
    onBack();
  }

  function askRestart() {
    if (
      card?.status === "working" &&
      !window.confirm(translate("confirm.restartWorkingAgent"))
    ) {
      return;
    }
    restartMutation.mutate();
  }

  /**
   * Uploads an image so the agent can read it, and answers with its path inside the runner — the
   * only form Claude can open, since uploads land outside the card's worktree.
   *
   * `progress` decides whether the WAIT is announced, and that is the whole difference between the
   * two call sites: the composer already draws a spinner over the thumbnail it just showed you, so
   * a toast there is a second notification for one event. A drop on the raw terminal has no such
   * picture, and needs the toast. A failure always speaks.
   */
  const uploadFileWith = React.useCallback(
    async (file: File, progress: boolean): Promise<string | null> => {
      if (file.size > UPLOAD_MAX_BYTES) {
        toast.error(translate("cardView.fileTooBig"));
        return null;
      }
      const pending = progress ? toast.loading(translate("cardView.uploadingFile")) : null;
      try {
        const { path } = await boardApi.uploadCardFile(cardId, file);
        return path;
      } catch (error) {
        toast.error(
          error instanceof UploadStalledError
            ? translate("cardView.uploadStalled")
            : apiErrorMessage(error, translate("cardView.uploadError")),
        );
        return null;
      } finally {
        if (pending !== null) toast.dismiss(pending);
      }
    },
    [cardId],
  );

  /** Dropped on the terminal: the path is typed at the prompt, and the wait gets a toast. */
  const uploadFile = React.useCallback(
    (file: File) => uploadFileWith(file, true),
    [uploadFileWith],
  );

  /** Pasted into the composer: the thumbnail and its spinner are the whole story already. */
  const uploadAttachment = React.useCallback(
    (file: File) => uploadFileWith(file, false),
    [uploadFileWith],
  );

  /**
   * ENTER in the composer. The message does NOT go down the websocket any more: it is handed to the
   * card's outbox on the server, which delivers it to a RUNNING Claude or holds it until there is
   * one. A terminal socket types into whatever the pane happens to be — including the bare shell a
   * card falls back to when Claude exits, where the message is executed and lost.
   *
   * Throwing matters: the composer keeps the text in the field when this rejects.
   */
  const sendMessage = React.useCallback(
    async (text: string) => {
      try {
        const sent = await boardApi.sendCardMessage(cardId, text);
        queryClient.setQueryData(cardMessagesKey(cardId), {
          pending: sent.pending,
          agent: sent.agent,
        });
      } catch (error) {
        toast.error(apiErrorMessage(error, translate("outbox.sendError")));
        throw error;
      }
    },
    [cardId, queryClient],
  );

  /**
   * The "Preparando…" of a card that will open in the NATIVE CHAT. There, the one talking to Claude is
   * the SDK driver, a child of the back — not the tmux pane. The server's outbox delivers by TYPING into
   * tmux, and the message landed in the terminal's Claude, a session the native chat does not show: the
   * card opened and it was gone (production, 2026-11-10). Here it waits in the chat's own queue
   * (lib/sdkQueue.ts, in localStorage), which the chat reads on mount and delivers when it is ready.
   *
   * Without the installation's flag yet (cold cache) nothing is chosen in the dark: Enter fails and the
   * text stays in the field.
   */
  const nativeChatPending = mode === "chat" && features.data?.sdkChat !== false;
  const [chatQueue, setChatQueue] = React.useState<QueuedMessage[]>(() => readQueue(cardId));
  // Another card's queue is re-read during the render that switches to it, not in an effect after it.
  const [chatQueueCardId, setChatQueueCardId] = React.useState(cardId);
  if (chatQueueCardId !== cardId) {
    setChatQueueCardId(cardId);
    setChatQueue(readQueue(cardId));
  }
  const queueForNativeChat = React.useCallback(
    async (text: string) => {
      if (features.data === undefined) {
        toast.error(translate("outbox.sendError"));
        throw new Error(translate("outbox.sendError"));
      }
      const body = text.trim();
      if (!body) return;
      const next = enqueue(readQueue(cardId), {
        id: newQueueId(),
        text: body,
        at: Date.now(),
        ...(user ? { from: personOrigin(user) } : {}),
      });
      writeQueue(cardId, next);
      setChatQueue(next);
    },
    [cardId, features.data, user],
  );
  const removeFromChatQueue = React.useCallback(
    (id: string) => {
      const next = dequeue(readQueue(cardId), id);
      writeQueue(cardId, next);
      setChatQueue(next);
    },
    [cardId],
  );

  /**
   * A phone opens this screen as a FIXED page: the document must not scroll, because the thing that
   * should scroll is the terminal's own viewport, and a scrollable document steals the touch. The
   * class goes on `<html>` while the card is open and comes off when it closes or the window grows.
   */
  React.useEffect(() => {
    if (!active || !isMobile || typeof document === "undefined") return;
    const root = document.documentElement;
    root.classList.add("card-view-locked");
    return () => root.classList.remove("card-view-locked");
  }, [active, isMobile]);

  /**
   * The TERMINAL toggle. The chat is THE view of a card (and the native chat its default since
   * 2026-08-31); the raw TUI is a utility you reach for when Claude parks on a raw screen —
   * menus, /login, a permission dialog. So the old "Terminal | Chat" pair of labelled buttons
   * became ONE quiet icon: pressed = the raw terminal is on screen, pressing again returns to the
   * chat. No text, a "Terminal" tooltip, the same on a phone and on a desktop — and still never
   * behind the `⋯`, because it is what you reach for precisely when things misbehave. A device
   * that was left on the terminal reopens on it (the per-card memory in `readCardMode` stands);
   * everything else opens on the chat.
   */
  const viewSwitch = (
    <button
      type="button"
      data-testid="card-view-terminal"
      aria-pressed={mode === "terminal"}
      aria-label={t("cardView.viewTerminal")}
      title={t("cardView.viewTerminal")}
      onClick={() => switchMode(mode === "terminal" ? "chat" : "terminal")}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md border border-border/50 bg-card/40 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        isMobile ? "h-9 w-9" : "h-7 w-7",
        mode === "terminal" ? "text-primary" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <TerminalSquare className="h-4 w-4" />
    </button>
  );

  /** The model rows, shared by the desktop pill and the phone's overflow menu. */
  const modelItems = (
    <>
                {/* The FIXED list, always in the same order with the same labels. The trigger is
                    where "what am I talking to" is answered; a menu whose rows are recomputed from
                    the live session shuffles its own labels while you read it. */}
                {CLAUDE_MODELS.map((m) => (
                  <DropdownMenuCheckboxItem
                    key={m.id}
                    checked={modelRow?.id === m.id}
                    onSelect={() => modelMutation.mutate(m.id)}
                  >
                    {m.label}
                  </DropdownMenuCheckboxItem>
                ))}
                {/* A model the whitelist has never heard of — the transcript is still the truth. */}
                {modelUnlisted ? (
                  <DropdownMenuCheckboxItem checked onSelect={() => modelMutation.mutate(model.id)}>
                    {model.label}
                  </DropdownMenuCheckboxItem>
                ) : null}
                <DropdownMenuSeparator />
                {/* The only row that is not a model, and the only one that is an ACTION rather than
                    a state: it clears the card's pin and lets the account decide again. A check
                    here would compete with the one marking the model actually in use. */}
                <DropdownMenuItem onSelect={() => modelMutation.mutate(null)}>
                  {t("cardView.useAccountDefault")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t("cardView.effortSection")}</DropdownMenuLabel>
                {CLAUDE_EFFORTS.map((level) => (
                  <DropdownMenuCheckboxItem
                    key={level}
                    checked={effort === level}
                    onSelect={() => effortMutation.mutate(level)}
                  >
                    {effortLabel(level)}
                  </DropdownMenuCheckboxItem>
                ))}
                <DropdownMenuItem onSelect={() => effortMutation.mutate(null)}>
                  {t("cardView.useAccountDefaultEffort")}
                </DropdownMenuItem>
    </>
  );

  /** The account rows, likewise shared. */
  const accountItems = (
    <>
                {/* EXPLICIT rows, one per account, each under its OWN name — the bug this replaces
                    labelled the first row with whatever account was IN USE, so picking "tech" made
                    the menu show "default" and picking default renamed it to "tech". The built-in
                    profile is first, under the install's name for it; choosing it clears the pin.
                    The check follows the EFFECTIVE account (card → project → built-in), which is
                    the one the session is really signed in to. */}
                <DropdownMenuCheckboxItem
                  checked={inUseSlug === DEFAULT_ACCOUNT_SLUG}
                  onSelect={() => accountMutation.mutate(null)}
                >
                  <span className="truncate">{defaultAccountName}</span>
                  {menuPercent(DEFAULT_ACCOUNT_SLUG) ? (
                    <span className="ml-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {menuPercent(DEFAULT_ACCOUNT_SLUG)}
                    </span>
                  ) : null}
                </DropdownMenuCheckboxItem>
                {accounts.map((a) => (
                  <DropdownMenuCheckboxItem
                    key={a.slug}
                    checked={inUseSlug === a.slug}
                    onSelect={() => accountMutation.mutate(a.slug)}
                  >
                    <span className="truncate">{accountLabel(a)}</span>
                    {menuPercent(a.slug) ? (
                      <span className="ml-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {menuPercent(a.slug)}
                      </span>
                    ) : null}
                  </DropdownMenuCheckboxItem>
                ))}
    </>
  );

  /**
   * IDENTITY: back, the menu handle, the state icon, the title, the project. What this screen IS.
   *
   * The back arrow is the first thing in the bar on EVERY width. On a phone the only other way out
   * was opening the drawer and tapping the card you are already looking at; on a desktop the board
   * is beside you, but an arrow where every other app puts one costs nothing and the Escape
   * shortcut is unchanged.
   */
  const canShare = !guest && card !== null && shareRule.canShareCard(card, user, isOwner);
  const identity = (
    <>
      {guest ? null : <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            data-testid="card-back"
            className="h-9 w-9 shrink-0 text-muted-foreground md:h-7 md:w-7"
            aria-label={t("cardView.back")}
            onClick={onBack}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("cardView.back")}</TooltipContent>
      </Tooltip>}
      {onOpenMenu ? (
        <Button
          variant="ghost"
          size="icon"
          className="h-9 w-9 shrink-0 text-muted-foreground md:h-7 md:w-7 lg:hidden"
          aria-label={t("cardView.openCardList")}
          onClick={onOpenMenu}
        >
          <Menu className="h-4 w-4" />
        </Button>
      ) : null}
          {state ? <CardStateIcon state={state} announce className="h-3.5 w-3.5" /> : null}
          {editingTitle !== null ? (
            <input
              aria-label={t("cardView.cardTitle")}
              autoFocus
              // Select-all on focus: renaming almost always means replacing, and having to clear the
              // old title first is a keystroke tax on the common case.
              onFocus={(e) => e.currentTarget.select()}
              value={editingTitle}
              onChange={(e) => setEditingTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveTitle();
                else if (e.key === "Escape") setEditingTitle(null);
              }}
              onBlur={saveTitle}
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-base font-semibold focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          ) : (
            <button
              type="button"
              title={
                card ? `${t("cardView.clickToRename")}\n${cardRunnerHint(card)}` : t("cardView.clickToRename")
              }
              disabled={!card}
              onClick={() => card && setEditingTitle(card.title)}
              className="min-w-0 truncate rounded px-1 text-left hover:bg-card/60 disabled:cursor-default disabled:hover:bg-transparent"
            >
              <h2 className="truncate text-base font-semibold tracking-tight">
                {card?.title ?? t("cardView.opening")}
              </h2>
            </button>
          )}
          {queuedMergeOrder ? (
            <span
              title={t("card.mergeQueued", { target: queuedMergeOrder.target })}
              className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs", BADGE_TEXT.info)}
            >
              <GitMerge aria-hidden className="h-3.5 w-3.5" />
              {t("card.mergeQueuedShort")}
            </span>
          ) : null}
          {card && conversationRule.isRestartPending(card) ? (
            <span title={t("card.updatingWhenFinishesHint")} className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
              {t("card.updatingWhenFinishes")}
            </span>
          ) : null}
          {card?.idleCleanup === "dependencies_removed" ? (
            <span title={t("card.dependenciesRemovedHint")} className="min-w-0 truncate text-xs text-muted-foreground">
              {t("card.dependenciesRemoved")}
            </span>
          ) : null}
          {card?.locked ? (
            <span
              data-testid="card-locked-base"
              title={t("card.lockedTo", { branch: card.base ?? "" })}
              className={cn("inline-flex min-w-0 shrink-0 items-center gap-1 text-xs", BADGE_TEXT.warn)}
            >
              <Lock aria-hidden className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate font-mono">{card.base}</span>
            </span>
          ) : null}
          <span className="hidden min-w-0 truncate text-xs text-muted-foreground/80 md:inline md:shrink-0">
        · {project.name}
      </span>
    </>
  );

  /**
   * ACTIONS and CONFIGURATION: what you can DO to this card, then what it is talking to.
   *
   * One row on a desktop, and on a phone the second row — a strip that scrolls sideways. Nothing
   * wraps and nothing is absolutely positioned, which is the whole fix: the old single row put
   * Pause, Board, Restart and the project name on top of each other at 390px.
   */
  const actions = (
    <>
        {viewSwitch}
        {hasLiveSession || canFinish ? (
          <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-border/50 bg-card/40 p-0.5">
            {hasLiveSession ? (
              <BarAction
                label={t("cardView.pause")}
                hint={t("cardView.pauseHint")}
                busy={pauseMutation.isPending}
                icon={<Pause className="mr-1 h-3.5 w-3.5" />}
                onClick={() => pauseMutation.mutate()}
              />
            ) : null}
            {hasLiveSession ? (
              <BarAction
                label={t("cardView.restart")}
                hint={t("cardView.restartHint")}
                busy={restartMutation.isPending}
                icon={<RotateCw className="mr-1 h-3.5 w-3.5" />}
                onClick={askRestart}
              />
            ) : null}
            {canFinish ? (
              <BarAction
                label={t("cardView.done")}
                hint={t("cardView.doneHint")}
                busy={moveMutation.isPending}
                icon={<Check className="mr-1 h-3.5 w-3.5" />}
                onClick={() => card && finish(card)}
              />
            ) : null}
          </div>
        ) : null}

        <div className="flex shrink-0 items-center gap-1.5">
          {/* The two extra panes of THIS card. They were a footer row; a footer row costs a line of
              terminal, and these are configuration-weight controls that belong beside the pills. */}
          {canShare ? (
            <PaneToggle
              label={t("cardView.share")}
              open={shareOpen}
              disabled={false}
              icon={<Share2 className="h-3.5 w-3.5" />}
              onClick={() => setShareOpen(true)}
              hint={t("cardView.shareHint")}
            />
          ) : null}
          <PreviewChip cardId={cardId} previews={card?.previews} />
          {guest ? null : <PreviewMenu cardId={cardId} disabled={!showTerminal} previews={card?.previews} />}
          <PaneToggle
            label={t("cardView.browser")}
            open={browserOpen}
            live={browserLive}
            busy={browserBusy}
            disabled={!showTerminal}
            icon={<MonitorPlay className="h-3.5 w-3.5" />}
            onClick={toggleBrowserPane}
            hint={browserTitle}
          />
          {guest ? null : (
            <PaneToggle
              label={t("cardView.shell")}
              open={shellOpen}
              disabled={!showTerminal}
              icon={<TerminalSquare className="h-3.5 w-3.5" />}
              onClick={() => setShellOpen((v) => !v)}
            />
          )}
          {card ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("cardView.model")}
                  title={model.title ?? t("cardView.modelInUse")}
                  className={PILL}
                  disabled={modelMutation.isPending || effortMutation.isPending}
                >
                  {model.label}
                  {effort ? <span className="text-muted-foreground"> · {effortLabel(effort)}</span> : null}
                </button>
              </DropdownMenuTrigger>
              {/* Below the trigger, aligned to its right edge — never over the thing you clicked. */}
              <DropdownMenuContent side="bottom" align="end">
                <DropdownMenuLabel>{t("cardView.model")}</DropdownMenuLabel>
                {modelItems}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {/* The account is the OWNER's call (a member's PATCH with `accountSlug` answers 403), so a
              member gets the model pill and nothing here — see the `isOwner` note at the top. */}
          {card && isOwner ? (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t("cardView.claudeAccount")}
                      className={cn(PILL, "inline-flex max-w-[14rem] items-center")}
                      disabled={accountMutation.isPending}
                    >
                      {/* The pill names the account that is SIGNED IN, plus how much of its 5-hour
                          window is gone — the one number that stops a card mid-turn. */}
                      <span className="min-w-0 truncate">{accountName}</span>
                      {usagePercent ? (
                        <span className="ml-1 shrink-0 whitespace-nowrap font-mono tabular-nums opacity-70">· {usagePercent}</span>
                      ) : null}
                    </button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[15rem] space-y-1.5">
                  <p className="text-[11px] font-medium">{t("usage.title", { name: accountName })}</p>
                  <AccountUsageBars slug={inUseSlug} usage={inUseUsage} now={now} />
                  <p className="text-[10px] text-muted-foreground">{t("cardView.switchAccountHint")}</p>
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent side="bottom" align="end">
                {accountItems}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {/* The MEMBER does not switch the account (it is the owner's), but needs to know which account the
              card runs on: the same pill, read-only. */}
          {card && !isOwner ? (
            <span data-testid="card-account-readonly" title={t("plan.accountReadOnly")} className={cn(PILL, "inline-flex items-center hover:border-border/60 hover:text-muted-foreground")}>
              <span className="sr-only">{t("plan.account")}: </span>
              {accountName}
            </span>
          ) : null}
          {/* How much of this account's plan is already used — for everyone who works on the card. */}
          {card ? <PlanUsageMeter cardId={cardId} accountName={accountName} active={active} isOwner={isOwner} /> : null}
          {showTerminal ? <ConnectionIndicator state={connection} /> : null}
        </div>
    </>
  );

  /**
   * The PHONE's second row.
   *
   * The first attempt was the desktop's controls in a strip that scrolled sideways, and the owner's
   * verdict was the right one: a row you have to scroll to find a button in is not simpler than a
   * row that overlaps, it is just quieter about it. So the three things you actually press mid-task
   * — pause, restart, done — are icons at full size, and everything that is CONFIGURATION goes
   * behind one `⋯`. Nothing scrolls, nothing wraps, nothing is hidden off the edge.
   */
  const mobileActions = (
    <div data-testid="card-bar-actions" className="flex min-w-0 items-center gap-1.5">
      {viewSwitch}
      {hasLiveSession ? (
        <IconAction
          label={t("cardView.pause")}
          hint={t("cardView.pauseHint")}
          busy={pauseMutation.isPending}
          icon={<Pause className="h-4 w-4" />}
          onClick={() => pauseMutation.mutate()}
        />
      ) : null}
      {hasLiveSession ? (
        <IconAction
          label={t("cardView.restart")}
          hint={t("cardView.restartHint")}
          busy={restartMutation.isPending}
          icon={<RotateCw className="h-4 w-4" />}
          onClick={askRestart}
        />
      ) : null}
      {canFinish ? (
        <IconAction
          label={t("cardView.done")}
          hint={t("cardView.doneHint")}
          busy={moveMutation.isPending}
          icon={<Check className="h-4 w-4" />}
          onClick={() => card && finish(card)}
        />
      ) : null}

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {card ? <PlanUsageMeter cardId={cardId} accountName={accountName} active={active} isOwner={isOwner} className="h-9 rounded-md" /> : null}
        {showTerminal ? <ConnectionIndicator state={connection} /> : null}
        {canShare ? (
          <IconAction
            label={t("cardView.share")}
            hint={t("cardView.shareHint")}
            busy={false}
            icon={<Share2 className="h-4 w-4" />}
            onClick={() => setShareOpen(true)}
          />
        ) : null}
        {guest ? null : <PreviewMenu cardId={cardId} compact disabled={!showTerminal} previews={card?.previews} />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              data-testid="card-bar-more"
              aria-label={t("cardView.more")}
              title={t("cardView.more")}
              className="h-9 w-9 shrink-0 rounded-md border border-border/50 bg-card/40 text-muted-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end" className="max-h-[70vh] overflow-y-auto">
            <DropdownMenuCheckboxItem
              checked={browserOpen}
              disabled={!showTerminal}
              onSelect={toggleBrowserPane}
            >
              {t("cardView.browser")}
              {browserLive ? <ActivityDot busy={browserBusy} /> : null}
            </DropdownMenuCheckboxItem>
            {guest ? null : (
              <DropdownMenuCheckboxItem
                checked={shellOpen}
                disabled={!showTerminal}
                onSelect={() => setShellOpen((v) => !v)}
              >
                {t("cardView.shell")}
              </DropdownMenuCheckboxItem>
            )}
            {card ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t("cardView.model")}</DropdownMenuLabel>
                {modelItems}
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t("cardView.claudeAccount")}</DropdownMenuLabel>
                {isOwner ? accountItems : (
                  <DropdownMenuItem disabled data-testid="card-account-readonly-item">{accountName}</DropdownMenuItem>
                )}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );

  // A phone with the review or the browser open: that pane takes the card and the chat sits under
  // it, invisible. Whatever had the keyboard in there lets go, so typing never lands in a pane
  // nobody can see.
  const mainCovered = isMobile && (browserOpen || reviewOpen);
  const mainPaneRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    const el = mainPaneRef.current;
    if (!mainCovered || !el) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && el.contains(focused)) focused.blur();
  }, [mainCovered]);

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {/* The card bar. One row from `md` up; two rows on a phone, where one row overlapped itself. */}
      {isMobile ? (
        <div
          data-testid="card-bar"
          className="flex min-w-0 shrink-0 flex-col gap-1.5 border-b border-border/60 pb-1.5"
        >
          <div data-testid="card-bar-identity" className="flex min-w-0 items-center gap-2">
            {identity}
          </div>
          {mobileActions}
        </div>
      ) : (
        <div
          data-testid="card-bar"
          className="flex min-h-[2.25rem] min-w-0 shrink-0 items-center gap-3 border-b border-border/60 pb-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">{identity}</div>
          {actions}
        </div>
      )}

      {/* Claude exited to a bare shell — say so loudly, above whichever pane is on screen, and offer
          the one thing that helps: restart, which resumes the SAME conversation (`claude -c`). */}
      {stopped ? (
        <div
          data-testid="claude-stopped-banner"
          role="status"
          className="mt-1.5 flex shrink-0 items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <span className="font-medium">{t("cardView.claudeStopped")}</span>
            <span className="ml-1 opacity-80">{t("cardView.claudeStoppedHint")}</span>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 gap-1.5 border-amber-500/50 hover:bg-amber-500/20"
            disabled={restartMutation.isPending}
            onClick={() => restartMutation.mutate()}
          >
            {restartMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCw className="h-3.5 w-3.5" />
            )}
            {t("cardView.restart")}
          </Button>
        </div>
      ) : null}

      {/* Body */}
      {!instant && openMutation.isError ? (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-2">
            <p>{apiErrorMessage(openMutation.error, t("cardView.prepareError"))}</p>
            <Button size="sm" variant="outline" onClick={() => openMutation.mutate()}>
              {t("common.tryAgain")}
            </Button>
          </div>
        </div>
      ) : undecided ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("cardView.loadingCard")}
        </div>
      ) : !showTerminal ? (
        // A card that is still cloning has no terminal to type into — but it is EXACTLY the moment
        // someone wants to say what the card is for. The composer is here, and what it sends goes
        // to the outbox: queued now, delivered the instant Claude is up. The wait costs nothing.
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> {t("cardView.preparing")}
            </div>
            <p className="max-w-md text-center text-xs opacity-70">
              {t("cardView.firstCardNote")}
            </p>
          </div>
          {nativeChatPending ? (
            chatQueue.length > 0 ? <SdkQueueTray queue={chatQueue} onRemove={removeFromChatQueue} /> : null
          ) : (
            <CardOutbox cardId={cardId} />
          )}
          <TerminalComposer
            className="mt-1.5"
            cardId={cardId}
            active={active}
            onSend={nativeChatPending ? queueForNativeChat : sendMessage}
            onUploadImage={uploadAttachment}
          />
        </div>
      ) : (
        // Terminal LEFT, browser RIGHT, half each. Chromium is landscape and a browser stacked under
        // a terminal wastes the width; on a narrow screen the two stack instead.
        //
        // On a PHONE they do not stack: two panes in one screen height left the chat a strip and
        // the review's conversation a sliver. The open pane takes the whole card and its own X
        // brings the chat back. The chat is only covered, never unmounted — its socket, draft and
        // scroll are exactly where they were — and covered the way the deck hides its panes:
        // `visibility` over the same box, never `display: none`, or the terminal's fit would
        // measure zero and shrink the agent's pty to a sliver (TerminalDeck, note 1).
        <div
          data-testid="card-workarea"
          className={cn("relative flex min-h-0 flex-1 flex-col", (browserOpen || reviewOpen) && "lg:flex-row lg:gap-2")}
        >
          <div
            ref={mainPaneRef}
            data-testid="card-main-pane"
            aria-hidden={mainCovered || undefined}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col",
              mainCovered && "pointer-events-none invisible absolute inset-0",
            )}
          >
            {card ? (
              <ConversationNotices card={card} doneRetentionDays={features.data?.doneRetentionDays} onOpenReview={openReview} />
            ) : null}
            {card?.waitingFor ? <CardWaitNotice card={card} wait={card.waitingFor} /> : null}
            {mode === "chat" && features.data === undefined ? (
              /* The install flag is not here yet (cold cache). WHICH chat this install uses is that
                 flag, so guessing would mount the WRONG view: the legacy chat flashed in, took the
                 first message down the tmux path, and the person read it as "reabri o card e o modo
                 nativo sumiu". A beat of spinner tells the truth. */
              <div
                data-testid="chat-mode-deciding"
                className="flex min-h-0 flex-1 items-center justify-center rounded-md border border-border/60 bg-card/30"
              >
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
            ) : mode === "chat" && features.data?.sdkChat ? (
              /* NATIVE CHAT — the default for every card: the Agent SDK driver socket, structured
                 events, permission buttons in the chat. The global sdkDriver setting is the one
                 switch; off mounts the classic chat below instead. */
              <SdkChatView
                cardId={cardId}
                active={active}
                onUploadImage={uploadAttachment}
                onStatus={setConnection}
                terminalWorking={working}
                footer={
                  <>
                    <CardDefinitionRequests cardId={cardId} />
                    {card ? <PrReviewBlocks card={card} onOpenPanel={openReview} askDecisions active={active} /> : null}
                  </>
                }
                onDefinitionRequestsChanged={() => void queryClient.invalidateQueries({ queryKey: cardDefinitionRequestsKey(cardId) })}
                account={{ slug: inUseSlug, name: accountName }}
                accountNotice={accountLoan ? (
                  <AccountLoanNotice
                    loan={accountLoan}
                    currentAccount={inUseSlug}
                    returning={accountReturnMutation.isPending}
                    onReturn={() => accountReturnMutation.mutate(accountLoan)}
                  />
                ) : null}
                analysisCard={analysisCard}
                ariaLabel={t("chat.ariaFor", { title: card?.title ?? t("cardView.cardFallback") })}
              />
            ) : mode === "chat" ? (
              /* The SAME session, read from its transcript. No terminal websocket while this is up. */
              <ChatView
                cardId={cardId}
                active={active}
                working={working}
                onUploadImage={uploadAttachment}
                onStatus={setConnection}
                onOpenTerminal={() => switchMode("terminal")}
                footer={prBlocks}
                ariaLabel={t("chat.ariaFor", { title: card?.title ?? t("cardView.cardFallback") })}
              />
            ) : (
              <>
                {/* THE RULE of running both modes on one card: it is ONE conversation. The native
                    chat resumes the NEWEST session in this worktree — including turns typed here —
                    so the terminal stays available (permission prompts, /login) without forking
                    the story. Said here, where the two modes meet. */}
                {features.data?.sdkChat ? (
                  <p
                    data-testid="sdk-terminal-note"
                    className="mb-1 rounded-md border border-border/60 bg-card/40 px-2 py-1 text-[11px] text-muted-foreground"
                  >
                    {t("cardView.sdkTerminalNote")}
                  </p>
                ) : null}
                <XTerminal
                  zoomControl
                  wsPath={`/api/cards/${encodeURIComponent(cardId)}/terminal`}
                  reconnectKey={reconnectKey}
                  onStatus={setConnection}
                  onUploadImage={uploadFile}
                  /* The COMPOSER is where a card is written from. A terminal that grabs the keyboard on
                     every open (and every reconnect) puts the caret in the raw session, which is how a
                     first message ends up typed into xterm instead of the field below. Clicking the
                     terminal still focuses it — that is the deliberate way in. */
                  autoFocus={false}
                  ariaLabel={t("cardView.terminalFor", { title: card?.title ?? t("cardView.cardFallback") })}
                />
                {prBlocks}
                {/* Anything composed that has not reached the agent yet — usually nothing at all. */}
                <CardOutbox cardId={cardId} />
                {/* Compose here, send when ready — the field accumulates until Enter. */}
                <TerminalComposer
                  className="mt-1.5"
                  cardId={cardId}
                  active={active}
                  onSend={sendMessage}
                  onUploadImage={uploadAttachment}
                />
              </>
            )}
            {shellOpen ? (
              <div className="flex h-[35%] min-h-[180px] shrink-0 flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {t("cardView.shellHeader")}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 text-muted-foreground"
                    aria-label={t("cardView.closeShell")}
                    title={t("cardView.closeShell")}
                    onClick={() => setShellOpen(false)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                {/* A separate tmux session on the server; closing this pane only drops the socket.
                    It takes the keyboard when it opens — that is what a shell you just asked for
                    should do — but only while this card is the one on screen: a pane in the deck
                    that reconnects behind your back must not pull the caret out of the card you are
                    reading. */}
                <XTerminal
                  autoFocus={active}
                  wsPath={`/api/cards/${encodeURIComponent(cardId)}/terminal?shell=1`}
                  ariaLabel={t("cardView.shellAria")}
                />
              </div>
            ) : null}
          </div>
          {browserOpen ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <VncPanel cardId={cardId} onClose={closeBrowserPane} />
            </div>
          ) : null}
          {reviewOpen ? (
            <ReviewColumn besidePanes={browserOpen ? 2 : 1}>
              {analysisCard ? (
                <AnalysisPanel cardId={cardId} cardState={state ?? undefined} onClose={() => setReviewOpen(false)} />
              ) : (
                <ReviewPanel key={reviewPr ?? "card"} cardId={cardId} prNumber={reviewPr} onClose={() => setReviewOpen(false)} />
              )}
            </ReviewColumn>
          ) : null}
        </div>
      )}

      {shareOpen && card ? (
        <ShareDialog kind="card" targetId={card.id} title={card.title} open onOpenChange={setShareOpen} />
      ) : null}
    </div>
  );
}

/**
 * One half of the Terminal | Chat switch: pressed or not, never disabled.
 *
 * Deliberately usable before the session is ready. The two panes are two ways of reading the same
 * card, and a switch that greys out while a card is opening is a switch you cannot pre-set — which
 * matters most on the slow open that made you want the chat in the first place.
 */
/**
 * Browser / Shell in the card bar: an icon and a word, pressed or not.
 *
 * Deliberately the same quiet weight as the pills next to it. These open a pane; they are not the
 * thing you came here to do, and the terminal below is.
 *
 * The Browser one carries one thing more. A card's Chromium can be RUNNING with this pane closed —
 * the agent drives it over CDP and nothing on this screen moves — so `live` gives it an amber skin
 * ("there is a browser going on in here") and `busy` adds a blinking dot for the seconds when
 * something is actually clicking in it. Without those two, an agent's whole browsing session is
 * invisible from the card, which is exactly the complaint.
 */
function PaneToggle({
  label,
  open,
  live = false,
  busy = false,
  disabled,
  icon,
  onClick,
  hint,
}: {
  label: string;
  open: boolean;
  /** The thing behind this pane is RUNNING (a card browser), pane open or not. */
  live?: boolean;
  /** …and it is being used right this second. */
  busy?: boolean;
  disabled: boolean;
  icon: React.ReactNode;
  onClick: () => void;
  /** The whole tooltip, when the caller knows more than "open/close this pane". */
  hint?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={open}
      data-live={live ? "" : undefined}
      data-busy={busy ? "" : undefined}
      disabled={disabled}
      onClick={onClick}
      title={
        // `hint` is the caller's whole sentence (the Browser chip builds one from live/busy/who is
        // driving); without one, the generic open/close wording.
        hint ??
        (open
          ? translate("cardView.closePane", { label: label.toLowerCase() })
          : translate("cardView.openPane", { label: label.toLowerCase() }))
      }
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
        // Amber beats "pressed": a browser that is UP is news, whether or not you have its pane open.
        live
          ? "border-amber-500/50 bg-amber-500/15 text-amber-400"
          : open
            ? "border-primary/40 bg-primary/15 text-primary"
            : "border-border/60 bg-muted/40 text-muted-foreground hover:border-border hover:text-foreground",
      )}
    >
      {icon}
      {label}
      {live ? <ActivityDot busy={busy} /> : null}
    </button>
  );
}

/** Steady while the browser is merely up, blinking while something is clicking in it. */
function ActivityDot({ busy }: { busy: boolean }) {
  return (
    <span
      data-testid="pane-activity"
      data-busy={busy ? "" : undefined}
      aria-hidden
      className={cn("ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400", busy && "animate-pulse")}
    />
  );
}

/**
 * One action in the PHONE's row: the icon, at a size a thumb can hit, and the word in the label
 * rather than beside it. Three of these fit a 390px screen with room for the overflow menu; three
 * labelled buttons did not, which is how they ended up on top of each other.
 */
function IconAction({
  label,
  hint,
  icon,
  busy,
  onClick,
}: {
  label: string;
  hint: string;
  icon: React.ReactNode;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={hint}
      className="h-9 w-9 shrink-0 rounded-md border border-border/50 bg-card/40 text-muted-foreground"
      disabled={busy}
      onClick={onClick}
    >
      {icon}
    </Button>
  );
}

/**
 * One action in the bar's middle zone.
 *
 * The explanation is a NATIVE `title`, not a tooltip component: this sits two pixels from a live
 * terminal, and a floating panel that appears on hover is something you dismiss, not something you
 * read. And no spinner — the button is disabled while the request is in flight, which is the same
 * information without the label jumping.
 */
function BarAction({
  label,
  hint,
  icon,
  busy,
  onClick,
}: {
  label: string;
  hint: string;
  icon: React.ReactNode;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-6 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
      title={hint}
      disabled={busy}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  );
}

/**
 * Connection state, as a dot. Reconnection is automatic, so there is nothing to press — the only
 * thing worth showing is whether bytes are flowing, and the words go in the title where they do not
 * compete with the card's name.
 */
function ConnectionIndicator({ state }: { state: ConnectionState }) {
  const t = useT();
  const spec =
    state === "open"
      ? { className: "bg-emerald-500", label: t("conn.connected") }
      : state === "reconnecting"
        ? { className: "bg-amber-500 dot-live", label: t("conn.reconnecting") }
        : state === "connecting"
          ? { className: "bg-muted-foreground/60", label: t("conn.connecting") }
          : { className: "bg-destructive", label: t("conn.disconnected") };
  const label = t("cardView.terminalState", { state: spec.label });
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 items-center"
    >
      <span className={cn("inline-block h-2 w-2 rounded-full", spec.className)} />
    </span>
  );
}
