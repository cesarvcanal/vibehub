import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderApp, setupState, testQueryClient } from "@/test/render";
import { cardBranchPrKey } from "@/features/github/hooks/useCardBranchPr.hook";
import { PrReviewBlock, PrReviewBlocks } from "@/features/review/components/PrReviewBlock.component";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import {
  ANALYSIS_DIMENSIONS, type AnalysisReadModel, type CardAnalysisResponse, type CardPr, type Review, type ReviewResponse, type ReviewSummary,
} from "@/api/types";

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const get = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...a: unknown[]) => get(...a),
  post: vi.fn(),
  del: vi.fn(),
  patch: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const PR: CardPr = {
  number: 553, url: "https://github.com/acme/erp/pull/553", base: "dev", branch: "card/pedidos", openedAt: 1,
};

function reviewOf(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
  return { id: "r1", prNumber: 553, phase: "fixing", round: 2, ...overrides };
}

/** The whole review, as `GET /cards/c1/review` answers it. */
function fullReview(overrides: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 553, phase: "fixing", round: 2, cardId: "c1", projectId: "p1",
    prUrl: PR.url, prBranch: PR.branch, base: "dev", reviewerUserId: "u-rev", authorUserId: "u1", mergerUserId: "u1",
    reviewerCardId: "rc1", findings: [], log: [], createdAt: 1, updatedAt: 2, ...overrides,
  };
}

const aptAnalysis: AnalysisReadModel = {
  analysis: {
    cardId: "c1", prUrl: PR.url, prNumber: 553, analysedSha: "b".repeat(40), stage: "done", summary: "s", refutedCount: 0, updatedAt: 1,
    dimensions: ANALYSIS_DIMENSIONS.map((key) => ({ key, status: "ran" as const })),
    findings: [{
      id: "f1", severity: "blocking", title: "t", problem: "p", fix: "x", proof: { kind: "scenario", ref: "a.ts:1" },
      dimension: "tests", status: "fixed", commit: "abc1234",
    }],
  },
  health: { correctness: "ok", security: "ok", performance: "ok", contracts: "ok", tests: "ok", repoRules: "ok" },
  verdict: "apt",
  previousRounds: [],
  canRequestRound: false,
  canMerge: false,
  merging: false,
  uncheckedDimensions: [],
  timeline: [],
};

/** What the server answers to the live read of the card's review; tests change it between polls. */
let live: ReviewResponse;
let reviewGets = 0;
const analysisServer: { answer: CardAnalysisResponse | Promise<CardAnalysisResponse>; reads: number } = { answer: { analysis: null }, reads: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  setLanguage("pt-BR");
  live = { review: null };
  reviewGets = 0;
  analysisServer.answer = { analysis: null };
  analysisServer.reads = 0;
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
    if (url === "/setup/state") return setupState();
    if (url === "/cards/c1/people") return { people: [{ id: "u1", username: "mussa", canReview: true }] };
    if (url === "/cards/c1/branch-pr") return { kind: null };
    if (url === "/cards/c1/analysis") {
      analysisServer.reads += 1;
      return analysisServer.answer;
    }
    if (url === "/cards/c1/review") {
      reviewGets += 1;
      return live;
    }
    throw new Error(`unexpected ${url}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  // Unmount BEFORE the language flips back: a mounted `useT()` would re-render outside act().
  cleanup();
  setLanguage("en");
  localStorage.removeItem(LANGUAGE_KEY);
});

describe("PrReviewBlock", () => {
  it("sem revisão mostra Pedir revisão", async () => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} onOpenPanel={() => {}} />);

    expect(screen.getByText("PR #553")).toBeInTheDocument();
    expect(screen.getByText("card/pedidos → dev")).toBeInTheDocument();
    expect(screen.getByText("sem revisão")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pedir revisão" })).toBeInTheDocument();
    // The PR number is a way out to GitHub, not the way into a panel that does not exist yet.
    expect(screen.getByRole("link", { name: /GitHub/ })).toHaveAttribute("href", PR.url);
  });

  it("no card de análise a PR não oferece Pedir revisão: o próprio card já é a análise dela", async () => {
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], pushBranch: PR.branch, status: "working" }} onOpenPanel={() => {}} />);

    expect(await screen.findByText("PR #553")).toBeInTheDocument();
    expect(await screen.findByText("analisando…")).toBeInTheDocument();
    expect(screen.queryByText("sem revisão")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pedir revisão" })).toBeNull();
  });

  it("card de análise parado diz carregando enquanto a leitura não chega, e sem relatório só depois que ela diz que não há", async () => {
    const answerRead: { current?: (answer: CardAnalysisResponse) => void } = {};
    analysisServer.answer = new Promise<CardAnalysisResponse>((resolve) => {
      answerRead.current = resolve;
    });
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], pushBranch: PR.branch, status: "waiting" }} onOpenPanel={() => {}} />);

    expect(await screen.findByText("Carregando")).toBeInTheDocument();
    expect(screen.queryByText("sem relatório")).toBeNull();

    act(() => answerRead.current?.({ analysis: null }));

    expect(await screen.findByText("sem relatório")).toBeInTheDocument();
    expect(screen.queryByText("Carregando")).toBeNull();
  });

  it("leitura da análise que falhou vira pílula de erro, nunca sem relatório", async () => {
    analysisServer.answer = Promise.reject(new Error("boom"));
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], pushBranch: PR.branch, status: "waiting" }} onOpenPanel={() => {}} />);

    expect(await screen.findByText("erro ao ler a análise")).toBeInTheDocument();
    expect(screen.queryByText("sem relatório")).toBeNull();
  });

  it("análise concluída e apta: a pílula conta os corrigidos e a linha abre o painel da análise", async () => {
    analysisServer.answer = aptAnalysis;
    const onOpenPanel = vi.fn();
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], pushBranch: PR.branch, status: "waiting" }} onOpenPanel={onOpenPanel} />);

    expect(await screen.findByText("apto · 1 corrigido")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /PR #553/ }));
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
  });

  it("quando o turno do card de análise termina, a pílula relê o relatório que ele acabou de gravar", async () => {
    const card = { id: "c1", prs: [PR], pushBranch: PR.branch };
    const view = renderApp(<PrReviewBlocks active card={{ ...card, status: "working" }} onOpenPanel={() => {}} />);
    expect(await screen.findByText("analisando…")).toBeInTheDocument();
    const readsWhileWorking = analysisServer.reads;

    analysisServer.answer = aptAnalysis;
    view.rerender(<PrReviewBlocks active card={{ ...card, status: "waiting" }} onOpenPanel={() => {}} />);

    expect(await screen.findByText("apto · 1 corrigido")).toBeInTheDocument();
    expect(analysisServer.reads).toBe(readsWhileWorking + 1);
  });

  it("Pedir revisão abre a janela de papéis para este PR", async () => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} onOpenPanel={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Pedir revisão" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Pedir revisão do PR #553")).toBeInTheDocument();
  });

  it("fechar a janela volta ao bloco, que continua pedindo revisão", async () => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} onOpenPanel={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Pedir revisão" }));
    const dialog = await screen.findByRole("dialog");

    await userEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Pedir revisão" })).toBeInTheDocument();
  });

  it("em revisão mostra rodada 2/3 e abre o painel ao clicar", async () => {
    const onOpenPanel = vi.fn();
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf()} onOpenPanel={onOpenPanel} />);

    expect(screen.getByText("rodada 2/3")).toBeInTheDocument();
    // A review already runs: the button to start one is gone, so there is no second review to ask for.
    expect(screen.queryByRole("button", { name: "Pedir revisão" })).toBeNull();
    expect(screen.queryByText("sem revisão")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /PR #553/ }));
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
    // Nothing but "open": the click event used to ride along and crash the panel (circular JSON).
    expect(onOpenPanel).toHaveBeenCalledWith();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a keyboard opens the panel too", async () => {
    const onOpenPanel = vi.fn();
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf()} onOpenPanel={onOpenPanel} />);

    screen.getByRole("button", { name: /PR #553/ }).focus();
    await userEvent.keyboard("{Enter}");

    expect(onOpenPanel).toHaveBeenCalledTimes(1);
  });

  it("the GitHub link does not open the panel", async () => {
    const onOpenPanel = vi.fn();
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf()} onOpenPanel={onOpenPanel} />);

    const link = screen.getByRole("link", { name: /GitHub/ });
    link.addEventListener("click", (e) => e.preventDefault()); // jsdom cannot navigate
    await userEvent.click(link);

    expect(onOpenPanel).not.toHaveBeenCalled();
  });

  it.each([
    [{ phase: "reviewing", round: 1 }, "rodada 1/3"],
    [{ phase: "reviewing", round: 1, pendingQuestions: 1 }, "aguardando decisão"],
    [{ phase: "ready", round: 2 }, "pronto pra merge"],
    [{ phase: "impasse", round: 3 }, "impasse"],
    [{ phase: "merged", round: 2 }, "mergeado"],
  ] as const)("the pill reads %j as %s", (state, label) => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf(state)} onOpenPanel={() => {}} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it.each([
    ["hub", "acompanha"],
    ["author", "corrige"],
  ] as const)("caso real (PR #633): no card com papel %s o bloco diz '%s' antes da rodada", (side, label) => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf({ phase: "reviewing", round: 1 })} side={side} onOpenPanel={() => {}} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText("rodada 1/3")).toBeInTheDocument();
    expect(screen.getByTitle(new RegExp(`^Este card ${side === "hub" ? "anexou" : "corrige"} o PR #553`))).toBeInTheDocument();
  });

  it("a cancelled review in a stale cache is no review: the block asks for one again", () => {
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf({ phase: "cancelled" })} onOpenPanel={() => {}} />);
    expect(screen.getByText("sem revisão")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pedir revisão" })).toBeInTheDocument();
  });

  it("an English install reads the same pills in English", () => {
    setLanguage("en");
    renderApp(<PrReviewBlock cardId="c1" pr={PR} review={reviewOf({ phase: "ready" })} onOpenPanel={() => {}} />);
    expect(screen.getByText("ready to merge")).toBeInTheDocument();
  });
});

describe("PrReviewBlocks", () => {
  const prs: CardPr[] = [
    { number: 10, url: "u10", base: "dev", branch: "card/a", openedAt: 100 },
    { number: 12, url: "u12", base: "prod", branch: "card/a", openedAt: 300 },
  ];

  /** Moves the fake clock inside act(): the reads it triggers land as state updates. */
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it("reads the review live: the board's summary says ready, the server is already on round 2 — and it keeps following", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    live = { review: fullReview({ phase: "reviewing", round: 2 }), working: { author: false, reviewer: true } };
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready", round: 1 }) }} onOpenPanel={() => {}} />);
    // Until the first read lands, the summary speaks; then the live review does.
    expect(await screen.findByText("rodada 2/3")).toBeInTheDocument();

    live = { review: fullReview({ phase: "ready", round: 2 }), working: { author: false, reviewer: false } };
    await tick(3_100);
    expect(await screen.findByText("pronto pra merge")).toBeInTheDocument();

    // The author's AI starts working on the ready PR: the block says so on the next read.
    live = { ...live, working: { author: true, reviewer: false } };
    await tick(10_100);
    expect(await screen.findByText("IA trabalhando")).toBeInTheDocument();
  });

  describe("perguntas da revisão no chat do autor", () => {
    const doubt = {
      id: "q1", severity: "question" as const, status: "open" as const, introducedInRound: 1,
      title: "A vaga reaberta devolve os reprovados?", answerOptions: ["Não devolve", "Devolve marcados"],
    };

    it.each<[string, Partial<Review>, boolean, boolean]>([
      ["no chat do card do autor, com dúvida pendente, pergunta", {}, true, true],
      ["sem o pedido do chat nativo, não pergunta", {}, false, false],
      ["no card que só acompanha o PR, não pergunta", { cardId: "c-outro" }, true, false],
      ["com a revisão pronta, não pergunta", { phase: "ready" }, true, false],
    ])("%s", async (_case, overrides, askDecisions, asks) => {
      live = { review: fullReview({ phase: "reviewing", findings: [doubt], ...overrides }), working: { author: false, reviewer: false } };
      renderApp(
        <PrReviewBlocks
          active
          card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "reviewing" }) }}
          onOpenPanel={() => {}}
          askDecisions={askDecisions}
        />,
      );
      await waitFor(() => expect(reviewGets).toBeGreaterThan(0));
      await screen.findByText(/PR #553/);

      if (asks) expect(await screen.findByRole("group", { name: doubt.title })).toBeInTheDocument();
      else expect(screen.queryByRole("group", { name: doubt.title })).toBeNull();
    });
  });

  it("clicar no PR revisado abre o painel sem levar o evento do clique junto (o painel quebrava em JSON circular)", async () => {
    live = { review: fullReview({ phase: "ready", round: 1 }), working: { author: false, reviewer: false } };
    const onOpenPanel = vi.fn();
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready", round: 1 }) }} onOpenPanel={onOpenPanel} />);
    await userEvent.click(await screen.findByRole("button", { name: /PR #553/ }));
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
    const arg = onOpenPanel.mock.calls[0]![0] as unknown;
    expect(arg === undefined || typeof arg === "number").toBe(true);
  });

  it.each<[NonNullable<ReviewSummary["mergeGateState"]>, string]>([
    ["running", "testando pro merge"],
    ["fixing", "IA corrigindo os testes"],
    ["failed", "testes do merge falharam"],
    ["conflict", "IA trazendo a base"],
    ["conflictFailed", "conflito com a base"],
    ["noVerifyScript", "Repo sem verify:changed"],
  ])("antes da primeira leitura, o PR pronto com a verificação do merge em %s diz isso, não pronto pra merge", (mergeGateState, label) => {
    get.mockImplementation(() => new Promise(() => {}));
    renderApp(
      <PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready", mergeGateState }) }} onOpenPanel={() => {}} />,
    );
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText("pronto pra merge")).not.toBeInTheDocument();
  });

  it("a leitura ao vivo com a verificação do merge reprovada no commit aprovado troca o pronto pra merge pelo estado da verificação", async () => {
    live = {
      review: fullReview({ phase: "ready", reviewedSha: "abc", mergeGate: { sha: "abc", state: "failed", at: 5, noVerifyScript: true } }),
      working: { author: false, reviewer: false },
    };
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready" }) }} onOpenPanel={() => {}} />);
    expect(await screen.findByText("Repo sem verify:changed")).toBeInTheDocument();
    expect(screen.queryByText("pronto pra merge")).not.toBeInTheDocument();
  });

  it("a leitura ao vivo com a verificação já aprovada vence o resumo antigo do quadro, que ainda dizia reprovada", async () => {
    live = {
      review: fullReview({ phase: "ready", reviewedSha: "abc", mergeGate: { sha: "abc", state: "passed", at: 5 } }),
      working: { author: false, reviewer: false },
    };
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready", mergeGateState: "failed" }) }} onOpenPanel={() => {}} />);
    expect(await screen.findByText("pronto pra merge")).toBeInTheDocument();
    expect(screen.queryByText("testes do merge falharam")).not.toBeInTheDocument();
  });

  it("no card que lê uma revisão por PR, a linha também diz o estado da verificação do merge", async () => {
    const attached: CardPr = { ...PR, attached: true, author: "octocat" };
    get.mockImplementation(async (url: string) => {
      if (url === "/cards/c1/branch-pr") return { kind: null };
      if (url === "/cards/c1/review?pr=553") {
        return { review: fullReview({ phase: "ready", reviewedSha: "abc", mergeGate: { sha: "abc", state: "failed", at: 5, exhausted: true } }), working: { author: false, reviewer: false } };
      }
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
      if (url === "/setup/state") return setupState();
      throw new Error(`unexpected ${url}`);
    });
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [attached], review: reviewOf({ phase: "ready" }) }} onOpenPanel={() => {}} />);
    expect(await screen.findByText("testes do merge falharam")).toBeInTheDocument();
    expect(screen.queryByText("pronto pra merge")).not.toBeInTheDocument();
  });

  it("before the first read, a ready PR whose author's AI is working already reads IA trabalhando (the board's summary)", () => {
    get.mockImplementation(() => new Promise(() => {})); // the live read never lands
    renderApp(
      <PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready", authorWorking: true }) }} onOpenPanel={() => {}} />,
    );
    expect(screen.getByText("IA trabalhando")).toBeInTheDocument();
  });

  it("a closed review stops reading; a card that never had one never reads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    live = { review: fullReview({ phase: "merged" }) };
    const view = renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "merged" }) }} onOpenPanel={() => {}} />);
    await waitFor(() => expect(reviewGets).toBe(1));
    await tick(10_000);
    expect(reviewGets).toBe(1);
    view.unmount();

    reviewGets = 0;
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR] }} onOpenPanel={() => {}} />);
    await tick(10_000);
    expect(reviewGets).toBe(0);
  });

  it("a cancelled live review gives the block back to the board's summary", async () => {
    live = { review: fullReview({ phase: "cancelled" }) };
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready" }) }} onOpenPanel={() => {}} />);
    await waitFor(() => expect(reviewGets).toBe(1));
    expect(screen.getByText("pronto pra merge")).toBeInTheDocument();
  });

  it("a closed live review loses to a NEWER review on the board's summary, and is read again to follow it", async () => {
    // r1 was merged on #10 and stopped being read.
    live = { review: fullReview({ id: "r1", prNumber: 10, phase: "merged" }) };
    const ui = (review: ReviewSummary) => <PrReviewBlocks active card={{ id: "c1", prs: [prs[1]], review }} onOpenPanel={() => {}} />;
    const view = renderApp(ui(reviewOf({ id: "r1", prNumber: 10, phase: "merged" })));
    await waitFor(() => expect(reviewGets).toBe(1));
    expect(await screen.findByText("sem revisão")).toBeInTheDocument();

    // someone asked a review of #12 elsewhere: the board's summary now carries r2
    live = { review: fullReview({ id: "r2", prNumber: 12, phase: "ready", round: 1 }) };
    view.rerender(ui(reviewOf({ id: "r2", prNumber: 12, phase: "reviewing", round: 1 })));
    // the summary speaks for #12 at once, not the stale merged r1...
    expect(screen.getByText("rodada 1/3")).toBeInTheDocument();
    // ...and the live read is taken again, so the block follows r2 without the board
    await waitFor(() => expect(reviewGets).toBe(2));
    expect(await screen.findByText("pronto pra merge")).toBeInTheDocument();
  });

  it("an OPEN live review still wins over an older summary (the live read lands before the board polls)", async () => {
    live = { review: fullReview({ id: "r2", prNumber: 12, phase: "reviewing", round: 1 }) };
    renderApp(
      <PrReviewBlocks active card={{ id: "c1", prs: [prs[1]], review: reviewOf({ id: "r1", prNumber: 12, phase: "ready", round: 3 }) }} onOpenPanel={() => {}} />,
    );
    expect(await screen.findByText("rodada 1/3")).toBeInTheDocument();
  });

  it("renders nothing for a card with no PR", () => {
    const { container } = renderApp(<PrReviewBlocks active card={{ id: "c1" }} onOpenPanel={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("one block per PR, the newest first", () => {
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs }} onOpenPanel={() => {}} />);
    const blocks = screen.getAllByTestId("pr-review-block");
    expect(blocks.map((b) => b.getAttribute("data-pr"))).toEqual(["12", "10"]);
  });

  it("the review pill goes to the PR it is about and only that one", () => {
    renderApp(
      <PrReviewBlocks active card={{ id: "c1", prs, review: reviewOf({ prNumber: 10 }) }} onOpenPanel={() => {}} />,
    );
    const [newer, older] = screen.getAllByTestId("pr-review-block");
    expect(within(newer).getByText("sem revisão")).toBeInTheDocument();
    expect(within(newer).getByRole("button", { name: "Pedir revisão" })).toBeInTheDocument();
    expect(within(older).getByText("rodada 2/3")).toBeInTheDocument();
  });

  it("a merged PR leaves the chat — what is left is what still needs a decision", () => {
    renderApp(
      <PrReviewBlocks
        active
        card={{ id: "c1", prs: [{ ...prs[0], mergedAt: 400 }, prs[1]], review: reviewOf({ prNumber: 12 }) }}
        onOpenPanel={() => {}}
      />,
    );
    expect(screen.getAllByTestId("pr-review-block").map((b) => b.getAttribute("data-pr"))).toEqual(["12"]);
  });

  it("the PR of the current merged review leaves too: no 'mergeado' block above the composer", () => {
    renderApp(
      <PrReviewBlocks
        active
        card={{ id: "c1", prs: [{ ...prs[0], mergedAt: 400 }, prs[1]], review: reviewOf({ prNumber: 10, phase: "merged" }) }}
        onOpenPanel={() => {}}
      />,
    );
    expect(screen.getAllByTestId("pr-review-block").map((b) => b.getAttribute("data-pr"))).toEqual(["12"]);
    expect(screen.queryByText("mergeado")).toBeNull();
  });

  it("the live read saying merged takes the block away before the board polls again", async () => {
    live = { review: fullReview({ phase: "merged" }) };
    const { container } = renderApp(
      <PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ phase: "ready" }) }} onOpenPanel={() => {}} />,
    );
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("card aberto de uma branch com PR mostra esse PR antes de entregar qualquer coisa", async () => {
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => (url === "/cards/c1/branch-pr"
      ? { kind: "sourceBranch", pr: { number: 46, title: "fix: issue 46", url: "https://github.com/acme/erp/pull/46", state: "open", head: "fix-issue-46", base: "dev" } }
      : await base(url)));
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [] }} onOpenPanel={() => {}} />);
    expect(await screen.findByTestId("branch-pr-line")).toHaveTextContent("#46");
  });

  it("PR da branch que o card já entregou aparece uma vez só, no bloco do PR", async () => {
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => (url === "/cards/c1/branch-pr"
      ? { kind: "workBranch", pr: { number: PR.number, title: "pedidos", url: PR.url, state: "open", head: PR.branch, base: PR.base } }
      : await base(url)));
    const queryClient = testQueryClient();
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR] }} onOpenPanel={() => {}} />, { queryClient });
    await waitFor(() => expect(queryClient.getQueryState(cardBranchPrKey("c1"))?.status).toBe("success"));
    expect(await screen.findByTestId("pr-review-block")).toHaveAttribute("data-pr", "553");
    expect(screen.queryByTestId("branch-pr-line")).toBeNull();
  });

  it("hands the card's actor to the dialog as the suggested author", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
      if (url === "/setup/state") return setupState();
      if (url === "/cards/c1/people") {
        return { people: [{ id: "u1", username: "mussa", canReview: true }, { id: "u2", username: "albert", canReview: true }] };
      }
      throw new Error(`unexpected ${url}`);
    });
    renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [prs[1]], actorUserId: "u2" }} onOpenPanel={() => {}} />);

    await userEvent.click(screen.getByRole("button", { name: "Pedir revisão" }));
    const author = (await screen.findByLabelText(/^Quem corrige/)) as HTMLSelectElement;
    await vi.waitFor(() => expect(author.value).toBe("u2"));
  });

  describe("vários PRs no card", () => {
    const attached = (n: number, openedAt = n): CardPr => ({
      number: n, url: `https://github.com/acme/erp/pull/${n}`, base: "dev", branch: `feat/pr-${n}`, openedAt, attached: true, author: "albert-gh",
    });
    /** What `GET /cards/c1/review?pr=N` answers, per PR. */
    let perPr: Record<number, ReviewResponse> = {};
    const prGets: number[] = [];

    beforeEach(() => {
      perPr = {};
      prGets.length = 0;
      localStorage.removeItem("vibehub.prList.folded.c1");
      const base = get.getMockImplementation()!;
      get.mockImplementation(async (url: string) => {
        const m = /^\/cards\/c1\/review\?pr=(\d+)$/.exec(url);
        if (m) {
          prGets.push(Number(m[1]));
          return perPr[Number(m[1])] ?? { review: null };
        }
        return await base(url);
      });
    });

    it("o cabeçalho não conta como pronto o PR aprovado com a verificação do merge reprovada, igual ao selo da linha dele", () => {
      get.mockImplementation(() => new Promise(() => {}));
      const failedGate = reviewOf({ id: "r7", prNumber: 7, phase: "ready", mergeGateState: "failed" });
      renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [attached(7), attached(8)], reviews: [failedGate] }} onOpenPanel={() => {}} />);
      const header = within(screen.getByTestId("pr-list")).getAllByRole("button")[0];
      expect(header).toHaveTextContent("2 PRs");
      expect(header).toHaveTextContent("1 aguardando decisão");
      expect(header).not.toHaveTextContent("pronto");
      expect(screen.getByText("testes do merge falharam")).toBeInTheDocument();
    });

    it("um PR só: o bloco de sempre, sem cabeçalho", () => {
      renderApp(<PrReviewBlocks active card={{ id: "c1", prs: [PR] }} onOpenPanel={() => {}} />);
      expect(screen.queryByTestId("pr-list")).toBeNull();
      expect(screen.getByTestId("pr-review-block")).toBeInTheDocument();
    });

    it("dois ou mais: cabeçalho com a contagem, lista que rola e recolhe, lembrada no aparelho", async () => {
      const card = {
        id: "c1", prs: [attached(598), attached(599), attached(600)],
        review: reviewOf({ id: "r9", prNumber: 600, phase: "ready" }),
        reviews: [reviewOf({ id: "r9", prNumber: 600, phase: "ready" }), reviewOf({ id: "r8", prNumber: 599, phase: "fixing" })],
      };
      const view = renderApp(<PrReviewBlocks active card={card} onOpenPanel={() => {}} />);
      const header = screen.getByRole("button", { name: /3 PRs/ });
      expect(header).toHaveTextContent("1 pronto · 1 em correção · 1 sem revisão");
      expect(header).toHaveAttribute("aria-expanded", "true");
      // the list has a ceiling and scrolls inside: the chat does not leave the screen
      expect(screen.getByTestId("pr-list-rows").className).toMatch(/max-h-\[8\.5rem\].*overflow-y-auto/);
      expect(screen.getAllByTestId("pr-review-block")).toHaveLength(3);

      await userEvent.click(header);
      expect(screen.queryByTestId("pr-list-rows")).toBeNull();
      expect(header).toHaveAttribute("aria-expanded", "false");
      view.unmount();
      renderApp(<PrReviewBlocks active card={card} onOpenPanel={() => {}} />);
      expect(screen.queryByTestId("pr-list-rows")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: /3 PRs/ }));
      expect(screen.getAllByTestId("pr-review-block")).toHaveLength(3);
    });

    it("cada linha lê a revisão DELA e abre o painel do PR dela; a sem revisão não lê nada", async () => {
      perPr = {
        600: { review: fullReview({ id: "r9", prNumber: 600, phase: "reviewing", round: 2 }), working: { author: false, reviewer: true } },
        599: { review: fullReview({ id: "r8", prNumber: 599, phase: "ready", round: 1 }), working: { author: false, reviewer: false } },
      };
      const onOpenPanel = vi.fn();
      renderApp(
        <PrReviewBlocks
          active
          card={{
            id: "c1", prs: [attached(598), attached(599), attached(600)],
            review: reviewOf({ id: "r9", prNumber: 600, phase: "reviewing", round: 1 }),
            reviews: [reviewOf({ id: "r9", prNumber: 600, phase: "reviewing", round: 1 }), reviewOf({ id: "r8", prNumber: 599, phase: "fixing", round: 1 })],
          }}
          onOpenPanel={onOpenPanel}
        />,
      );
      const line = (n: number) => screen.getAllByTestId("pr-review-block").find((b) => b.getAttribute("data-pr") === String(n))!;
      expect(await within(line(600)).findByText("rodada 2/3")).toBeInTheDocument();
      expect(await within(line(599)).findByText("pronto pra merge")).toBeInTheDocument();
      expect(within(line(598)).getByText("sem revisão")).toBeInTheDocument();
      expect(within(line(598)).getByRole("button", { name: "Pedir revisão" })).toBeInTheDocument();
      // who opened each PR on GitHub shows on the line
      expect(within(line(598)).getByText("albert-gh")).toBeInTheDocument();
      expect([...new Set(prGets)].sort()).toEqual([599, 600]);
      // the usual read, the card's, is not made
      expect(reviewGets).toBe(0);

      await userEvent.click(within(line(599)).getByRole("button", { name: /PR #599/ }));
      expect(onOpenPanel).toHaveBeenCalledWith(599);
    });

    it("caso real (PR #633): com a leitura ao vivo na tela, o card que anexou segue dizendo 'acompanha' e o de correção 'corrige'", async () => {
      perPr = { 633: { review: fullReview({ id: "r633", prNumber: 633, phase: "reviewing", round: 1, cardId: "fix", hubCardId: "c1" }) } };
      live = { review: fullReview({ id: "r633", prNumber: 553, phase: "reviewing", round: 1, cardId: "c1", hubCardId: "hub" }) };
      const hubView = renderApp(
        <PrReviewBlocks active card={{ id: "c1", prs: [attached(633)], review: reviewOf({ id: "r633", prNumber: 633, phase: "reviewing", round: 1, side: "hub" }) }} onOpenPanel={() => {}} />,
      );
      await waitFor(() => expect(prGets).toContain(633));
      expect(await screen.findByText("rodada 1/3")).toBeInTheDocument();
      expect(screen.getByText("acompanha")).toBeInTheDocument();
      hubView.unmount();

      renderApp(
        <PrReviewBlocks active card={{ id: "c1", prs: [PR], review: reviewOf({ id: "r633", prNumber: 553, phase: "reviewing", round: 1, side: "author" }) }} onOpenPanel={() => {}} />,
      );
      await waitFor(() => expect(reviewGets).toBeGreaterThan(0));
      expect(await screen.findByText("rodada 1/3")).toBeInTheDocument();
      expect(screen.getByText("corrige")).toBeInTheDocument();
    });

    it("a leitura de um PR dizendo mergeado tira só a linha dele", async () => {
      perPr = { 599: { review: fullReview({ id: "r8", prNumber: 599, phase: "merged" }) } };
      renderApp(
        <PrReviewBlocks
          active
          card={{ id: "c1", prs: [attached(598), attached(599)], review: reviewOf({ id: "r8", prNumber: 599, phase: "ready" }) }}
          onOpenPanel={() => {}}
        />,
      );
      await waitFor(() => expect(screen.getAllByTestId("pr-review-block").map((b) => b.getAttribute("data-pr"))).toEqual(["598"]));
    });
  });
});
