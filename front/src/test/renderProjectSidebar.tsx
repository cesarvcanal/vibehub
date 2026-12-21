import type { ComponentProps } from "react";
import { vi } from "vitest";
import { ProjectSidebar } from "@/features/board/components/ProjectSidebar.component";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { get } from "@/lib/api";
import { renderApp, setupState } from "@/test/render";

export const SIDEBAR_PROJECT: BoardProject = { id: "p1", name: "storefront", repoFullName: "acme/storefront", baseBranch: "prod", position: 0, createdAt: 1 };

type SidebarProps = ComponentProps<typeof ProjectSidebar>;

interface SidebarScenario {
  projects?: BoardProject[];
  selectedProjectId?: string | null;
  selectedCardId?: string | null;
  role?: "owner" | "member";
  userId?: string;
  doneRetentionDays?: number;
  draftCardIds?: string[];
  props?: Partial<SidebarProps>;
}

export function mockSidebarApi(
  cards: BoardCard[] | Error, scenario: Pick<SidebarScenario, "role" | "userId" | "doneRetentionDays" | "draftCardIds"> = {},
): void {
  const serveCards = (servedCards: BoardCard[]) => (cards instanceof Error ? Promise.reject(cards) : Promise.resolve({ cards: servedCards }));
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: scenario.userId ?? "u1", username: "sam", role: scenario.role ?? "owner" } });
    if (url === "/features") return Promise.resolve({ doneRetentionDays: scenario.doneRetentionDays ?? 0 });
    if (url === "/cards") return serveCards(cards instanceof Error ? [] : cards);
    const projectCards = /^\/projects\/([^/]+)\/cards$/.exec(url);
    if (projectCards) return serveCards(cards instanceof Error ? [] : cards.filter((card) => card.projectId === projectCards[1]));
    if (/^\/projects\/[^/]+\/prs$/.test(url)) return Promise.resolve({ pulls: [] });
    if (url === "/accounts") return Promise.resolve({ accounts: [{ slug: "team", name: "Team", createdAt: 1 }], defaultLabel: "Runner" });
    if (url === "/me/definition-requests/drafts") return Promise.resolve({ cardIds: scenario.draftCardIds ?? [] });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

export function renderProjectSidebarWithMockedApi(cards: BoardCard[] | Error, scenario: SidebarScenario = {}) {
  const projects = scenario.projects ?? [SIDEBAR_PROJECT];
  const role = scenario.role ?? "owner";
  const selectedProjectId = scenario.selectedProjectId === undefined ? SIDEBAR_PROJECT.id : scenario.selectedProjectId;
  mockSidebarApi(cards, scenario);
  const props: SidebarProps = {
    projects,
    selectedProjectId,
    selectedCardId: scenario.selectedCardId ?? null,
    centralOpen: false,
    mobileOpen: false,
    onCloseMobile: vi.fn(),
    onSelectProject: vi.fn(),
    onOpenCard: vi.fn(),
    onOpenCentral: vi.fn(),
    onOpenReview: vi.fn(),
    onReorder: vi.fn(),
    onNewProject: vi.fn(),
    onNewConversation: role === "owner" ? vi.fn() : undefined,
    onDeleteProject: vi.fn(),
    canManage: role === "owner",
    onShowAllProjects: vi.fn(),
    onClosePane: vi.fn(),
    ...scenario.props,
  };
  return { props, ...renderApp(<ProjectSidebar {...props} />) };
}
