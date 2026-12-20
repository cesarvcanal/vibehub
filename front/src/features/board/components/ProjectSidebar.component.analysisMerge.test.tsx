import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import type { BoardCard } from "@/features/board/api";
import { renderProjectSidebarWithMockedApi } from "@/test/renderProjectSidebar";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const analysisCard = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: "c1", projectId: "p1", title: "Análise PR #649", column: "waiting", openedAt: 1, tmuxSession: "vh-c1", worktreeSlug: "analise-649", createdAt: 1, ...over,
});

describe("ProjectSidebar — merge da análise rodando no card", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    setLanguage("pt-BR");
  });
  afterEach(() => {
    localStorage.removeItem(LANGUAGE_KEY);
    setLanguage("en");
  });

  it("card com analysisMerging mostra a linha verde de merge rodando, fora do painel", async () => {
    renderProjectSidebarWithMockedApi([analysisCard({ analysisMerging: true })]);
    expect(await screen.findByText("Análise PR #649")).toBeInTheDocument();
    expect(screen.getByText("mergeando o PR…")).toBeInTheDocument();
  });

  it("card sem merge rodando não mostra a linha", async () => {
    renderProjectSidebarWithMockedApi([analysisCard()]);
    expect(await screen.findByText("Análise PR #649")).toBeInTheDocument();
    expect(screen.queryByText("mergeando o PR…")).not.toBeInTheDocument();
  });

  it("card com ordem de merge guardada esperando a verificação diz que o merge está na fila e para qual branch", async () => {
    renderProjectSidebarWithMockedApi([analysisCard({
      mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 },
    })]);
    expect(await screen.findByText("Análise PR #649")).toBeInTheDocument();
    expect(screen.getByText("merge em main na fila: sai quando a verificação do PR passar")).toBeInTheDocument();
  });

  it("card sem ordem de merge guardada não mostra a linha da fila", async () => {
    renderProjectSidebarWithMockedApi([analysisCard()]);
    expect(await screen.findByText("Análise PR #649")).toBeInTheDocument();
    expect(screen.queryByText(/na fila: sai quando/)).not.toBeInTheDocument();
  });
});
