import { vi } from "vitest";
import { ProjectSidebar } from "@/features/board/components/ProjectSidebar";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { get } from "@/lib/api";
import { renderApp, setupState } from "@/test/render";

const SIDEBAR_PROJECT: BoardProject = { id: "p1", name: "erp-aux", baseBranch: "prod", position: 0, createdAt: 1 };

export function renderProjectSidebarWithMockedApi(cards: BoardCard[]) {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "mussa", role: "owner" } });
    if (url === `/projects/${SIDEBAR_PROJECT.id}/cards`) return Promise.resolve({ cards });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  renderApp(
    <ProjectSidebar
      projects={[SIDEBAR_PROJECT]}
      selectedProjectId={SIDEBAR_PROJECT.id}
      selectedCardId={null}
      mobileOpen={false}
      onCloseMobile={vi.fn()}
      onSelectProject={vi.fn()}
      onOpenCard={vi.fn()}
      onReorder={vi.fn()}
      onNewProject={vi.fn()}
      onNewCard={vi.fn()}
      onDeleteProject={vi.fn()}
    />,
  );
}
