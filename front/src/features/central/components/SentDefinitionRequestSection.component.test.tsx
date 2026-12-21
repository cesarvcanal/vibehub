import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProjectDefinitionRequest } from "@/api/types";
import { SentDefinitionRequestSection } from "@/features/central/components/SentDefinitionRequestSection.component";
import { setLanguage } from "@/i18n";
import { get } from "@/lib/api";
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

const SENT_URL = "/projects/p1/definition-requests/sent";
const CENTRAL = { id: "central-1", projectId: "p1" };
const ANSWERED_AT = Date.UTC(2026, 0, 10, 12, 0, 0);

function sentRequest(id: string, fields: Partial<ProjectDefinitionRequest> = {}): ProjectDefinitionRequest {
  return {
    id, projectId: "p1", cardId: "work-1", kind: "definition", question: `Question ${id}?`, options: ["Yes", "No"], recommendedOption: "Yes",
    blocks: `Work of ${id}`, blocksWorkNow: false, state: "sent", createdAt: 1, sentAt: 1,
    requestedBy: { id: "u1", username: "sam" }, cardTitle: "Checkout rounding", cardReachable: true, ...fields,
  };
}

function answeredRequest(id: string, fields: Partial<ProjectDefinitionRequest> = {}): ProjectDefinitionRequest {
  return sentRequest(id, {
    state: "answered", answer: "No", answeredBy: { id: "u2", username: "robin" }, answeredAt: ANSWERED_AT, deliveredAt: ANSWERED_AT + 1, ...fields,
  });
}

function serveSentRequests(requests: ProjectDefinitionRequest[] | Error): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === SENT_URL) return requests instanceof Error ? Promise.reject(requests) : Promise.resolve({ requests });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderSection() {
  return renderApp(<SentDefinitionRequestSection central={CENTRAL} />);
}

describe("SentDefinitionRequestSection", () => {
  beforeEach(() => {
    setLanguage("en");
  });

  it("mostra primeiro o pedido que ainda espera resposta, com o estado e a conversa de onde saiu, e conta os que esperam", async () => {
    serveSentRequests([answeredRequest("done"), sentRequest("waiting")]);
    renderSection();

    const section = await screen.findByRole("region", { name: "Requests you sent 1" });
    const requests = within(section).getAllByRole("article");
    expect(requests.map((request) => request.getAttribute("aria-label"))).toEqual(["Question waiting?", "Question done?"]);
    expect(within(requests[0]!).getByText("Sent · waiting for the answer")).toBeInTheDocument();
    expect(within(requests[0]!).getByRole("link", { name: "Checkout rounding" })).toHaveAttribute("href", "/?project=p1&card=work-1");
    expect(within(requests[1]!).getByText("Answered")).toBeInTheDocument();
  });

  it("no pedido respondido diz a opção escolhida, a instrução, quem respondeu e quando", async () => {
    serveSentRequests([answeredRequest("done", { instruction: "Keep two decimal places." })]);
    renderSection();

    const answered = await screen.findByRole("article", { name: "Question done?" });
    expect(within(answered).getByText("Chosen option").nextElementSibling).toHaveTextContent("No");
    expect(within(answered).getByText("Instruction").nextElementSibling).toHaveTextContent("Keep two decimal places.");
    expect(within(answered).getByText(/Answered by robin/)).toBeInTheDocument();
    expect(within(answered).getByRole("time")).toHaveAttribute("datetime", new Date(ANSWERED_AT).toISOString());
    expect(within(answered).getByText("Delivered to the conversation")).toBeInTheDocument();
  });

  it("na pergunta aberta a resposta escrita aparece como resposta, e a instrução sozinha aparece sem opção escolhida", async () => {
    serveSentRequests([
      answeredRequest("open", { options: undefined, recommendedOption: undefined, answer: "Use the customer's currency." }),
      answeredRequest("instructed", { answer: undefined, instruction: "Neither: ask finance first.", answeredAt: ANSWERED_AT - 10 }),
    ]);
    renderSection();

    const open = await screen.findByRole("article", { name: "Question open?" });
    expect(within(open).getByText("Answer").nextElementSibling).toHaveTextContent("Use the customer's currency.");
    expect(within(open).queryByText("Chosen option")).not.toBeInTheDocument();
    const instructed = screen.getByRole("article", { name: "Question instructed?" });
    expect(within(instructed).getByText("Instruction").nextElementSibling).toHaveTextContent("Neither: ask finance first.");
    expect(within(instructed).queryByText("Chosen option")).not.toBeInTheDocument();
  });

  it("deixa à vista as respostas mais recentes e guarda as mais antigas atrás de um botão", async () => {
    serveSentRequests(["a", "b", "c", "d", "e"].map((id, position) => answeredRequest(id, { answeredAt: ANSWERED_AT + position })));
    renderSection();

    const section = await screen.findByRole("region", { name: "Requests you sent" });
    expect(within(section).getAllByRole("article").map((request) => request.getAttribute("aria-label"))).toEqual([
      "Question e?", "Question d?", "Question c?",
    ]);

    await userEvent.click(within(section).getByRole("button", { name: "Older answers (2)", expanded: false }));

    expect(within(section).getAllByRole("article").map((request) => request.getAttribute("aria-label"))).toEqual([
      "Question e?", "Question d?", "Question c?", "Question b?", "Question a?",
    ]);
  });

  it("sem o endereço da conversa, diz que a conversa foi apagada em vez de mostrar um link", async () => {
    serveSentRequests([answeredRequest("gone", { cardReachable: false, cardId: undefined, cardTitle: undefined, deliveredAt: undefined, cardGoneAt: 9 })]);
    renderSection();

    const gone = await screen.findByRole("article", { name: "Question gone?" });
    expect(within(gone).queryByRole("link")).not.toBeInTheDocument();
    expect(within(gone).getByText("The conversation was deleted: the answer stays only here")).toBeInTheDocument();
  });

  it("o pedido feito pela própria central diz que saiu desta central, sem link e sem dizer que a conversa sumiu", async () => {
    serveSentRequests([answeredRequest("central", { fromCentral: true, cardReachable: false, cardId: undefined, cardTitle: undefined })]);
    renderSection();

    const fromCentral = await screen.findByRole("article", { name: "Question central?" });
    expect(within(fromCentral).getByText("From this central")).toBeInTheDocument();
    expect(within(fromCentral).queryByRole("link")).not.toBeInTheDocument();
    expect(within(fromCentral).queryByText("From a conversation you no longer have access to")).not.toBeInTheDocument();
  });

  it("não ocupa o painel de quem nunca enviou pedido", async () => {
    serveSentRequests([]);
    renderSection();

    await vi.waitFor(() => expect(vi.mocked(get).mock.calls.some(([url]) => url === SENT_URL)).toBe(true));
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("avisa quando os pedidos enviados não carregam, e tenta de novo", async () => {
    serveSentRequests(apiReject(500, "the store is unreadable"));
    renderSection();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The requests you sent could not be loaded.");
    expect(alert).toHaveTextContent("the store is unreadable");

    serveSentRequests([sentRequest("waiting")]);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("article", { name: "Question waiting?" })).toBeInTheDocument();
  });
});
