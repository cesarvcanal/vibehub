import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DefinitionRequest } from "@/api/types";
import { CardDefinitionRequests } from "@/features/central/components/CardDefinitionRequests.component";
import { cardDefinitionRequestsKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { setLanguage } from "@/i18n";
import { del, get, post } from "@/lib/api";
import { apiReject, renderApp, setupState } from "@/test/render";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const REQUESTS_URL = "/cards/work-1/definition-requests";

function request(id: string, fields: Partial<DefinitionRequest> = {}): DefinitionRequest {
  return {
    id, projectId: "p1", cardId: "work-1", kind: "definition", question: "Round the total up or down?",
    options: ["Round down", "Round up"], recommendedOption: "Round down", blocks: "The checkout total", blocksWorkNow: false, state: "draft", createdAt: 1, ...fields,
  };
}

function serveRequests(requests: DefinitionRequest[] | Error, canAnswer = false): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === REQUESTS_URL) return requests instanceof Error ? Promise.reject(requests) : Promise.resolve({ canAnswer, requests });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderRequests() {
  return renderApp(<CardDefinitionRequests cardId="work-1" />);
}

describe("CardDefinitionRequests", () => {
  beforeEach(() => {
    setLanguage("en");
    vi.mocked(post).mockReset();
    vi.mocked(del).mockReset();
  });

  it("mostra o rascunho com a pergunta, as opções e o que ela trava, e envia a quem decide uma vez só", async () => {
    serveRequests([request("r1", { blocksWorkNow: true })]);
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderRequests();

    const draft = await screen.findByRole("group", { name: "Round the total up or down?" });
    expect(within(draft).getByText("Definition request · draft, not sent yet")).toBeInTheDocument();
    expect(within(draft).getByText("Blocking work now")).toBeInTheDocument();
    expect(within(draft).getByText("Blocks: The checkout total")).toBeInTheDocument();
    expect(within(draft).getAllByRole("listitem").map((option) => option.textContent)).toEqual(["Round down (recommended)", "Round up"]);

    await userEvent.click(within(draft).getByRole("button", { name: "Send to who decides" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/send`]]);
    expect(within(draft).getByRole("button", { name: "Send to who decides" })).toBeDisabled();
    expect(within(draft).getByRole("button", { name: "Discard" })).toBeDisabled();
  });

  it("diz que é uma decisão para validar e que a pergunta é aberta quando o rascunho não tem opções", async () => {
    serveRequests([request("r1", { kind: "validation", options: undefined })]);
    renderRequests();

    const draft = await screen.findByRole("group", { name: "Round the total up or down?" });
    expect(within(draft).getByText("Decision to validate · draft, not sent yet")).toBeInTheDocument();
    expect(within(draft).getByText("Open question: who decides writes the answer.")).toBeInTheDocument();
    expect(within(draft).queryByText("Blocking work now")).not.toBeInTheDocument();
  });

  it("descarta o rascunho e relê a lista", async () => {
    serveRequests([request("r1")]);
    vi.mocked(del).mockResolvedValue({ ok: true });
    renderRequests();

    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));

    expect(vi.mocked(del).mock.calls).toEqual([[`${REQUESTS_URL}/r1`]]);
    await waitFor(() => expect(vi.mocked(get).mock.calls.filter(([url]) => url === REQUESTS_URL)).toHaveLength(2));
  });

  it("mostra o motivo quando o envio é recusado, e deixa tentar de novo", async () => {
    serveRequests([request("r1")]);
    vi.mocked(post).mockRejectedValue(apiReject(409, "nobody decides in this project yet"));
    renderRequests();

    await userEvent.click(await screen.findByRole("button", { name: "Send to who decides" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("It did not work: nobody decides in this project yet");
    expect(screen.getByRole("button", { name: "Send to who decides" })).toBeEnabled();
  });

  it("não ocupa a conversa com os pedidos enviados que esperam outra pessoa decidir", async () => {
    serveRequests([request("r1", { state: "sent", sentAt: 2 }), request("r2", { state: "sent", sentAt: 3, question: "Ship on Friday?" })]);
    const { container, queryClient } = renderRequests();

    await waitFor(() => expect(queryClient.getQueryState(cardDefinitionRequestsKey("work-1"))?.status).toBe("success"));
    expect(container).toBeEmptyDOMElement();
  });

  it("com um pedido enviado esperando outra pessoa, mostra só o rascunho que pede ação", async () => {
    serveRequests([request("r1", { state: "sent", sentAt: 2, question: "Ship on Friday?" }), request("r2")]);
    renderRequests();

    expect(await screen.findByRole("group", { name: "Round the total up or down?" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Ship on Friday?" })).not.toBeInTheDocument();
    expect(screen.queryByText("Definition request · sent, waiting on who decides")).not.toBeInTheDocument();
  });

  it("guarda as respostas já entregues atrás de um botão, com a opção escolhida, a instrução, quem respondeu e quando", async () => {
    const answeredAt = Date.UTC(2026, 0, 10, 12, 0, 0);
    serveRequests([
      request("r1", {
        state: "answered", answer: "Round down", instruction: "Keep two decimal places.", answeredBy: { id: "u2", username: "robin" },
        answeredAt, deliveredAt: answeredAt + 1,
      }),
    ]);
    renderRequests();

    const received = await screen.findByRole("button", { name: "Answers received (1)", expanded: false });
    expect(screen.queryByRole("group", { name: "Round the total up or down?" })).not.toBeInTheDocument();

    await userEvent.click(received);

    const answered = screen.getByRole("group", { name: "Round the total up or down?" });
    expect(within(answered).getByText("Chosen option").nextElementSibling).toHaveTextContent("Round down");
    expect(within(answered).getByText("Instruction").nextElementSibling).toHaveTextContent("Keep two decimal places.");
    expect(within(answered).getByText(/Answered by robin/)).toBeInTheDocument();
    expect(within(answered).getByRole("time")).toHaveAttribute("datetime", new Date(answeredAt).toISOString());
    expect(within(answered).queryByRole("button")).not.toBeInTheDocument();
  });

  it("mostra a resposta que ainda não entrou na conversa, com o motivo, e a leva à conversa", async () => {
    serveRequests([
      request("r1", {
        state: "answered", answer: "Round down", answeredBy: { id: "u2", username: "robin" },
        deliveryError: "the card is paused",
      }),
    ]);
    vi.mocked(post).mockResolvedValue({ request: request("r1", { state: "answered", deliveredAt: 5 }) });
    renderRequests();

    const answered = await screen.findByRole("group", { name: "Round the total up or down?" });
    expect(within(answered).getByText("Chosen option").nextElementSibling).toHaveTextContent("Round down");
    expect(within(answered).getByText(/Answered by robin/)).toBeInTheDocument();
    expect(within(answered).getByText("The answer has not entered this conversation yet: the card is paused")).toBeInTheDocument();

    await userEvent.click(within(answered).getByRole("button", { name: "Bring the answer into the conversation" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/deliver`]]);
  });

  it("enquanto a resposta entra na conversa mostra isso, sem o botão de levá-la", async () => {
    serveRequests([
      request("r1", { state: "answered", answer: "Round down", answeredBy: { id: "u2", username: "robin" }, deliveryInProgress: true }),
    ]);
    renderRequests();

    const answered = await screen.findByRole("group", { name: "Round the total up or down?" });
    expect(within(answered).getByText("The answer is entering this conversation…")).toBeInTheDocument();
    expect(within(answered).queryByRole("button")).not.toBeInTheDocument();
  });

  it("quem decide responde o rascunho ali mesmo com um clique na opção, uma vez só, sem botão de enviar", async () => {
    serveRequests([request("r1")], true);
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderRequests();

    const draft = (await screen.findAllByRole("group", { name: "Round the total up or down?" }))[0]!;
    expect(within(draft).getByText("You decide in this project: answer right here.")).toBeInTheDocument();
    expect(within(draft).queryByRole("button", { name: "Send to who decides" })).not.toBeInTheDocument();

    await userEvent.click(within(draft).getByRole("button", { name: "Round down (recommended)" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "Round down" }]]);
    expect(within(draft).getByRole("button", { name: "Round down (recommended)" })).toBeDisabled();
    expect(within(draft).getByRole("button", { name: "Round up" })).toBeDisabled();
    expect(within(draft).getByRole("button", { name: "Discard" })).toBeDisabled();
  });

  it("quem decide responde o pedido já enviado com a opção e a instrução juntas", async () => {
    serveRequests([request("r1", { state: "sent", sentAt: 2 })], true);
    vi.mocked(post).mockResolvedValue({ request: request("r1", { state: "answered", answer: "Round up" }) });
    renderRequests();

    const sent = (await screen.findAllByRole("group", { name: "Round the total up or down?" }))[0]!;
    await userEvent.type(within(sent).getByRole("textbox", { name: "Instruction or another answer (optional)" }), "Keep two decimal places.");
    await userEvent.click(within(sent).getByRole("button", { name: "Round up" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "Round up", instruction: "Keep two decimal places." }]]);
    await waitFor(() => expect(vi.mocked(get).mock.calls.filter(([url]) => url === REQUESTS_URL)).toHaveLength(2));
  });

  it("quem decide escreve a resposta da pergunta aberta ali mesmo", async () => {
    serveRequests([request("r1", { options: undefined, recommendedOption: undefined })], true);
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderRequests();

    const draft = await screen.findByRole("group", { name: "Round the total up or down?" });
    await userEvent.type(within(draft).getByRole("textbox", { name: "Your answer" }), "Use the customer's currency.");
    await userEvent.click(within(draft).getByRole("button", { name: "Answer" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "Use the customer's currency." }]]);
  });

  it("mostra a quem decide o motivo quando a resposta é recusada, e deixa responder de novo", async () => {
    serveRequests([request("r1")], true);
    vi.mocked(post).mockRejectedValue(apiReject(409, "this definition request is no longer open (answered)"));
    renderRequests();

    await userEvent.click(await screen.findByRole("button", { name: "Round up" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The answer was not recorded: this definition request is no longer open (answered)");
    expect(screen.getByRole("button", { name: "Round up" })).toBeEnabled();
  });

  it("não ocupa a conversa quando o card não tem pedido", async () => {
    serveRequests([]);
    const { container } = renderRequests();

    await waitFor(() => expect(vi.mocked(get).mock.calls.some(([url]) => url === REQUESTS_URL)).toBe(true));
    expect(container).toBeEmptyDOMElement();
  });

  it("avisa quando os pedidos não carregam, e tenta de novo", async () => {
    serveRequests(apiReject(500, "the store is unreadable"));
    renderRequests();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The definition requests of this conversation could not be loaded.");
    expect(alert).toHaveTextContent("the store is unreadable");

    serveRequests([request("r1")]);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("group", { name: "Round the total up or down?" })).toBeInTheDocument();
  });
});
