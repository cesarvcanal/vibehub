import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, ChevronDown, ChevronRight, ChevronUp, FolderGit2, GitMerge, GitPullRequest, Moon, Pause, Pencil, Plus, RotateCw, Share2, Trash2 } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { apiErrorMessage } from "@/lib/apiError";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  useContextMenuPoint,
  useLongPress,
  type ContextMenuItem,
} from "@/features/board/components/ContextMenu";
import { Logo } from "@/components/Logo";
import { AccountRow } from "@/components/AccountRow";
import {
  SELECTED_ROW,
  cardState,
  cardHref,
  gapToPosition,
  isBelowMidpoint,
  nextPosition,
  projectHref,
  splitSidebarCards,
} from "@/features/board/lib/board";
import { CardStateIcon } from "@/features/board/components/CardStateIcon";
import { reviewPill } from "@/features/board/lib/review";
import { findQueuedMergeOrder } from "@/features/review/lib/queuedMergeOrder";
import { BADGE_TEXT } from "@/components/ui/badge";
import { useExpandedProjects } from "@/features/board/lib/sidebarExpanded";
import { RecentCards } from "@/features/board/components/RecentCards";
import { ShareDialog } from "@/features/board/components/ShareDialog";
import { ProjectPrsDialog } from "@/features/board/components/ProjectPrsDialog";
import {
  boardApi,
  cardRunnerHint,
  cardsKey,
  projectBaseBranch,
  projectRepo,
  type BoardCard,
  type BoardProject,
} from "@/features/board/api";
import { t as translate, useT } from "@/i18n";

/**
 * The ONE sidebar.
 *
 * There used to be two: a flat project list beside the board, and a different, card-shaped list
 * beside an open terminal. They are the same list. Opening a card does not change what you might
 * want to reach next, so the sidebar does not change either — it is the same component, in the same
 * place, on both views, and only the middle of the page swaps.
 *
 * Every row is one project, and it answers to TWO different clicks, because unfolding a project
 * and going to it are two different intentions. The CHEVRON unfolds its cards where they are and
 * changes nothing else — as many projects open at once as you like, and the card you have open
 * stays open, which is the whole reason it exists. The NAME navigates: that project's board fills
 * the middle. Clicking the name of the project you are already on takes you up one level — out of
 * a card to its board, and from the board to the aggregated one, which is why there is no "All
 * projects" row and no "back to board" button.
 *
 * Clicking a card opens its terminal, from ANY unfolded project rather than only the selected one:
 * moving from one agent to another is one click from anywhere in the list. Clicking the card that
 * is already open closes it and puts the board back.
 *
 * It is also the app's only chrome: the brand sits at the TOP of the panel and the account row
 * (theme, settings, sign out) at its BOTTOM. There is no page header any more — that band of
 * height belongs to the terminal — so this column carries both, pinned to the full height of the
 * viewport, which is what keeps the bottom row visible however long the project list gets.
 *
 * Below `lg` the same component becomes a drawer: `fixed`, pushed off-screen with a transform, slid
 * in by the "Projects" button in the page. It is deliberately ONE instance rather than a desktop
 * copy and a mobile copy — the expanded project owns the poll that keeps every dot on screen fresh,
 * and two of those would be two of everything.
 */

/** Name on the row, repository in the tooltip: the repo was noise on a list you read by name. */
function projectHint(project: BoardProject): string {
  const repo = projectRepo(project);
  const branch = projectBaseBranch(project);
  const where = repo ? `${repo}${branch ? ` · ${branch}` : ""}` : translate("sidebar.noRepository");
  return `${project.name}\n${where}`;
}

export function ProjectSidebar({
  projects,
  selectedProjectId,
  selectedCardId,
  mobileOpen,
  onCloseMobile,
  onSelectProject,
  onOpenCard,
  onOpenReview,
  onReorder,
  onNewProject,
  onNewCard,
  onNewGlobalCard,
  onDeleteProject,
  canManage = true,
  onShowAllProjects,
  onClosePane,
  inline = false,
}: {
  projects: BoardProject[];
  selectedProjectId: string | null;
  /** The card whose terminal is open, when one is — it is highlighted and listed even if finished. */
  selectedCardId: string | null;
  /** Drawer state, for screens below `lg`. Ignored above it, where the sidebar is always visible. */
  mobileOpen: boolean;
  onCloseMobile: () => void;
  /** Selects the project — or deselects it, when it is the one already selected. */
  onSelectProject: (id: string) => void;
  /** Opens the card — or closes it, when it is the one already open. */
  onOpenCard: (projectId: string, cardId: string) => void;
  /**
   * Opens the card WITH the PR review's panel — the PR line under a card. Unlike `onOpenCard` it
   * never closes the card it lands on. Absent = the line just opens the card.
   */
  onOpenReview?: (projectId: string, cardId: string) => void;
  /** Drops project `id` at `position` — the index AFTER it has been removed, as the server wants. */
  onReorder: (id: string, position: number) => void;
  onNewProject: () => void;
  onNewCard: (project: BoardProject) => void;
  /**
   * The signed-in person may create and delete things here. False for a member, who has been given
   * cards to work on and nothing to administer — the server refuses those calls anyway, so this is
   * about not offering a button that answers 403. Defaults to true: every caller but the member
   * path is the owner.
   */
  canManage?: boolean;
  /**
   * Create a card with NO project implied — the `+` beside the brand. The dialog then asks which
   * project it belongs to. Omitted where a global create makes no sense; the button hides itself.
   */
  onNewGlobalCard?: () => void;
  onDeleteProject: (project: BoardProject) => void;
  /** Leave the focused project for the aggregated "all projects" board (the switcher's top item). */
  onShowAllProjects?: () => void;
  /**
   * Drops the card's pane from the terminal deck — required by pause and hibernate, which end the
   * session in the runner. Navigating away is NOT enough: the deck deliberately keeps every pane it
   * has opened mounted and connected, so the socket reconnects and `tmux new-session -A` brings the
   * card back to life. See the same prop on `KanbanBoard`.
   */
  onClosePane?: (cardId: string) => void;
  /**
   * In-flow instead of a drawer: the panel becomes part of the page's own column rather than a
   * `fixed` overlay slid in from the left. This is the phone homepage, where the project/card list
   * IS the main view — so there is no backdrop, no slide transform, and it fills the column it sits
   * in. Above `lg` the desktop sidebar is already in-flow, so this only changes the small screen.
   */
  inline?: boolean;
}) {
  const t = useT();
  const { isExpanded, toggle } = useExpandedProjects(selectedProjectId);

  // A project is open: focus the sidebar on ONLY that project's cards. The other projects and the
  // "recent" strip are noise while you work inside one — you switch projects from the name up top.
  const focusedProject = selectedProjectId ? projects.find((p) => p.id === selectedProjectId) : undefined;
  const focused = Boolean(focusedProject);
  const [draggingId, setDraggingId] = React.useState<string | null>(null);
  const [dropAt, setDropAt] = React.useState<{ index: number; below: boolean } | null>(null);

  const clear = () => {
    setDraggingId(null);
    setDropAt(null);
  };

  function drop(index: number, below: boolean) {
    const id = draggingId;
    clear();
    if (!id) return;
    const from = projects.findIndex((p) => p.id === id);
    if (from === -1) return;
    const position = gapToPosition(below ? index + 1 : index, from);
    if (position !== from) onReorder(id, position);
  }

  function step(id: string, direction: -1 | 1) {
    const from = projects.findIndex((p) => p.id === id);
    const to = from + direction;
    if (from === -1 || to < 0 || to >= projects.length) return;
    onReorder(id, to);
  }

  return (
    <>
      {/* Only exists — and only intercepts a click — while the drawer is open, and never above
          `lg`, where the sidebar is part of the page rather than on top of it. The in-flow variant
          is not an overlay, so it never has one. */}
      {!inline && mobileOpen ? (
        <div
          data-testid="sidebar-backdrop"
          aria-hidden="true"
          onClick={onCloseMobile}
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
        />
      ) : null}

      <nav
        aria-label={t("sidebar.projects")}
        className={cn(
          inline
            ? // In the page's own column: full width, its own height, no overlay chrome. The height
              // matches the sticky desktop panel — viewport minus the `p-3` gutter — so the account
              // row stays pinned at the bottom while the project list scrolls.
              "panel flex h-[calc(100dvh-1.5rem)] w-full min-w-0 shrink-0 flex-col overflow-hidden"
            : cn(
                "panel fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] shrink-0 flex-col overflow-hidden shadow-2xl transition-transform duration-200 ease-out",
                // The gutter is `p-3`, so a full-height column is the viewport minus 1.5rem. Sticky,
                // not just tall: the account row at the bottom must stay on screen while the board
                // scrolls.
                "lg:sticky lg:top-0 lg:z-auto lg:h-[calc(100vh-1.5rem)] lg:w-64 lg:max-w-none lg:translate-x-0 lg:shadow-none lg:transition-none",
                mobileOpen ? "translate-x-0" : "-translate-x-full",
              ),
        )}
      >
        {/* The brand, at the top of the panel — inside it, so it never eats into the terminal. The
            `+` beside it is a global new card: no project implied, the dialog asks which. The mark
            is a REAL link to the aggregated board (the app's home): middle-click and
            Cmd/Ctrl/Shift-click open it in a new tab natively, a plain click navigates in-app. */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 py-2.5 pl-3 pr-1.5">
          <a
            href="?"
            aria-label={t("sidebar.allProjects")}
            title={t("sidebar.allProjects")}
            onClick={(e) => {
              if (isNewTabClick(e)) return;
              e.preventDefault();
              onShowAllProjects?.();
            }}
            className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Logo size="side" />
          </a>
          {onNewGlobalCard ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t("sidebar.newGlobalCard")}
              title={t("sidebar.newGlobalCard")}
              onClick={onNewGlobalCard}
            >
              <Plus className="h-4 w-4" />
            </Button>
          ) : null}
        </div>

        {focused && focusedProject ? (
          // A project is open: the switcher IS the header — it names the project and lets you jump
          // to another. No "recent" strip, no other projects: just this project's cards, below.
          <ProjectSwitcher
            current={focusedProject}
            projects={projects}
            onSelect={onSelectProject}
            onShowAll={onShowAllProjects}
            onNewCard={() => onNewCard(focusedProject)}
            onNewProject={onNewProject}
            onOpenCard={(cardId) => onOpenCard(focusedProject.id, cardId)}
            canManage={canManage}
          />
        ) : (
          <>
            {/* Where you just were, above what you own. It hides itself when there is nothing to
                go back to, so a fresh install still opens on the project list. */}
            <RecentCards projects={projects} activeCardId={selectedCardId} onOpenCard={onOpenCard} />

            <div className="flex shrink-0 items-center justify-between border-b border-border/60 py-1 pl-3 pr-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                {t("board.projects", { n: projects.length })}
              </span>
              {/* Creating a project belongs on the list of projects, not in the page header. */}
              {canManage ? (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                  aria-label={t("sidebar.newProject")}
                  title={t("sidebar.newProject")}
                  onClick={onNewProject}
                >
                  <Plus className="h-4 w-4" />
                </Button>
              ) : null}
            </div>
          </>
        )}

        <div className="min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto">
          {focused && focusedProject ? (
            // Just this project's cards. Always open (focused), no name line (the switcher has it),
            // no drag/reorder (nothing to reorder against).
            <ProjectRow
              project={focusedProject}
              index={0}
              first
              last
              selected
              expanded
              focused
              onToggleExpanded={() => {}}
              activeCardId={selectedCardId}
              draggingId={null}
              dropLine={null}
              onSelect={() => onSelectProject(focusedProject.id)}
              onOpenCard={(cardId) => onOpenCard(focusedProject.id, cardId)}
              onOpenReview={(cardId) => (onOpenReview ?? onOpenCard)(focusedProject.id, cardId)}
              onNewCard={() => onNewCard(focusedProject)}
              onDelete={() => onDeleteProject(focusedProject)}
              canManage={canManage}
              onStep={() => {}}
              onDragStart={() => {}}
              onDragEnd={() => {}}
              onHover={() => {}}
              onDrop={() => {}}
              onClosePane={onClosePane}
            />
          ) : (
            <>
              {projects.map((project, index) => {
                const selected = project.id === selectedProjectId;
                return (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    index={index}
                    first={index === 0}
                    last={index === projects.length - 1}
                    selected={selected}
                    expanded={isExpanded(project.id)}
                    onToggleExpanded={() => toggle(project.id)}
                    // Only the selected project can own the card that is open: opening a card selects
                    // its project, so the two ids always belong together.
                    activeCardId={selected ? selectedCardId : null}
                    draggingId={draggingId}
                    dropLine={
                      draggingId && draggingId !== project.id && dropAt?.index === index
                        ? dropAt.below
                          ? "bottom"
                          : "top"
                        : null
                    }
                    onSelect={() => onSelectProject(project.id)}
                    onOpenCard={(cardId) => onOpenCard(project.id, cardId)}
                    onOpenReview={(cardId) => (onOpenReview ?? onOpenCard)(project.id, cardId)}
                    onNewCard={() => onNewCard(project)}
                    onDelete={() => onDeleteProject(project)}
                    canManage={canManage}
                    onStep={(direction) => step(project.id, direction)}
                    onDragStart={() => setDraggingId(project.id)}
                    onDragEnd={clear}
                    onHover={(i, below) => setDropAt({ index: i, below })}
                    onDrop={drop}
                    onClosePane={onClosePane}
                  />
                );
              })}
              {projects.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">{t("sidebar.noProjects")}</p>
              ) : null}
            </>
          )}
        </div>

        <AccountRow />
      </nav>
    </>
  );
}

/**
 * The header when a single project is focused: its name is a dropdown that switches projects, with
 * the new-card "+" beside it. This is how you leave one project for another without a strip of all
 * of them on screen the whole time.
 */
function ProjectSwitcher({
  current,
  projects,
  onSelect,
  onShowAll,
  onNewCard,
  onNewProject,
  onOpenCard,
  canManage = true,
}: {
  current: BoardProject;
  projects: BoardProject[];
  onSelect: (id: string) => void;
  onShowAll?: () => void;
  onNewCard: () => void;
  onNewProject: () => void;
  /** Opens a card of this project — where the PR analysis lands once it is started. */
  onOpenCard: (cardId: string) => void;
  /** false = a member: no "new project" row, no new-card `+` — the routes behind both answer 403. */
  canManage?: boolean;
}) {
  const t = useT();
  // Controlled: a plain click on a project link preventDefaults (to stop a full-page nav), and Radix
  // SKIPS its own onSelect when the click was defaultPrevented — so we close the menu ourselves.
  const [open, setOpen] = React.useState(false);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [prsOpen, setPrsOpen] = React.useState(false);
  return (
    <div className="flex shrink-0 items-center gap-0.5 border-b border-border/60 py-1 pl-1.5 pr-1.5">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        {/* The trigger is also a REAL link to the project it names — the brand, the project rows and
            the cards all are, and this was the one place in the sidebar where middle-clicking a
            project name did nothing. It keeps `role="button"`, because that is what a plain click
            and the keyboard do here: open the menu. The href only serves the browser's own gestures. */}
        <DropdownMenuTrigger
          asChild
          aria-label={t("sidebar.switchProject")}
          title={t("sidebar.switchProject")}
        >
          <a
            href={projectHref(current.id)}
            role="button"
            onPointerDown={(e) => {
              // Radix opens the menu on POINTERDOWN of the left button, before the click that opens
              // the new tab exists. Cmd/Shift-click would therefore open both; preventDefault is
              // what makes Radix's composed handler stand down (it skips a defaultPrevented event).
              // Middle-click it already ignores, so that gesture is left entirely to the browser.
              if (e.button === 0 && isNewTabClick(e)) e.preventDefault();
            }}
            onClick={(e) => {
              // New tab: let the browser follow the href. Plain click: the menu is the action, so
              // the navigation must not happen.
              if (!isNewTabClick(e)) e.preventDefault();
            }}
            className="flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <FolderGit2 className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{current.name}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </a>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[60vh] w-56 overflow-y-auto">
          {onShowAll ? (
            <DropdownMenuItem onSelect={onShowAll} className="gap-2 text-muted-foreground">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 opacity-70" />
              {t("sidebar.allProjects")}
            </DropdownMenuItem>
          ) : null}
          {projects.map((p) => (
            // A REAL link, so Cmd/Ctrl/Shift/middle-click opens the project in a NEW TAB natively;
            // a plain click switches in-app.
            <DropdownMenuItem key={p.id} asChild className="gap-2">
              <a
                href={projectHref(p.id)}
                onClick={(e) => {
                  // New tab (Cmd/Ctrl/Shift/middle): let the browser follow the href; just close.
                  if (isNewTabClick(e)) {
                    setOpen(false);
                    return;
                  }
                  // Plain click: switch in-app, no full-page nav.
                  e.preventDefault();
                  setOpen(false);
                  onSelect(p.id);
                }}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", p.id === current.id ? "opacity-100" : "opacity-0")} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
              </a>
            </DropdownMenuItem>
          ))}
          {canManage ? (
            <DropdownMenuItem onSelect={onNewProject} className="gap-2 text-muted-foreground">
              <Plus className="h-3.5 w-3.5 shrink-0" />
              {t("sidebar.newProject")}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {canManage ? (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("sidebar.newCardIn", { name: current.name })}
          title={t("sidebar.newCardHint")}
          onClick={onNewCard}
        >
          <Plus className="h-4 w-4" />
        </Button>
      ) : null}
      {/* Sharing, IN THE OPEN: it lived only in the row's right-click menu, and the owner explored
          the whole screen without finding it. The header of the open project is where the eye
          looks for "who else sees this". Owner-only — the routes behind it are requireOwner. */}
      {canManage ? (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("sidebar.shareProject", { name: current.name })}
          title={t("sidebar.shareProject", { name: current.name })}
          onClick={() => setShareOpen(true)}
        >
          <Share2 className="h-3.5 w-3.5" />
        </Button>
      ) : null}
      {shareOpen ? (
        <ShareDialog kind="project" targetId={current.id} title={current.name} open onOpenChange={setShareOpen} />
      ) : null}
      {/* For everyone who sees the project: reading the list needs no more, and the server refuses the
          analysis to a read-only share. Only a project on GitHub has PRs to list. */}
      {current.repoFullName ? (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("sidebar.projectPrs", { name: current.name })}
          title={t("sidebar.projectPrs", { name: current.name })}
          onClick={() => setPrsOpen(true)}
        >
          <GitPullRequest className="h-3.5 w-3.5" />
        </Button>
      ) : null}
      {prsOpen ? (
        <ProjectPrsDialog
          projectId={current.id}
          open
          onOpenChange={setPrsOpen}
          onOpenCard={onOpenCard}
        />
      ) : null}
    </div>
  );
}

/**
 * One project.
 *
 * The row itself is a chevron, a name and an always-visible `+`. Nothing else: the repository moved
 * into the tooltip, and the management actions (reorder, delete) moved into the right-click menu,
 * because a row that sprouts three icon buttons on hover is a row you cannot read at a glance.
 *
 * When UNFOLDED it lists its cards, and only then does it fetch them. Unfolded is not the same as
 * selected — several projects can be open at once, and each open one polls, because a list of cards
 * with stale dots is worse than no list. The LIVE conversations are always listed, newest first,
 * along with any card created moments ago (see `splitSidebarCards`); everything abandoned — grey,
 * paused, untouched backlog — hides behind "show more"; finished ones never appear, EXCEPT the card
 * whose terminal is open, which is always listed or the one thing on screen would be the one thing
 * you cannot see.
 */
function ProjectRow({
  project,
  index,
  first,
  last,
  selected,
  expanded,
  onToggleExpanded,
  activeCardId,
  draggingId,
  dropLine,
  onSelect,
  onOpenCard,
  onOpenReview,
  onNewCard,
  onDelete,
  onStep,
  onDragStart,
  onDragEnd,
  onHover,
  onDrop,
  onClosePane,
  focused = false,
  canManage = true,
}: {
  project: BoardProject;
  index: number;
  first: boolean;
  last: boolean;
  selected: boolean;
  /** Are this project's cards unfolded? Independent of `selected` — see the chevron. */
  expanded: boolean;
  /**
   * The sidebar is showing ONLY this project (a project is open): its name lives in the switcher
   * above, so the row drops its own name line and drag handle and just lists the cards, always open.
   */
  focused?: boolean;
  onToggleExpanded: () => void;
  activeCardId: string | null;
  draggingId: string | null;
  dropLine: "top" | "bottom" | null;
  onSelect: () => void;
  onOpenCard: (cardId: string) => void;
  /** The card's PR line: open it with the review panel (never toggles it closed). */
  onOpenReview: (cardId: string) => void;
  onNewCard: () => void;
  /** false = a member: the row lists the cards and offers nothing that would 403. */
  canManage?: boolean;
  onDelete: () => void;
  onStep: (direction: -1 | 1) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onHover: (index: number, below: boolean) => void;
  onDrop: (index: number, below: boolean) => void;
  /**
   * Drops the card's pane from the terminal deck. Pause and hibernate LIVE HERE (the row owns the
   * card menu), and both end the session in the runner — while the deck keeps every pane it has
   * opened mounted and connected, so the socket reconnects and `tmux new-session -A` brings the
   * card back. Navigating away is not enough; the pane has to go. See the same prop on the sidebar.
   */
  onClosePane?: (cardId: string) => void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const boardKey = cardsKey(project.id);

  const { data: cards } = useQuery({
    queryKey: boardKey,
    queryFn: () => boardApi.listCards(project.id),
    // 2s, not 5s: the dot is the one thing on screen that has to feel live. A card that just went
    // amber is a card asking for you, and three extra seconds of green reads as "still busy".
    refetchInterval: 2_000,
    // Unfolded, not selected: every open list has live dots, or the reason to keep two projects
    // open at once — watching both — would not survive the first poll. Focused = always open.
    enabled: expanded || focused,
  });

  const [showMore, setShowMore] = React.useState(false);
  React.useEffect(() => {
    if (!expanded) setShowMore(false);
  }, [expanded]);

  const { active, idle } = splitSidebarCards(cards ?? []);
  const openCard = activeCardId ? (cards ?? []).find((c) => c.id === activeCardId) : undefined;
  // The card you are IN always has a row, whatever column it sits in. It used to be listed only
  // when it was in neither half, so opening a card straight out of the Backlog — which is every
  // brand-new card — left the list with no row for the thing filling the screen, and the "show
  // more" fold was the only place it existed.
  const listed =
    openCard && !active.some((c) => c.id === openCard.id) ? [openCard, ...active] : active;
  const shown = new Set(listed.map((c) => c.id));
  const folded = idle.filter((c) => !shown.has(c.id));

  /** Writes one card back into this project's cache, then lets the poll re-synchronise. */
  const mirror = React.useCallback(
    (updated: BoardCard) => {
      queryClient.setQueryData<BoardCard[]>(boardKey, (previous) =>
        previous ? previous.map((c) => (c.id === updated.id ? updated : c)) : previous,
      );
      void queryClient.invalidateQueries({ queryKey: boardKey });
    },
    [queryClient, boardKey],
  );

  /* ------------------------------------------------------------- renaming */

  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => boardApi.patchCard(id, { title }),
    onSuccess: mirror,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardRenameError"))),
  });

  function saveRename(card: BoardCard) {
    const title = draft.trim();
    setEditingId(null);
    if (!title || title === card.title) return;
    renameMutation.mutate({ id: card.id, title });
  }

  /* ----------------------------------------------------- session actions */

  const pauseMutation = useMutation({
    mutationFn: (id: string) => boardApi.pauseCard(id),
    onSuccess: (updated) => {
      mirror(updated);
      toast.success(translate("toast.cardPaused"));
      // Pausing the card you are looking at takes you up one level, exactly like clicking its row.
      // FIRST, then drop the pane: while the URL still names the card, the deck legitimately puts
      // it back (that is what makes a reload reattach), so a pane dropped before the navigation
      // would be remounted by it.
      if (updated.id === activeCardId) onOpenCard(updated.id);
      // The session is gone, so the pane goes too — otherwise its socket reconnects and revives the
      // card. This is what actually stops the loop; leaving the view is only the navigation half.
      onClosePane?.(updated.id);
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardPauseError"))),
  });

  const restartMutation = useMutation({
    mutationFn: (id: string) => boardApi.restartCard(id),
    onSuccess: () => toast.success(translate("toast.cardRestarting")),
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardRestartError"))),
  });

  const hibernateMutation = useMutation({
    mutationFn: (id: string) => boardApi.hibernateCard(id),
    onSuccess: (updated) => {
      mirror(updated);
      toast.success(translate("toast.cardHibernated"));
      // Hibernating the card you are IN kills its session; if the pane stays in the deck it just
      // reconnects and reopens it — an endless loop. Leave the card first, then drop the pane (the
      // deck re-adds a pane whose card is still named in the URL).
      if (updated.id === activeCardId) onOpenCard(updated.id);
      onClosePane?.(updated.id);
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardHibernateError"))),
  });

  const moveMutation = useMutation({
    mutationFn: ({ id, column, position }: { id: string; column: BoardCard["column"]; position: number }) =>
      boardApi.patchCard(id, { column, position }),
    onSuccess: mirror,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardMoveError"))),
  });

  function restart(card: BoardCard) {
    if (
      card.status === "working" &&
      !window.confirm(translate("confirm.restartWorking"))
    ) {
      return;
    }
    restartMutation.mutate(card.id);
  }

  function finish(card: BoardCard) {
    const previous = { column: card.column, position: card.position ?? 0 };
    moveMutation.mutate({
      id: card.id,
      column: "done",
      position: nextPosition(cards ?? [], "done"),
    });
    toast.success(translate("toast.cardFinished", { title: card.title }), {
      action: {
        label: translate("common.undo"),
        onClick: () => moveMutation.mutate({ id: card.id, ...previous }),
      },
    });
    if (card.id === activeCardId) onOpenCard(card.id);
  }

  /* --------------------------------------------------------- the row itself */

  const projectMenu: ContextMenuItem[] = canManage
    ? [
        { key: "new-card", label: t("board.newCard"), icon: Plus, onSelect: onNewCard },
        // Sharing the PROJECT is the standing version of sharing a card: every card in it, and the
        // ones created after it, without a click per card.
        { key: "share", label: t("project.share"), icon: Share2, onSelect: () => setShareOpen(true) },
        ...(first ? [] : [{ key: "up", label: t("sidebar.moveUp"), icon: ChevronUp, onSelect: () => onStep(-1) }]),
        ...(last ? [] : [{ key: "down", label: t("sidebar.moveDown"), icon: ChevronDown, onSelect: () => onStep(1) }]),
        { key: "delete", label: t("sidebar.deleteProject"), icon: Trash2, danger: true, onSelect: onDelete },
      ]
    : [];
  const { point, openAt, close } = useContextMenuPoint();
  const [shareOpen, setShareOpen] = React.useState(false);

  const dropActive = Boolean(draggingId) && draggingId !== project.id;
  const below = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return isBelowMidpoint(e.clientY, rect.top, rect.height);
  };

  const renderCard = (card: BoardCard) =>
    editingId === card.id ? (
      <input
        key={card.id}
        aria-label={t("sidebar.renameCard")}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") saveRename(card);
          else if (e.key === "Escape") setEditingId(null);
        }}
        onBlur={() => saveRename(card)}
        className="mx-3 my-1 h-7 w-[calc(100%-1.5rem)] rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
    ) : (
      <SidebarCard
        key={card.id}
        card={card}
        active={card.id === activeCardId}
        onOpen={() => onOpenCard(card.id)}
        onOpenReview={() => onOpenReview(card.id)}
        onRename={() => {
          setDraft(card.title);
          setEditingId(card.id);
        }}
        onPause={(c) => pauseMutation.mutate(c.id)}
        onRestart={restart}
        onHibernate={(c) => hibernateMutation.mutate(c.id)}
        onFinish={finish}
      />
    );

  return (
    <div
      data-project-row={project.id}
      // Reordering projects is the owner's (the route answers 403 to a member).
      draggable={canManage}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", project.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={
        dropActive
          ? (e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              onHover(index, below(e));
            }
          : undefined
      }
      onDrop={
        dropActive
          ? (e) => {
              e.preventDefault();
              onDrop(index, below(e));
            }
          : undefined
      }
      className={cn(
        "relative transition-colors",
        draggingId === project.id && "opacity-40",
        selected ? SELECTED_ROW : "hover:bg-card/60",
      )}
    >
      {dropLine ? (
        <span
          aria-hidden
          data-drop-line={dropLine}
          className={cn(
            "pointer-events-none absolute inset-x-2 z-20 h-0.5 rounded-full bg-primary",
            dropLine === "top" ? "top-0" : "bottom-0",
          )}
        />
      ) : null}

      {/* Right-click anywhere on the row line, not only on the name. The card rows below have a
          menu of their own and stop the event, so the two never collide. Hidden when focused: the
          switcher above owns the name. */}
      {focused ? null : (
      <div className="flex items-center gap-0.5" onContextMenu={openAt}>
        {/* The disclosure, ahead of the folder icon and outside the name button. It is its OWN
            target, which is the whole point: unfolding a project never navigates anywhere. */}
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t("sidebar.collapseProject", { name: project.name })
              : t("sidebar.expandProject", { name: project.name })
          }
          className="ml-2 flex h-6 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </button>
        {/* A REAL link, exactly like a card row: middle-click and Cmd/Ctrl/Shift-click open the
            project in a new tab natively, a plain click is intercepted and handled in-app. Not
            draggable itself, so grabbing the name still starts the row's reorder drag (the outer
            div is the drag source) instead of the browser's drag-a-link. */}
        <a
          href={projectHref(project.id)}
          draggable={false}
          onClick={(e) => {
            // Let the browser open a new tab for middle-click / Cmd/Ctrl/Shift-click: do NOT
            // preventDefault and do NOT select in-app.
            if (isNewTabClick(e)) return;
            e.preventDefault();
            onSelect();
          }}
          aria-pressed={selected}
          title={projectHint(project)}
          className="flex min-w-0 flex-1 cursor-grab items-center gap-2 py-2.5 pl-1 pr-1 text-left active:cursor-grabbing"
        >
          <FolderGit2 className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm font-medium",
              selected ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {project.name}
          </span>
        </a>
        {/* Always visible, on every row: writing down the next task is the most frequent thing
            anyone does here, and it should not require selecting the project first. Not for a
            member — creating cards is the owner's, and the route answers 403. */}
        {canManage ? (
          <Button
            variant="ghost"
            size="icon"
            className="mr-1.5 h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={t("sidebar.newCardIn", { name: project.name })}
            title={t("sidebar.newCardHint")}
            onClick={onNewCard}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
      )}

      {expanded || focused ? (
        <div className="pb-1.5">
          {listed.map(renderCard)}
          {/* The revealed cards appear ABOVE the toggle, which stays anchored at the end of the
              list: expanding and collapsing are the same point of click, and nothing moves out
              from under the cursor. */}
          {showMore ? folded.map(renderCard) : null}
          {folded.length > 0 ? (
            <button
              type="button"
              aria-expanded={showMore}
              onClick={() => setShowMore((v) => !v)}
              className="w-full py-1.5 pl-9 pr-3 text-left text-[11px] font-medium uppercase tracking-wider text-muted-foreground/80 transition-colors hover:bg-card/60 hover:text-foreground"
            >
              {showMore ? t("sidebar.showLess") : t("sidebar.showMore", { n: folded.length })}
            </button>
          ) : null}
          {listed.length === 0 && folded.length === 0 ? (
            <p className="py-1.5 pl-9 pr-3 text-[11px] text-muted-foreground/60">{t("sidebar.noActiveCards")}</p>
          ) : null}
        </div>
      ) : null}

      <ContextMenu
        point={point}
        items={projectMenu}
        ariaLabel={t("sidebar.actionsForProject", { name: project.name })}
        onClose={close}
      />

      {shareOpen ? (
        <ShareDialog kind="project" targetId={project.id} title={project.name} open onOpenChange={setShareOpen} />
      ) : null}
    </div>
  );
}

/**
 * One card in the list: a dot and a title.
 *
 * A real link, so the browser's habits work (Cmd/Ctrl/Shift-click, middle-click, "copy link"). A
 * plain click opens it — or closes it, when it is the card already open, which the parent decides
 * by comparing ids. Right-click (long-press on a touch screen) offers renaming plus the three
 * things worth doing to a live session, for ANY card in the list rather than only the open one.
 *
 * Renaming is a MENU item and not a double-click, because the first click of that double-click is
 * a real click: it opens another card, or — on the card already open — closes it, tearing the
 * terminal down before the rename box even appears. A gesture whose first half navigates cannot be
 * the way to edit a name.
 */
function SidebarCard({
  card,
  active,
  onOpen,
  onOpenReview,
  onRename,
  onPause,
  onRestart,
  onHibernate,
  onFinish,
}: {
  card: BoardCard;
  active: boolean;
  onOpen: () => void;
  /** The PR line under the card was clicked. */
  onOpenReview: () => void;
  onRename: () => void;
  onPause: (card: BoardCard) => void;
  onRestart: (card: BoardCard) => void;
  onHibernate: (card: BoardCard) => void;
  onFinish: (card: BoardCard) => void;
}) {
  const t = useT();
  const state = cardState(card);
  const paused = Boolean(card.pausedAt);
  const canPause = Boolean(card.openedAt) && !paused && !card.hibernatedAt;

  const items: ContextMenuItem[] = [
    { key: "rename", label: t("card.rename"), icon: Pencil, onSelect: onRename },
    ...(canPause ? [{ key: "pause", label: t("card.pause"), icon: Pause, onSelect: () => onPause(card) }] : []),
    ...(canPause
      ? [{ key: "restart", label: t("card.restart"), icon: RotateCw, onSelect: () => onRestart(card) }]
      : []),
    // Only where there is a session to close. It does the idle sweep's job on demand: the terminal
    // goes, the card does not move.
    ...(canPause
      ? [{ key: "hibernate", label: t("card.hibernate"), icon: Moon, onSelect: () => onHibernate(card) }]
      : []),
    ...(card.column !== "done"
      ? [{ key: "finish", label: t("card.finish"), icon: Check, onSelect: () => onFinish(card) }]
      : []),
  ];
  const { point, openAt, openAtPoint, close } = useContextMenuPoint();
  const longPress = useLongPress(openAtPoint);

  // The PR line: the review's state under the card. A cancelled review is NO review (the server
  // never sends one on a card, and a stale cache must not bring the line back).
  const review = card.review && card.review.phase !== "cancelled" ? card.review : null;
  const queuedMergeOrder = findQueuedMergeOrder(card);
  // A ready PR whose author's AI is working reads "IA trabalhando" — the server's own rule (`isBusy`), sent
  // on the card's summary: what it pushes goes back to the reviewer.
  const pill = reviewPill(review ?? undefined, { authorWorking: review?.authorWorking === true, gate: review?.mergeGateState });
  const reviewHintKey = review?.side ? `review.side.hint.${review.side}` : "review.sidebar.hint";
  const reviewSidePrefix = review?.side ? `${t(`review.side.${review.side}`)} · ` : "";

  return (
    <>
      {/* ONE row, however many lines it has: the highlight, the hover, the right-click menu and the
          long-press belong to the whole row, so the PR line under a card is the same card to the
          eye and to the finger. */}
      <div
        onContextMenu={openAt}
        {...longPress.handlers}
        className={cn("flex flex-col transition-colors", active ? SELECTED_ROW : "hover:bg-card/60")}
      >
        <a
          href={cardHref(card.projectId, card.id)}
          // Name first, then where it lives in the runner — the worktree, the base branch and the
          // tmux session used to be a footer line under the terminal, which is height this app does
          // not have to spare for something you look at once a day.
          title={`${card.title}\n${cardRunnerHint(card)}`}
          aria-current={active ? "true" : undefined}
          onClick={(e) => {
            if (isNewTabClick(e)) return;
            e.preventDefault();
            // A long-press opened the menu over this row; the click it ends with is not a choice.
            if (longPress.swallowClick()) return;
            // A stray double-click would otherwise open and immediately close the card again.
            if (e.detail > 1) return;
            onOpen();
          }}
          className={cn(
            // `touch-callout` off: on iOS a long press on a link raises the browser's own preview,
            // which would cover the menu that same press is here to open.
            "flex w-full items-center gap-2 py-1.5 pl-9 pr-3 text-left text-sm transition-colors [-webkit-touch-callout:none]",
            active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            // Close to the line below it, so the two read as one thing.
            (review || card.analysisMerging || queuedMergeOrder) && "pb-0.5",
          )}
        >
          {/* Always the same 12px slot, so titles stay aligned whether or not there is a state. */}
          <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center">
            {state ? <CardStateIcon state={state} /> : null}
          </span>
          <span className="truncate">{card.title}</span>
        </a>
        {card.analysisMerging ? (
          <p className={cn("flex items-center gap-2 pb-1.5 pl-9 pr-3 text-[11px]", BADGE_TEXT.ok)}>
            <GitMerge aria-hidden className="h-3 w-3 shrink-0 animate-pulse" />
            <span className="truncate">{t("analysis.sidebar.merging")}</span>
          </p>
        ) : null}
        {queuedMergeOrder ? (
          <p className={cn("flex items-start gap-2 pb-1.5 pl-9 pr-3 text-[11px]", BADGE_TEXT.info)}>
            <GitMerge aria-hidden className="mt-px h-3 w-3 shrink-0" />
            <span>{t("card.mergeQueued", { target: queuedMergeOrder.target })}</span>
          </p>
        ) : null}
        {review ? (
          // A link of its own into the same card, but WITH the review panel open (`?review=1`). A
          // plain click is handled in-app and only ever opens; Cmd/Ctrl/Shift/middle-click keep the
          // browser's new tab.
          <a
            href={cardHref(card.projectId, card.id, { review: true })}
            title={t(reviewHintKey, { num: review.prNumber })}
            onClick={(e) => {
              if (isNewTabClick(e)) return;
              e.preventDefault();
              if (longPress.swallowClick()) return;
              onOpenReview();
            }}
            className={cn(
              "flex w-full items-center gap-2 pb-1.5 pl-9 pr-3 text-left text-[11px] [-webkit-touch-callout:none] hover:underline",
              // The colour of the review's pill: ready green, working orange, impasse blue, merged quiet.
              BADGE_TEXT[pill.tone],
            )}
          >
            {/* The arrow takes the card's state-icon slot, so the line starts under the title. */}
            <span aria-hidden className="inline-flex w-3 shrink-0 justify-center">
              ↳
            </span>
            <span className="truncate">
              PR #{review.prNumber} · {reviewSidePrefix}{t(pill.key, pill.vars)}
            </span>
          </a>
        ) : null}
      </div>
      <ContextMenu
        point={point}
        items={items}
        ariaLabel={t("card.actionsFor", { title: card.title })}
        onClose={close}
      />
    </>
  );
}

/* ------------------------------------------------------------- drag maths */

// The maths of dropping between two rows is the same here and on the kanban, so it lives in
// `lib/board` and both read it from there. Re-exported because this is where it was first written.
export { gapToPosition, isBelowMidpoint };

