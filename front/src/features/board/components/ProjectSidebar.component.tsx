import * as React from "react";
import { Check, ChevronDown, ChevronUp, FolderGit2, GitPullRequest, MoreHorizontal, Plus, Share2, Trash2, UserCheck } from "lucide-react";
import { cn, isNewTabClick } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { Logo } from "@/components/Logo";
import { AccountRow } from "@/components/AccountRow";
import { locationHref, projectHref } from "@/features/board/lib/board";
import { ConversationList } from "@/features/board/components/ConversationList.component";
import { ShareDialog } from "@/features/board/components/ShareDialog";
import { ProjectPrsDialog } from "@/features/board/components/ProjectPrsDialog";
import { CentralEntry } from "@/features/central/components/CentralEntry.component";
import { ProjectDeciderDialog } from "@/features/central/components/ProjectDeciderDialog.component";
import type { BoardProject } from "@/features/board/api";
import { useT } from "@/i18n";

export function ProjectSidebar({
  projects,
  selectedProjectId,
  selectedCardId,
  centralOpen,
  mobileOpen,
  onCloseMobile,
  onSelectProject,
  onOpenCard,
  onOpenCentral,
  onOpenReview,
  onReorder,
  onNewProject,
  onNewConversation,
  onDeleteProject,
  canManage,
  onShowAllProjects,
  onClosePane,
  inline = false,
  brandAction,
}: {
  projects: BoardProject[];
  selectedProjectId: string | null;
  selectedCardId: string | null;
  centralOpen: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectProject: (projectId: string) => void;
  onOpenCard: (projectId: string, cardId: string) => void;
  onOpenCentral: (projectId: string) => void;
  onOpenReview: (projectId: string, cardId: string) => void;
  onReorder: (projectId: string, position: number) => void;
  onNewProject: () => void;
  onNewConversation?: () => void;
  onDeleteProject: (project: BoardProject) => void;
  canManage: boolean;
  onShowAllProjects: () => void;
  onClosePane?: (cardId: string) => void;
  inline?: boolean;
  brandAction?: React.ReactNode;
}) {
  const t = useT();
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null;

  return (
    <>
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
            ? "panel flex h-[calc(100dvh-1.5rem)] w-full min-w-0 shrink-0 flex-col overflow-hidden"
            : cn(
                "panel fixed inset-y-0 left-0 z-40 flex w-80 max-w-[85vw] shrink-0 flex-col overflow-hidden shadow-2xl transition-transform duration-200 ease-out",
                "lg:sticky lg:top-0 lg:z-auto lg:h-[calc(100vh-1.5rem)] lg:w-80 lg:max-w-none xl:w-[22rem] lg:translate-x-0 lg:shadow-none lg:transition-none",
                mobileOpen ? "translate-x-0" : "-translate-x-full",
              ),
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 py-2.5 pl-3 pr-1.5">
          <a
            href={locationHref({ projectId: null, cardId: null })}
            aria-label={t("sidebar.allProjects")}
            title={t("sidebar.allProjects")}
            onClick={(event) => {
              if (isNewTabClick(event)) return;
              event.preventDefault();
              onShowAllProjects();
            }}
            className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Logo size="side" />
          </a>
          {brandAction}
        </div>

        <ProjectSwitcher
          selectedProject={selectedProject}
          projects={projects}
          onSelect={onSelectProject}
          onShowAll={onShowAllProjects}
          onNewProject={onNewProject}
          onReorder={onReorder}
          onDeleteProject={onDeleteProject}
          onOpenCard={onOpenCard}
          canManage={canManage}
        />

        {selectedProject ? (
          <CentralEntry projectId={selectedProject.id} active={centralOpen} onOpen={() => onOpenCentral(selectedProject.id)} />
        ) : null}

        <ConversationList
          projects={projects}
          selectedProjectId={selectedProject ? selectedProject.id : null}
          activeCardId={selectedCardId}
          canManage={canManage}
          onOpenCard={onOpenCard}
          onOpenReview={onOpenReview}
          onNewConversation={onNewConversation}
          onClosePane={onClosePane}
        />

        <AccountRow />
      </nav>
    </>
  );
}

function ProjectSwitcher({
  selectedProject,
  projects,
  onSelect,
  onShowAll,
  onNewProject,
  onReorder,
  onDeleteProject,
  onOpenCard,
  canManage,
}: {
  selectedProject: BoardProject | null;
  projects: BoardProject[];
  onSelect: (projectId: string) => void;
  onShowAll: () => void;
  onNewProject: () => void;
  onReorder: (projectId: string, position: number) => void;
  onDeleteProject: (project: BoardProject) => void;
  onOpenCard: (projectId: string, cardId: string) => void;
  canManage: boolean;
}) {
  const t = useT();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [pullRequestsOpen, setPullRequestsOpen] = React.useState(false);
  const [deciderOpen, setDeciderOpen] = React.useState(false);
  const selectedIndex = selectedProject ? projects.findIndex((project) => project.id === selectedProject.id) : -1;
  const iconButtonClass = "h-11 w-11 shrink-0 text-muted-foreground hover:text-foreground lg:h-7 lg:w-7";

  return (
    <div className="flex shrink-0 items-center gap-0.5 border-b border-border/60 py-1 pl-1.5 pr-1.5">
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild aria-label={t("sidebar.switchProject")} title={t("sidebar.switchProject")}>
          <a
            href={locationHref({ projectId: selectedProject ? selectedProject.id : null, cardId: null })}
            role="button"
            onPointerDown={(event) => {
              if (event.button === 0 && isNewTabClick(event)) event.preventDefault();
            }}
            onClick={(event) => {
              if (!isNewTabClick(event)) event.preventDefault();
            }}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left lg:min-h-0 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <FolderGit2 className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
              {selectedProject ? selectedProject.name : t("sidebar.allProjects")}
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </a>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[60vh] w-64 overflow-y-auto">
          <DropdownMenuItem onSelect={onShowAll} className="gap-2">
            <Check className={cn("h-3.5 w-3.5 shrink-0", selectedProject ? "opacity-0" : "opacity-100")} />
            {t("sidebar.allProjects")}
          </DropdownMenuItem>
          {projects.map((project) => (
            <DropdownMenuItem key={project.id} asChild className="gap-2">
              <a
                href={projectHref(project.id)}
                onClick={(event) => {
                  setMenuOpen(false);
                  if (isNewTabClick(event)) return;
                  event.preventDefault();
                  if (project.id !== selectedProject?.id) onSelect(project.id);
                }}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", project.id === selectedProject?.id ? "opacity-100" : "opacity-0")} />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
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

      {selectedProject && canManage ? (
        <Button
          variant="ghost"
          size="icon"
          className={iconButtonClass}
          aria-label={t("sidebar.shareProject", { name: selectedProject.name })}
          title={t("sidebar.shareProject", { name: selectedProject.name })}
          onClick={() => setShareOpen(true)}
        >
          <Share2 className="h-3.5 w-3.5" />
        </Button>
      ) : null}
      {selectedProject?.repoFullName ? (
        <Button
          variant="ghost"
          size="icon"
          className={iconButtonClass}
          aria-label={t("sidebar.projectPrs", { name: selectedProject.name })}
          title={t("sidebar.projectPrs", { name: selectedProject.name })}
          onClick={() => setPullRequestsOpen(true)}
        >
          <GitPullRequest className="h-3.5 w-3.5" />
        </Button>
      ) : null}
      {selectedProject && canManage ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={iconButtonClass}
              aria-label={t("sidebar.actionsForProject", { name: selectedProject.name })}
              title={t("sidebar.actionsForProject", { name: selectedProject.name })}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {selectedIndex > 0 ? (
              <DropdownMenuItem onSelect={() => onReorder(selectedProject.id, selectedIndex - 1)} className="gap-2">
                <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                {t("sidebar.moveUp")}
              </DropdownMenuItem>
            ) : null}
            {selectedIndex < projects.length - 1 ? (
              <DropdownMenuItem onSelect={() => onReorder(selectedProject.id, selectedIndex + 1)} className="gap-2">
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                {t("sidebar.moveDown")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => setDeciderOpen(true)} className="gap-2">
              <UserCheck className="h-3.5 w-3.5 shrink-0" />
              {t("definitionRequest.decider.menu")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onDeleteProject(selectedProject)} className="gap-2 text-destructive focus:text-destructive">
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              {t("sidebar.deleteProject")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {selectedProject && shareOpen ? (
        <ShareDialog kind="project" targetId={selectedProject.id} title={selectedProject.name} open onOpenChange={setShareOpen} />
      ) : null}
      {selectedProject && deciderOpen ? <ProjectDeciderDialog project={selectedProject} open onOpenChange={setDeciderOpen} /> : null}
      {selectedProject && pullRequestsOpen ? (
        <ProjectPrsDialog
          projectId={selectedProject.id}
          open
          onOpenChange={setPullRequestsOpen}
          onOpenCard={(cardId) => onOpenCard(selectedProject.id, cardId)}
        />
      ) : null}
    </div>
  );
}
