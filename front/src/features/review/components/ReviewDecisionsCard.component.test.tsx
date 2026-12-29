import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { apiReject, renderApp, setupState } from "@/test/render";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import type { Finding, Review } from "@/api/types";
import { ReviewDecisionsCard } from "@/features/review/components/ReviewDecisionsCard.component";

const get = vi.fn();
const post = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...args: unknown[]) => get(...args),
  post: (...args: unknown[]) => post(...args),
  del: vi.fn(),
  patch: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const USERS = {
  reviewer: { id: "u-rev", username: "cesar", role: "member" },
  author: { id: "u-aut", username: "albert", role: "member" },
  stranger: { id: "u-out", username: "kim", role: "member" },
} as const;

function createReview(overrides: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 29, phase: "reviewing", round: 1, lastSubmitRound: 1, cardId: "c-author", projectId: "p1",
    prUrl: "https://github.com/acme/hire/pull/29", prBranch: "card/hire", base: "main",
    reviewerUserId: "u-rev", authorUserId: "u-aut", mergerUserId: "u-rev", reviewerCardId: "c-rev",
    findings: [], log: [], createdAt: 1, updatedAt: 2, ...overrides,
  };
}

function createFinding(overrides: Partial<Finding> & Pick<Finding, "id" | "severity">): Finding {
  return { title: `Achado ${overrides.id}`, status: "open", introducedInRound: 1, ...overrides };
}

const question = (id: string, overrides: Partial<Finding> = {}) =>
  createFinding({ id, severity: "question", title: `Dúvida ${id}`, answerOptions: [`Opção 1 de ${id}`, `Opção 2 de ${id}`], ...overrides });
const suggestion = (id: string) => createFinding({ id, severity: "suggestion", title: `Sugestão ${id}` });

function showCard(who: keyof typeof USERS, review: Review) {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: USERS[who] };
    if (url === "/setup/state") return setupState();
    throw new Error(`unexpected GET ${url}`);
  });
  const onReviewChanged = vi.fn();
  const onReread = vi.fn();
  const view = renderApp(
    <ProtectedRoute>
      <ReviewDecisionsCard review={review} onReviewChanged={onReviewChanged} onReread={onReread} />
    </ProtectedRoute>,
  );
  const rerender = (next: Review) => view.rerender(
    <ProtectedRoute>
      <ReviewDecisionsCard review={next} onReviewChanged={onReviewChanged} onReread={onReread} />
    </ProtectedRoute>,
  );
  return { onReviewChanged, onReread, rerender };
}

const questionGroup = (title: string) => screen.getByRole("group", { name: title });

beforeEach(() => {
  vi.clearAllMocks();
  setLanguage("pt-BR");
  post.mockImplementation(async () => ({ review: createReview() }));
});
afterEach(() => {
  cleanup();
  setLanguage("en");
  localStorage.removeItem(LANGUAGE_KEY);
});

describe("ReviewDecisionsCard — perguntas da revisão no chat do autor", () => {
  it("a resposta do revisor escolhida vai para a revisão como a decisão do painel", async () => {
    const decided = createReview({ findings: [question("q1", { humanDecision: "block", humanAnswer: "Opção 1 de q1" })] });
    post.mockResolvedValueOnce({ review: decided });
    const { onReviewChanged } = showCard("reviewer", createReview({ findings: [question("q1")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q1" })).findByRole("button", { name: "Opção 1 de q1 (recomendado)" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(onReviewChanged).toHaveBeenCalledWith(decided));
    expect(post).toHaveBeenCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "block", answer: "Opção 1 de q1" });
  });

  it("'Outra' com texto vira ordem para a IA", async () => {
    showCard("reviewer", createReview({ findings: [question("q1")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q1" })).findByRole("button", { name: /Outra/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Seu comentário" }), "Faça só no CD");
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(post).toHaveBeenCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "block", answer: "Faça só no CD" }));
  });

  it("as sugestões marcadas saem num envio só: corrigir pede a correção, deixar como está tira da lista", async () => {
    showCard("author", createReview({ findings: [suggestion("s1"), suggestion("s2")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Sugestão s1" })).findByRole("button", { name: "Corrigir" }));
    await userEvent.click(within(questionGroup("Sugestão s2")).getByRole("button", { name: "Deixar como está" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(post).toHaveBeenCalledWith("/reviews/r1/suggestions", { apply: ["s1"], skip: ["s2"] }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("com dúvida e sugestão respondidas juntas, a sugestão vai antes: a última dúvida chama a IA, que já recebe tudo", async () => {
    showCard("reviewer", createReview({ findings: [question("q1"), suggestion("s1")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q1" })).findByRole("button", { name: /Opção 1/ }));
    await userEvent.click(within(questionGroup("Sugestão s1")).getByRole("button", { name: "Corrigir" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map(([url]) => url)).toEqual(["/reviews/r1/suggestions", "/reviews/r1/decide"]);
  });

  it("dúvida que a IA devolveu depois de respondida diz por que a pergunta voltou", async () => {
    showCard("reviewer", createReview({
      findings: [question("q1", { reviewerReply: "Travar a nota quebra o relatório de fevereiro, que edita nota antiga." }), question("q2")],
    }));

    const returned = await screen.findByRole("group", { name: "Dúvida q1" });
    expect(within(returned).getByText("Por que a pergunta voltou")).toBeInTheDocument();
    expect(within(returned).getByText("Travar a nota quebra o relatório de fevereiro, que edita nota antiga.")).toBeInTheDocument();
    expect(within(questionGroup("Dúvida q2")).queryByText("Por que a pergunta voltou")).toBeNull();
  });

  it("sugestão mostra o que a IA vai fazer e marca a recomendação do revisor", async () => {
    showCard("author", createReview({
      findings: [createFinding({
        id: "s1", severity: "suggestion", title: "Login repetido",
        problem: "O login aceita o mesmo e-mail em dois cadastros.",
        fix: "Recusar o segundo cadastro com o mesmo e-mail.",
        recommendation: { choice: "leave", reason: "Custo limitado: repetição tolerada pela regra." },
      })],
    }));

    const item = await screen.findByRole("group", { name: "Login repetido" });
    expect(within(item).getByText("O que a IA vai fazer se você mandar corrigir")).toBeInTheDocument();
    expect(within(item).getByText("Recusar o segundo cadastro com o mesmo e-mail.")).toBeInTheDocument();
    expect(within(item).getByText("Recomendação: Deixar como está. Custo limitado: repetição tolerada pela regra.")).toBeInTheDocument();
    expect(within(item).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual(["Deixar como está (recomendado)", "Corrigir"]);
  });

  it("sugestão antiga sem recomendação mostra os dois botões sem recomendado", async () => {
    showCard("author", createReview({ findings: [suggestion("s1")] }));

    const item = await screen.findByRole("group", { name: "Sugestão s1" });
    expect(within(item).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Corrigir", "Deixar como está"]);
    expect(within(item).queryByText(/recomend/i)).toBeNull();
  });

  it("achado fora do PR traz o selo Fora do que o PR mudou", async () => {
    showCard("reviewer", createReview({
      findings: [question("q1", { scope: "outside", recommendation: { choice: "fix", reason: "Erro comprovado." } }), question("q2", { scope: "pr" })],
    }));

    expect(within(await screen.findByRole("group", { name: "Dúvida q1" })).getByText("Fora do que o PR mudou")).toBeInTheDocument();
    expect(within(questionGroup("Dúvida q2")).getByText("No que o PR mudou")).toBeInTheDocument();
  });

  it("o item decidido no painel some do cartão e a marcação dos outros fica", async () => {
    const { rerender } = showCard("reviewer", createReview({ findings: [question("q1"), question("q2")] }));
    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q2" })).findByRole("button", { name: "Opção 2 de q2" }));

    rerender(createReview({ findings: [question("q1", { status: "dropped", humanDecision: "drop" }), question("q2")] }));

    expect(screen.queryByRole("group", { name: "Dúvida q1" })).toBeNull();
    expect(within(questionGroup("Dúvida q2")).getByRole("button", { name: "Opção 2 de q2" })).toHaveAttribute("aria-pressed", "true");
  });

  it("sugestão que outra pessoa fechou um instante antes relê a revisão sem mostrar erro e mantém as marcações", async () => {
    post.mockRejectedValueOnce(apiReject(409, "sugestao_fechada: s1 já foi decidida; releia a revisão"));
    const { onReread } = showCard("author", createReview({ findings: [suggestion("s1"), suggestion("s2")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Sugestão s2" })).findByRole("button", { name: "Corrigir" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(onReread).toHaveBeenCalled());
    expect(toast.error).not.toHaveBeenCalled();
    expect(within(questionGroup("Sugestão s2")).getByRole("button", { name: "Corrigir" })).toHaveAttribute("aria-pressed", "true");
  });

  it("resposta recusada porque a revisão andou de fase relê a revisão sem mostrar erro", async () => {
    post.mockRejectedValueOnce(apiReject(409, "a revisão está em ready: não há decisão pendente"));
    const { onReread } = showCard("reviewer", createReview({ findings: [question("q1")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q1" })).findByRole("button", { name: "Opção 1 de q1 (recomendado)" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(onReread).toHaveBeenCalled());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("outra falha no envio aparece como erro", async () => {
    post.mockRejectedValueOnce(apiReject(500, "disco cheio"));
    showCard("reviewer", createReview({ findings: [question("q1")] }));

    await userEvent.click(await within(await screen.findByRole("group", { name: "Dúvida q1" })).findByRole("button", { name: "Opção 1 de q1 (recomendado)" }));
    await userEvent.click(screen.getByRole("button", { name: /Responder/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("disco cheio"));
  });

  it("quem não é o revisor vê a dúvida sem poder responder; a sugestão, quem tem papel responde", async () => {
    showCard("author", createReview({ findings: [question("q1"), suggestion("s1")] }));

    const doubt = await screen.findByRole("group", { name: "Dúvida q1" });
    expect(within(doubt).queryByRole("button")).toBeNull();
    expect(within(doubt).getByText(/Só o revisor/)).toBeInTheDocument();
    expect(within(questionGroup("Sugestão s1")).getByRole("button", { name: "Deixar como está" })).toBeEnabled();
  });

  it("sem papel na revisão, nada se responde e o botão Responder não aparece", async () => {
    showCard("stranger", createReview({ findings: [question("q1"), suggestion("s1")] }));

    await screen.findByRole("group", { name: "Dúvida q1" });
    expect(screen.getAllByRole("button")).toEqual([screen.getByRole("button", { name: /espera sua decisão/ })]);
  });

  it("o título recolhe as perguntas e o Responder, e reabre com a escolha feita antes", async () => {
    showCard("reviewer", createReview({ findings: [question("q1")] }));
    await userEvent.click(within(await screen.findByRole("group", { name: "Dúvida q1" })).getByRole("button", { name: "Opção 1 de q1 (recomendado)" }));
    const header = screen.getByRole("button", { name: /espera sua decisão/ });
    expect(header).toHaveAttribute("aria-expanded", "true");

    await userEvent.click(header);

    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Dúvida q1" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Responder/ })).toBeNull();

    await userEvent.click(header);

    expect(within(questionGroup("Dúvida q1")).getByRole("button", { name: "Opção 1 de q1 (recomendado)" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Responder (1)" })).toBeEnabled();
  });

  it("mostra quantas faltam quando há mais que um lote", async () => {
    showCard("reviewer", createReview({ findings: ["q1", "q2", "q3", "q4", "q5", "q6"].map((id) => question(id)) }));

    expect(await screen.findByText("4 de 6")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Dúvida q5" })).toBeNull();
  });
});
