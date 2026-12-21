import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { CardWaitNotice } from "@/features/board/components/CardWaitNotice.component";
import { del, post } from "@/lib/api";
import { testQueryClient } from "@/test/render";
import type { CardWait } from "@/api/types";
import type { BoardCard } from "@/features/board/api";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const WAIT: CardWait = { cardId: "target", instruction: "faça o PR complementar", createdAt: 1, createdBy: "user-1" };

function renderNotice(wait: CardWait, waitTargetTitle?: string, column: BoardCard["column"] = "working") {
  const queryClient = testQueryClient();
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  const card: BoardCard = {
    id: "waiting", projectId: "p1", title: "Complemento", column, position: 0, tmuxSession: "card-waiting",
    worktreeSlug: "complemento", createdAt: 1, waitingFor: wait, waitTargetTitle,
  };
  render(
    <QueryClientProvider client={queryClient}>
      <CardWaitNotice card={card} wait={wait} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

describe("CardWaitNotice", () => {
  it("diz quem o card aguarda e o que fará depois, com o botão de cancelar", () => {
    renderNotice(WAIT, "Captura de falhas");
    expect(screen.getByTestId("card-wait-notice")).toHaveTextContent('This conversation is waiting for the conversation "Captura de falhas" to finish');
    expect(screen.getByText(/faça o PR complementar/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel wait" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Wake now" })).toBeNull();
  });

  it("a espera que falhou é anunciada como alerta", () => {
    renderNotice({ ...WAIT, readyAt: 2, failure: { at: 3, reason: "runner fora do ar" } }, "Captura de falhas", "paused");
    expect(screen.getByRole("alert")).toHaveAttribute("data-testid", "card-wait-notice");
    expect(screen.getByRole("alert")).toHaveTextContent("runner fora do ar");
  });

  it("a espera em curso não é alerta", () => {
    renderNotice(WAIT, "Captura de falhas");
    expect(screen.getByRole("status")).toHaveAttribute("data-testid", "card-wait-notice");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sem acesso ao card esperado fala de outro card, sem o título", () => {
    renderNotice(WAIT);
    expect(screen.getByTestId("card-wait-notice")).toHaveTextContent("This conversation is waiting for the awaited conversation to finish");
  });

  it("cancelar chama a rota do card e atualiza o board", async () => {
    vi.mocked(del).mockResolvedValueOnce({ ok: true });
    const { invalidate } = renderNotice(WAIT, "Captura de falhas");
    await userEvent.click(screen.getByRole("button", { name: "Cancel wait" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/cards/waiting/wait"));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["board", "cards"] }));
  });

  it("falha ao acordar mostra o motivo e o botão de acordar agora, e o erro da tentativa aparece", async () => {
    vi.mocked(post).mockRejectedValueOnce(Object.assign(new Error("x"), { response: { data: { error: "runner fora do ar" } } }));
    renderNotice({ ...WAIT, readyAt: 2, outcome: "pr_merged", prNumber: 356, failure: { at: 3, reason: "sessão sumiu" } }, "Captura de falhas");
    expect(screen.getByTestId("card-wait-notice")).toHaveTextContent("sessão sumiu");
    await userEvent.click(screen.getByRole("button", { name: "Wake now" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/cards/waiting/wait/fire"));
    expect(await screen.findByRole("alert")).toHaveTextContent("runner fora do ar");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("cancelar a espera em curso que o servidor recusa anuncia o erro como alerta", async () => {
    vi.mocked(del).mockRejectedValueOnce(Object.assign(new Error("x"), { response: { data: { error: "espera já encerrada" } } }));
    renderNotice(WAIT, "Captura de falhas");
    await userEvent.click(screen.getByRole("button", { name: "Cancel wait" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("espera já encerrada");
  });

  it("acordar agora que falha pelo mesmo motivo já mostrado não repete o motivo", async () => {
    vi.mocked(post).mockRejectedValueOnce(Object.assign(new Error("x"), { response: { data: { error: "sessão sumiu" } } }));
    renderNotice({ ...WAIT, readyAt: 2, outcome: "concluded", failure: { at: 3, reason: "sessão sumiu" } }, "Captura de falhas");
    await userEvent.click(screen.getByRole("button", { name: "Wake now" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Wake now" })).toBeEnabled());
    expect(screen.getAllByText(/sessão sumiu/)).toHaveLength(1);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("card esperado terminou e o card está pausado: avisa que continua ao sair de Pausado, sem acordar agora", () => {
    renderNotice({ ...WAIT, readyAt: 2, outcome: "concluded" }, "Captura de falhas", "paused");
    expect(screen.getByTestId("card-wait-notice")).toHaveTextContent(/leaves Paused/);
    expect(screen.queryByRole("button", { name: "Wake now" })).toBeNull();
  });

  it("card esperado terminou e o card fora de Pausado: diz que está acordando, sem falar de Pausado, e oferece acordar agora", () => {
    renderNotice({ ...WAIT, readyAt: 2, outcome: "concluded" }, "Captura de falhas", "working");
    const notice = screen.getByTestId("card-wait-notice");
    expect(notice).toHaveTextContent('Waking this conversation: the conversation "Captura de falhas" already finished.');
    expect(notice).not.toHaveTextContent(/Paused/);
    expect(screen.getByRole("button", { name: "Wake now" })).toBeInTheDocument();
  });
});
