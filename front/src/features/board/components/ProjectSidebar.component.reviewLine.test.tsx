import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import type { BoardCard } from "@/features/board/api";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import { renderProjectSidebarWithMockedApi } from "@/test/renderProjectSidebar";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

function createCard(cardId: string, title: string, review?: BoardCard["review"]): BoardCard {
  return {
    id: cardId, projectId: "p1", title, column: "working", position: 0, base: "dev", tmuxSession: `card-${cardId}`,
    worktreeSlug: cardId, createdAt: 1, openedAt: 2, ...(review ? { review } : {}),
  };
}

const FIXING_CARD = createCard("c1", "realtime", { id: "r1", prNumber: 552, phase: "fixing", round: 2 });
const FIXING_LINE = "PR #552 · rodada 2/3";

function findRowOf(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>("[data-conversation-row]");
}

describe("ProjectSidebar — a linha do PR embaixo da conversa", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    setLanguage("pt-BR");
  });
  afterEach(() => {
    cleanup();
    setLanguage("en");
    localStorage.removeItem(LANGUAGE_KEY);
  });

  it("conversa com revisão mostra a linha do PR com o estado, na cor da fase", async () => {
    renderProjectSidebarWithMockedApi([
      FIXING_CARD,
      createCard("c2", "pedidos", { id: "r2", prNumber: 553, phase: "ready", round: 1 }),
      createCard("c3", "estoque", { id: "r3", prNumber: 551, phase: "impasse", round: 3 }),
      createCard("c4", "antigo", { id: "r4", prNumber: 550, phase: "merged", round: 2 }),
      createCard("c5", "sem pr"),
    ]);

    const fixing = await screen.findByRole("link", { name: FIXING_LINE });
    expect(screen.getByRole("link", { name: "PR #553 · pronto pra merge" })).toHaveClass("text-emerald-400");
    expect(fixing).toHaveClass("text-amber-400");
    expect(screen.getByRole("link", { name: "PR #551 · impasse" })).toHaveClass("text-sky-400");
    expect(screen.getByRole("link", { name: "PR #550 · mergeado" })).toHaveClass("text-muted-foreground");

    expect(findRowOf(fixing)).toBe(findRowOf(screen.getByRole("link", { name: "realtime" })));
    expect(screen.getAllByRole("link", { name: /^PR #/ })).toHaveLength(4);
    expect(findRowOf(screen.getByRole("link", { name: "sem pr" }))?.querySelectorAll("a")).toHaveLength(1);
  });

  it("dúvida esperando o revisor humano: a linha diz aguardando decisão, em azul", async () => {
    renderProjectSidebarWithMockedApi([
      createCard("c1", "realtime", { id: "r1", prNumber: 552, phase: "reviewing", round: 1, pendingQuestions: 1 }),
    ]);
    expect(await screen.findByRole("link", { name: "PR #552 · aguardando decisão" })).toHaveClass("text-sky-400");
  });

  it("revisão cancelada não deixa linha", async () => {
    renderProjectSidebarWithMockedApi([createCard("c1", "realtime", { id: "r1", prNumber: 552, phase: "cancelled", round: 2 })]);
    await screen.findByRole("link", { name: "realtime" });
    expect(screen.queryByRole("link", { name: /^PR #/ })).toBeNull();
  });

  it("a linha é um link de verdade para a conversa com o painel da revisão", async () => {
    renderProjectSidebarWithMockedApi([FIXING_CARD]);
    expect(await screen.findByRole("link", { name: FIXING_LINE })).toHaveAttribute("href", "?project=p1&card=c1&review=1");
    expect(screen.getByRole("link", { name: "realtime" })).toHaveAttribute("href", "?project=p1&card=c1");
  });

  it("clicar na linha do PR abre a conversa com o painel, sem o clique de abrir e fechar da conversa", async () => {
    const { props } = renderProjectSidebarWithMockedApi([FIXING_CARD]);
    const navigationWasLeftToTheBrowser = fireEvent.click(await screen.findByRole("link", { name: FIXING_LINE }));
    expect(navigationWasLeftToTheBrowser).toBe(false);
    expect(props.onOpenReview).toHaveBeenCalledWith("p1", "c1");
    expect(props.onOpenCard).not.toHaveBeenCalled();
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }])(
    "clique com %o na linha deixa o navegador abrir outra aba",
    async (modifier) => {
      const { props } = renderProjectSidebarWithMockedApi([FIXING_CARD]);
      expect(fireEvent.click(await screen.findByRole("link", { name: FIXING_LINE }), modifier)).toBe(true);
      expect(props.onOpenReview).not.toHaveBeenCalled();
    },
  );

  it("clicar no título continua abrindo a conversa, sem painel", async () => {
    const { props } = renderProjectSidebarWithMockedApi([FIXING_CARD]);
    fireEvent.click(await screen.findByRole("link", { name: "realtime" }));
    expect(props.onOpenCard).toHaveBeenCalledWith("p1", "c1");
    expect(props.onOpenReview).not.toHaveBeenCalled();
  });

  it("o botão direito na linha abre o menu da conversa, o mesmo do título", async () => {
    renderProjectSidebarWithMockedApi([FIXING_CARD]);
    fireEvent.contextMenu(await screen.findByRole("link", { name: FIXING_LINE }));
    expect(await screen.findByRole("menu", { name: "Ações de realtime" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Renomear/ })).toBeInTheDocument();
  });

  it("a conversa aberta fica realçada com a linha do PR junto", async () => {
    renderProjectSidebarWithMockedApi([FIXING_CARD], { selectedCardId: "c1" });
    const title = await screen.findByRole("link", { name: "realtime" });
    expect(title).toHaveAttribute("aria-current", "true");
    expect(findRowOf(title)?.className).toMatch(/bg-primary/);
    expect(findRowOf(title)).toContainElement(screen.getByRole("link", { name: FIXING_LINE }));
  });
});
