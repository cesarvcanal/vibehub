import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import type { BoardCard } from "@/features/board/api";
import type { ReviewSummary } from "@/api/types";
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

const createCardWithReview = (cardId: string, title: string, review: ReviewSummary): BoardCard => ({
  id: cardId, projectId: "p1", title, column: "waiting", openedAt: 1, tmuxSession: `vh-${cardId}`, worktreeSlug: cardId, createdAt: 1, review,
});

const createReviewOf633 = (over: Partial<ReviewSummary> = {}): ReviewSummary => ({ id: "r-633", prNumber: 633, phase: "reviewing", round: 1, ...over });

describe("ProjectSidebar — linha da revisão de um PR anexado", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    setLanguage("pt-BR");
  });
  afterEach(() => {
    localStorage.removeItem(LANGUAGE_KEY);
    setLanguage("en");
  });

  it("caso real (PR #633): o card que anexou diz que acompanha e o de correção diz que corrige, em vez de duas 'rodada 1/3' iguais", async () => {
    renderProjectSidebarWithMockedApi([
      createCardWithReview("hub", "PR #633", createReviewOf633({ side: "hub" })),
      createCardWithReview("fix", "Correção PR #633", createReviewOf633({ side: "author" })),
    ]);
    expect(await screen.findByText("PR #633 · acompanha · rodada 1/3")).toBeInTheDocument();
    expect(screen.getByText("PR #633 · corrige · rodada 1/3")).toBeInTheDocument();
    expect(screen.getByTitle(/^Este card anexou o PR #633 e só acompanha/)).toBeInTheDocument();
    expect(screen.getByTitle(/^Este card corrige o PR #633/)).toBeInTheDocument();
  });

  it("revisão do PR do próprio card continua sem papel na linha", async () => {
    renderProjectSidebarWithMockedApi([createCardWithReview("own", "login", createReviewOf633())]);
    expect(await screen.findByText("PR #633 · rodada 1/3")).toBeInTheDocument();
    expect(screen.getByTitle("Abrir a revisão do PR #633")).toBeInTheDocument();
  });
});
