import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Code2, Loader2, Menu, MessagesSquare, Plus } from "lucide-react";
import { apiErrorMessage } from "@/lib/apiError";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NewCardDialog } from "@/features/board/components/NewCardDialog";
import { ProjectFormDialog } from "@/features/board/components/ProjectFormDialog";
import { ProjectSidebar } from "@/features/board/components/ProjectSidebar.component";
import { RunnerBanner } from "@/features/board/components/RunnerBanner";
import { TerminalDeck } from "@/features/board/components/TerminalDeck";
import { REVIEW_PARAM, moveProjectLocal, readLocation, sortProjects, writeLocation } from "@/features/board/lib/board";
import { deckLimit, dropFromDeck, pruneDeck, touchDeck, type DeckEntry } from "@/features/board/lib/deck";
import { boardTitle, useDocumentTitle } from "@/features/board/lib/documentTitle";
import { cardViewHeight } from "@/features/board/lib/focusMode";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
import { useAuth } from "@/providers/auth";
import {
  attachLeaveFocusShortcut,
  attachNewCardShortcut,
} from "@/features/board/lib/newCardShortcut";
import {
  ACCOUNTS_KEY,
  ALL_CARDS_KEY,
  PROJECTS_KEY,
  boardApi,
  cardKey,
  cardsKey,
  type BoardCard,
  type BoardProject,
} from "@/features/board/api";
import { CentralView } from "@/features/central/components/CentralView.component";
import { useCardAddress } from "@/features/central/hooks/useCardAddress.hook";
import { centralLocationRule } from "@/features/central/rules/centralLocation.rule";
import type { NewCard } from "@/api/types";
import { t as translate, useT } from "@/i18n";
import { PlatformFailuresButton } from "@/features/platformFailures/components/PlatformFailuresButton";

export function BoardPage() {
  const t = useT();
  // What this person may do to the BOARD itself (create a project, create a card, reach the
  // install's managers). A member may only work inside the cards they were given.
  const { isOwner, user } = useAuth();
  // Only used for the card view's height unit: `dvh` on a phone, `vh` everywhere else.
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const { projectId, cardId } = readLocation(searchParams);

  const { data: projectList, isLoading } = useQuery({
    queryKey: PROJECTS_KEY,
    queryFn: boardApi.listProjects,
  });
  const projects = React.useMemo(() => sortProjects(projectList ?? []), [projectList]);

  const selected = projects.find((p) => p.id === projectId) ?? null;

  const go = React.useCallback(
    (nextProjectId: string | null, nextCardId: string | null = null) => {
      setSearchParams(writeLocation({ projectId: nextProjectId, cardId: nextCardId }), {
        replace: false,
      });
    },
    [setSearchParams],
  );

  const centralOpen = selected !== null && centralLocationRule.isCentralRequested(searchParams);
  const openCentral = (nextProjectId: string) => setSearchParams(centralLocationRule.toSearchParams(nextProjectId));

  const openCard = (nextProjectId: string, nextCardId: string) =>
    go(nextProjectId, projectId === nextProjectId && cardId === nextCardId ? null : nextCardId);
  // The PR line under a card: open it WITH the review's panel. It never toggles — landing on the card
  // you are already in must not close it — and `?review=1` is only the ask: the card view takes it
  // off the URL once the panel is up.
  const openReview = (nextProjectId: string, nextCardId: string) => {
    const params = writeLocation({ projectId: nextProjectId, cardId: nextCardId });
    params.set(REVIEW_PARAM, "1");
    setSearchParams(params);
    // Landing on the card you are already in changes no id, so the drawer would stay over the panel.
    setMenuOpen(false);
  };

  /**
   * Keep the URL honest. A project id that no longer exists — deleted, or a stale bookmark — falls
   * back to the AGGREGATED board rather than to some arbitrary first project: showing someone
   * else's board because the one they asked for is gone is a lie, and "everything" is the honest
   * answer. Nothing happens while the list is still loading: that is not "missing", it is "not
   * known yet".
   */
  React.useEffect(() => {
    if (!projectList) return;
    if (!projectId) return;
    if (projects.some((p) => p.id === projectId)) return;
    go(null);
  }, [projectList, projects, projectId, go]);

  /* --------------------------------------------------------------- dialogs */

  const [newProjectOpen, setNewProjectOpen] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<BoardProject | null>(null);
  const [newCardProject, setNewCardProject] = React.useState<{ project: BoardProject | null } | null>(null);
  const askCard = (project: BoardProject | null) => setNewCardProject({ project });
  // The drawer, on screens where the sidebar is not part of the page.
  const [menuOpen, setMenuOpen] = React.useState(false);
  // Any navigation closes it: on a phone the drawer covers the thing it just navigated to.
  const location = `${projectId ?? ""}:${cardId ?? ""}:${centralOpen ? "central" : ""}`;
  React.useEffect(() => setMenuOpen(false), [location]);

  // The install's Claude accounts feed the new-card dialog, which only the owner can open — and
  // the route answers 403 to a member, so a member must not even ask.
  const { data: accountsData } = useQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: boardApi.listAccounts,
    enabled: isOwner,
  });

  const createCardMutation = useMutation({
    mutationFn: (input: NewCard) => boardApi.createCard(input),
    onSuccess: (createdCard) => {
      const listKeysShowingTheCard = [cardsKey(createdCard.projectId), ALL_CARDS_KEY];
      for (const listKey of listKeysShowingTheCard) {
        queryClient.setQueryData<BoardCard[]>(listKey, (listedCards) =>
          listedCards && !listedCards.some((listedCard) => listedCard.id === createdCard.id)
            ? [...listedCards, createdCard]
            : listedCards,
        );
        void queryClient.invalidateQueries({ queryKey: listKey });
      }
      queryClient.setQueryData(cardKey(createdCard.id), createdCard);
      go(createdCard.projectId, createdCard.id);
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardCreateError"))),
  });

  const deleteProjectMutation = useMutation({
    mutationFn: (id: string) => boardApi.deleteProject(id),
    onSuccess: (_result, id) => {
      void queryClient.invalidateQueries({ queryKey: PROJECTS_KEY });
      if (projectId === id) go(null);
      toast.success(translate("toast.projectDeleted"));
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.projectDeleteError"))),
    onSettled: () => setDeleteTarget(null),
  });

  const reorderMutation = useMutation({
    mutationFn: ({ id, position }: { id: string; position: number }) =>
      boardApi.reorderProject(id, position),
    onMutate: async ({ id, position }) => {
      await queryClient.cancelQueries({ queryKey: PROJECTS_KEY });
      const previous = queryClient.getQueryData<BoardProject[]>(PROJECTS_KEY);
      if (previous) queryClient.setQueryData(PROJECTS_KEY, moveProjectLocal(previous, id, position));
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(PROJECTS_KEY, context.previous);
      toast.error(apiErrorMessage(error, translate("toast.projectReorderError")));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PROJECTS_KEY }),
  });

  /* ------------------------------------------------------------------ deck */

  /**
   * The cards whose terminals stay alive. Every card you open joins; the limit decides who leaves.
   *
   * This is the ONE piece of screen state the URL does not own, and deliberately so: the URL says
   * which card you are looking at, this says which ones are still warm behind it. A refresh is
   * allowed to forget the deck — the sessions are in the runner, not here.
   */
  const [deck, setDeck] = React.useState<DeckEntry[]>([]);
  const limit = deckLimit(isMobile);
  const projectExists = Boolean(selected);

  const cardAddress = useCardAddress(selected?.id ?? null, cardId, user?.id ?? null);

  React.useEffect(() => {
    if (!cardId || !projectId || !projectExists || cardAddress !== "workCard") return;
    setDeck((prev) => touchDeck(prev, { cardId, projectId }, limit));
  }, [cardId, projectId, projectExists, limit, cardAddress]);

  React.useEffect(() => {
    if (cardAddress !== "central" || !projectId) return;
    setSearchParams(centralLocationRule.toSearchParams(projectId), { replace: true });
  }, [cardAddress, projectId, setSearchParams]);

  // A deleted project takes its worktrees and its sessions with it; nothing of it stays connected.
  React.useEffect(() => {
    if (!projectList) return;
    const ids = projects.map((p) => p.id);
    setDeck((prev) => pruneDeck(prev, ids));
  }, [projectList, projects]);

  const closePane = React.useCallback((id: string) => {
    setDeck((prev) => dropFromDeck(prev, id));
  }, []);

  /* ------------------------------------------------------------- shortcuts */

  // Read through a ref so the listeners are bound once and never re-bound on every navigation.
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const ownerRef = React.useRef(isOwner);
  ownerRef.current = isOwner;

  React.useEffect(
    () =>
      attachNewCardShortcut(() => {
        if (!ownerRef.current) return;
        askCard(selectedRef.current);
      }),
    [],
  );

  const cardOpen = Boolean(selected && cardId) && cardAddress !== "central" && cardAddress !== "centralOfSomeoneElse";
  useDocumentTitle(boardTitle(selected?.name), !cardOpen);
  React.useEffect(() => {
    if (!cardOpen) return;
    return attachLeaveFocusShortcut(() => go(selectedRef.current?.id ?? null));
  }, [cardOpen, go]);

  /* ------------------------------------------------------------- the parts */

  // The install-wide managers (accounts, MCPs, brain) and the runner chip used to sit here in the
  // header. They moved into Settings — they are the install's configuration, not the day's work —
  // which leaves the board's bar to the board (César, 2026-09-01).

  const platformFailuresButton = isOwner ? <PlatformFailuresButton /> : undefined;

  const sidebar = (inline = false) => (
    <ProjectSidebar
      projects={projects}
      selectedProjectId={selected?.id ?? null}
      selectedCardId={selected ? cardId : null}
      centralOpen={centralOpen}
      mobileOpen={menuOpen}
      onCloseMobile={() => setMenuOpen(false)}
      onSelectProject={(selectedId) => go(selectedId)}
      onOpenCard={openCard}
      onOpenCentral={openCentral}
      onOpenReview={openReview}
      onReorder={(id, position) => reorderMutation.mutate({ id, position })}
      onNewProject={() => setNewProjectOpen(true)}
      onNewConversation={isOwner ? () => askCard(selected) : undefined}
      canManage={isOwner}
      onDeleteProject={setDeleteTarget}
      onShowAllProjects={() => go(null)}
      onClosePane={closePane}
      inline={inline}
      brandAction={inline ? platformFailuresButton : undefined}
    />
  );

  /**
   * The drawer's handle, below `lg`.
   *
   * It used to be a labelled row of its own above everything, and on a phone that row was a whole
   * line of height spent on a button — with a second handle already sitting in the card bar doing
   * the same job. So it moved INTO the board's header row, beside the card count, as an icon: one
   * handle per screen, no line of its own, and the card view has its own in the bar.
   */
  const menuButton = (
    <button
      type="button"
      onClick={() => setMenuOpen(true)}
      aria-label={t("board.openMenu")}
      title={t("board.projectsButton")}
      className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:hidden"
    >
      <Menu className="h-4 w-4" />
    </button>
  );

  const dialogs = (
    <>
      <ProjectFormDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        onCreated={(project) => go(project.id)}
      />

      {newCardProject ? (
        <NewCardDialog
          open
          onOpenChange={(next) => !next && setNewCardProject(null)}
          projects={projects}
          initialProjectId={newCardProject.project?.id ?? null}
          accounts={accountsData?.accounts ?? []}
          defaultAccountLabel={accountsData?.defaultLabel || t("board.defaultAccountFallback")}
          ownAccountSlug={user?.claudeAccountSlug}
          onSubmit={(input) => createCardMutation.mutate(input)}
        />
      ) : null}

      <Dialog open={Boolean(deleteTarget)} onOpenChange={(next) => !next && setDeleteTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("board.deleteProject.title", { name: deleteTarget?.name })}</DialogTitle>
            <DialogDescription>
              {t("board.deleteProject.body")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDeleteTarget(null)}
              disabled={deleteProjectMutation.isPending}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={deleteProjectMutation.isPending}
              onClick={() => deleteTarget && deleteProjectMutation.mutate(deleteTarget.id)}
            >
              {deleteProjectMutation.isPending ? <Loader2 className="animate-spin" /> : null}
              {t("board.deleteProject.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  /* -------------------------------------------------------- board and card */

  const boardMiddle = isLoading ? (
    <div className="flex justify-center py-12">
      <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
    </div>
  ) : projects.length === 0 ? (
    <div className="panel flex flex-col items-center gap-3 py-12 text-center">
      <div className="grid h-11 w-11 place-items-center rounded-xl bg-primary/10 text-primary">
        <Code2 className="h-5 w-5" />
      </div>
      <div>
        <p className="font-medium">{t("board.noProjects")}</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {isOwner ? t("board.noProjectsBody") : t("board.noProjectsMemberBody")}
        </p>
      </div>
      {/* Creating the first project — and the runner behind it — is the owner's. A member with
          nothing shared just sees why the board is empty. */}
      {isOwner ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button onClick={() => setNewProjectOpen(true)}>
            <Plus /> {t("board.createFirstProject")}
          </Button>
          <RunnerBanner />
        </div>
      ) : null}
    </div>
  ) : (
    <section aria-labelledby="pick-conversation-title" className="relative flex min-h-[calc(100dvh-1.5rem)] flex-col">
      <div className="absolute inset-x-0 top-0 flex items-center justify-between gap-2">
        {menuButton}
        <span className="flex-1" />
        {platformFailuresButton}
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center text-foreground/70">
        <MessagesSquare aria-hidden className="h-5 w-5" />
        <div className="max-w-sm">
          <h1 id="pick-conversation-title" className="text-sm font-medium">
            {t("conversations.pick.title")}
          </h1>
          <p className="text-xs leading-relaxed">
            {isOwner ? t("conversations.pick.body") : t("conversations.pick.memberBody")}
          </p>
        </div>
        {isOwner ? (
          <Button variant="outline" size="sm" onClick={() => askCard(selected)}>
            <Plus /> {t("conversations.new")}
          </Button>
        ) : null}
      </div>
    </section>
  );

  const fillsViewport = cardOpen || centralOpen;
  const showInlineMenu = isMobile && !fillsViewport && projects.length > 0;
  const centralMiddle = centralOpen && selected ? <CentralView project={selected} onOpenMenu={() => setMenuOpen(true)} /> : null;
  const conversationNotFoundMiddle = cardAddress === "centralOfSomeoneElse" ? (
    <p role="alert" className="panel break-words px-4 py-6 text-sm leading-relaxed text-muted-foreground">
      {t("central.notFound")}
    </p>
  ) : null;
  const middle = showInlineMenu ? sidebar(true) : centralMiddle ?? conversationNotFoundMiddle ?? boardMiddle;

  return (
    <div className={fillsViewport ? "h-full" : "space-y-5"}>
      {/* THE frame. Same element, same children, in both states — see the note at the top: the deck
          below only stays connected because it never changes its place in this tree. With a card
          open the row is exactly one viewport tall; on the board it is as tall as its content. */}
      <div
        data-testid={cardOpen ? "card-layout" : "board-layout"}
        className={cn(
          "flex min-w-0 flex-col gap-3 lg:flex-row",
          // `overflow-hidden`: the card view is a fixed screen. Anything a pane spills (panes are
          // absolutely positioned, so they never clip on their own) would otherwise grow the shell's
          // scroll area and let the whole card view be scrolled up into empty background.
          fillsViewport ? "min-h-[420px] overflow-hidden lg:items-stretch" : "lg:items-start",
        )}
        style={fillsViewport ? { height: cardViewHeight(undefined, isMobile) } : undefined}
      >
        {/* No projects at all: there is nothing to list, and the invitation below is the whole page.
            When the phone menu IS the page, the sidebar moves into the middle slot instead — one
            instance, never both, so the poll stays single. */}
        {projects.length > 0 && !showInlineMenu ? sidebar() : null}
        {cardOpen ? null : (
          <div className={cn("min-w-0 flex-1", centralOpen && "min-h-0")}>{middle}</div>
        )}
        <TerminalDeck
          entries={deck}
          activeCardId={cardOpen ? cardId : null}
          projects={projects}
          onBack={(id) => go(id)}
          onOpenMenu={() => setMenuOpen(true)}
          onClose={closePane}
        />
      </div>

      {dialogs}
    </div>
  );
}

export default BoardPage;
