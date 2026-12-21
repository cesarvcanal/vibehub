import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReviewSummary } from "@/api/types";
import type { BoardCard } from "@/features/board/api";
import { ConversationNotices } from "@/features/board/components/ConversationNotices.component";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";

const MINUTE_MS = 60_000;

function createCard(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "c1", projectId: "p1", title: "realtime", column: "waiting", position: 0, base: "dev",
    tmuxSession: "card-c1", worktreeSlug: "c1", createdAt: 1, openedAt: 2, ...overrides,
  };
}

function createReview(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
  return { id: "r1", prNumber: 552, phase: "fixing", round: 2, ...overrides };
}

function renderNotices(card: BoardCard, doneRetentionDays?: number) {
  const onOpenReview = vi.fn();
  const view = render(<ConversationNotices card={card} doneRetentionDays={doneRetentionDays} onOpenReview={onOpenReview} />);
  return { onOpenReview, ...view };
}

describe("ConversationNotices — os avisos da conversa aberta, que saíram da linha da lista", () => {
  it("a conversa sem aviso nenhum não ocupa espaço na tela", () => {
    const { container } = renderNotices(createCard());
    expect(container).toBeEmptyDOMElement();
  });

  it("o resumo que o agente deixou ao declarar o estado aparece em texto", () => {
    renderNotices(createCard({ status: "waiting", declaredState: "needs_me", declaredSummary: "qual branch?" }));
    expect(screen.getByTestId("conversation-notices")).toHaveTextContent("qual branch?");
  });

  it("a conversa que vai pausar quando o agente ficar livre diz isso", () => {
    renderNotices(createCard({ column: "paused", status: "working" }));
    expect(screen.getByTestId("conversation-notices")).toHaveTextContent("Pausing when idle…");
  });

  it("a conversa já pausada de fato não diz que está pausando", () => {
    const { container } = renderNotices(createCard({ column: "paused", pausedAt: 3 }));
    expect(container).toBeEmptyDOMElement();
  });

  it("o merge da análise rodando aparece em texto", () => {
    renderNotices(createCard({ analysisMerging: true }));
    expect(screen.getByTestId("conversation-notices")).toHaveTextContent("merging the PR…");
  });

  it("a conversa concluída diz em quanto tempo o servidor apaga o card", () => {
    const now = Date.now();
    renderNotices(createCard({ column: "done", doneAt: now - 60 * MINUTE_MS, openedAt: 1 }), 1);
    expect(screen.getByTestId("conversation-notices")).toHaveTextContent(/Deleted in 2[23] h/);
  });

  it("o prazo de exclusão acompanha o relógio com a conversa aberta, sem esperar outra atualização", () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      renderNotices(createCard({ column: "done", doneAt: now - (23 * 60 - 1) * MINUTE_MS, openedAt: 1 }), 1);
      expect(screen.getByTestId("conversation-notices")).toHaveTextContent("Deleted in 1 h");
      act(() => {
        vi.advanceTimersByTime(2 * MINUTE_MS);
      });
      expect(screen.getByTestId("conversation-notices")).toHaveTextContent("Deleted in 59 min");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, BoardCard, number | undefined]>([
    ["em andamento", createCard(), 1],
    ["concluída que voltou a trabalhar", createCard({ column: "done", doneAt: 5, openedAt: 1, status: "working" }), 1],
    ["concluída numa instalação que não apaga cards", createCard({ column: "done", doneAt: 5, openedAt: 1 }), 0],
    ["concluída sem o prazo ter chegado do servidor", createCard({ column: "done", doneAt: 5, openedAt: 1 }), undefined],
  ])("a conversa %s não mostra prazo de exclusão", (_label, card, doneRetentionDays) => {
    const { container } = renderNotices(card, doneRetentionDays);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ConversationNotices — a linha da revisão do PR", () => {
  it.each<[string, Partial<ReviewSummary>, string, string]>([
    ["em correção", { phase: "fixing", round: 2 }, "PR #552 · round 2/3", "text-amber-400"],
    ["pronta", { phase: "ready", round: 1 }, "PR #552 · ready to merge", "text-emerald-400"],
    ["em impasse", { phase: "impasse", round: 3 }, "PR #552 · impasse", "text-sky-400"],
    ["mergeada", { phase: "merged", round: 2 }, "PR #552 · merged", "text-muted-foreground"],
    ["com dúvida esperando uma pessoa", { phase: "reviewing", round: 1, pendingQuestions: 1 }, "PR #552 · awaiting decision", "text-sky-400"],
    ["pronta com o agente do autor trabalhando", { phase: "ready", round: 1, authorWorking: true }, "PR #552 · AI working on it", "text-amber-400"],
    ["parada porque o repositório não tem a verificação", { phase: "ready", round: 1, mergeGateState: "noVerifyScript" }, "PR #552 · Repo without verify:changed", "text-destructive"],
    ["parada porque a verificação falhou", { phase: "ready", round: 1, mergeGateState: "failed" }, "PR #552 · merge checks failed", "text-destructive"],
    ["do card que só acompanha o PR", { phase: "reviewing", round: 1, side: "hub" }, "PR #552 · follows · round 1/3", "text-amber-400"],
    ["do card que corrige o PR", { phase: "reviewing", round: 1, side: "author" }, "PR #552 · fixes · round 1/3", "text-amber-400"],
  ])("a revisão %s aparece como %s, na cor da fase", (_label, review, line, toneClass) => {
    renderNotices(createCard({ review: createReview(review) }));
    expect(screen.getByRole("link", { name: line })).toHaveClass(toneClass);
  });

  it("a revisão do PR que já tem o bloco dele acima do campo de mensagem não se repete nos avisos", () => {
    const openPr = { number: 552, url: "https://github.com/acme/storefront/pull/552", base: "dev", branch: "card/realtime", openedAt: 1 };
    const { container } = renderNotices(createCard({ prs: [openPr], review: createReview({ phase: "ready", mergeGateState: "noVerifyScript" }) }));
    expect(container).toBeEmptyDOMElement();
  });

  it("a revisão do PR já mergeado, que saiu dos blocos da conversa, continua nos avisos", () => {
    const mergedPr = { number: 552, url: "https://github.com/acme/storefront/pull/552", base: "dev", branch: "card/realtime", openedAt: 1, mergedAt: 2 };
    renderNotices(createCard({ prs: [mergedPr], review: createReview({ phase: "merged" }) }));
    expect(screen.getByRole("link", { name: "PR #552 · merged" })).toBeInTheDocument();
  });

  it("a revisão cancelada não deixa linha", () => {
    const { container } = renderNotices(createCard({ review: createReview({ phase: "cancelled" }) }));
    expect(container).toBeEmptyDOMElement();
  });

  it("a linha é um link de verdade para a conversa com o painel da revisão, e a dica diz o que ela abre", () => {
    renderNotices(createCard({ review: createReview() }));
    const reviewLink = screen.getByRole("link", { name: "PR #552 · round 2/3" });
    expect(reviewLink).toHaveAttribute("href", "?project=p1&card=c1&review=1");
    expect(reviewLink).toHaveAttribute("title", "Open the review of PR #552");
  });

  it("a dica da linha do card que só acompanha o PR explica o papel dele", () => {
    renderNotices(createCard({ review: createReview({ side: "hub" }) }));
    expect(screen.getByTitle(/^This card attached PR #552 and only follows it/)).toBeInTheDocument();
  });

  it("o clique simples abre o painel da revisão sem deixar o navegador recarregar a página", () => {
    const { onOpenReview } = renderNotices(createCard({ review: createReview() }));
    const navigationWasLeftToTheBrowser = fireEvent.click(screen.getByRole("link", { name: "PR #552 · round 2/3" }));
    expect(navigationWasLeftToTheBrowser).toBe(false);
    expect(onOpenReview).toHaveBeenCalledTimes(1);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }])(
    "o clique com %o deixa o navegador abrir outra aba",
    (modifier) => {
      const { onOpenReview } = renderNotices(createCard({ review: createReview() }));
      expect(fireEvent.click(screen.getByRole("link", { name: "PR #552 · round 2/3" }), modifier)).toBe(true);
      expect(onOpenReview).not.toHaveBeenCalled();
    },
  );
});

describe("ConversationNotices — em português", () => {
  afterEach(() => {
    cleanup();
    setLanguage("en");
    localStorage.removeItem(LANGUAGE_KEY);
  });

  it("os avisos saem traduzidos", () => {
    setLanguage("pt-BR");
    renderNotices(createCard({ column: "paused", status: "working", analysisMerging: true, review: createReview({ mergeGateState: "noVerifyScript", phase: "ready" }) }));
    const notices = screen.getByTestId("conversation-notices");
    expect(notices).toHaveTextContent("Pausando quando ficar livre…");
    expect(notices).toHaveTextContent("mergeando o PR…");
    expect(screen.getByRole("link", { name: "PR #552 · Repo sem verify:changed" })).toBeInTheDocument();
  });
});
