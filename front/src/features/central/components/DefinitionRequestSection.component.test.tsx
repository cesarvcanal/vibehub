import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProjectDefinitionRequest, ProjectDefinitionRequests } from "@/api/types";
import { DefinitionRequestSection } from "@/features/central/components/DefinitionRequestSection.component";
import { setLanguage } from "@/i18n";
import { get, post } from "@/lib/api";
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

const REQUESTS_URL = "/projects/p1/definition-requests";
const CENTRAL = { id: "central-1", projectId: "p1" };

function request(id: string, fields: Partial<ProjectDefinitionRequest> = {}): ProjectDefinitionRequest {
  return {
    id, projectId: "p1", cardId: "work-1", kind: "definition", question: `Question ${id}?`, options: ["Yes", "No"], recommendedOption: "Yes",
    blocks: `Work of ${id}`, blocksWorkNow: false, state: "sent", createdAt: 1, sentAt: 1,
    requestedBy: { id: "u2", username: "robin" }, cardTitle: "Checkout rounding", cardReachable: true, ...fields,
  };
}

function serveRequests(response: ProjectDefinitionRequests | Error): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === REQUESTS_URL) return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderSection() {
  return renderApp(<DefinitionRequestSection central={CENTRAL} />);
}

describe("DefinitionRequestSection", () => {
  beforeEach(() => {
    setLanguage("en");
    vi.mocked(post).mockReset();
  });

  it("põe primeiro o pedido que trava o trabalho, com a marca dele, e conta os que esperam resposta", async () => {
    serveRequests({
      canAnswer: true,
      requests: [request("calm", { sentAt: 10 }), request("urgent", { sentAt: 20, blocksWorkNow: true })],
    });
    renderSection();

    const section = await screen.findByRole("region", { name: "Definition requests 2" });
    const groups = within(section).getAllByRole("article");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Question urgent?", "Question calm?"]);
    expect(within(groups[0]!).getByText("Blocking work now")).toBeInTheDocument();
    expect(within(groups[1]!).queryByText("Blocking work now")).not.toBeInTheDocument();
  });

  it("diz quem pediu e de qual conversa, com link só quando quem decide alcança a conversa", async () => {
    serveRequests({
      canAnswer: true,
      requests: [
        request("reachable"),
        request("unreachable", { cardReachable: false, cardId: undefined, cardTitle: undefined, requestedBy: undefined }),
      ],
    });
    renderSection();

    const reachable = await screen.findByRole("article", { name: "Question reachable?" });
    expect(within(reachable).getByText("robin asked, from")).toBeInTheDocument();
    expect(within(reachable).getByRole("link", { name: "Checkout rounding" })).toHaveAttribute("href", "/?project=p1&card=work-1");

    const unreachable = screen.getByRole("article", { name: "Question unreachable?" });
    expect(within(unreachable).getByText("From a conversation of this project you do not have access to")).toBeInTheDocument();
    expect(within(unreachable).queryByRole("link")).not.toBeInTheDocument();
  });

  it("diz que a pergunta veio da central de quem perguntou, sem link para a conversa dessa pessoa", async () => {
    serveRequests({
      canAnswer: true,
      requests: [request("central", { fromCentral: true, cardReachable: false, cardId: undefined, cardTitle: undefined })],
    });
    renderSection();

    const fromCentral = await screen.findByRole("article", { name: "Question central?" });
    expect(within(fromCentral).getByText("robin asked, from their project central")).toBeInTheDocument();
    expect(within(fromCentral).queryByRole("link")).not.toBeInTheDocument();
  });

  it("marca a decisão para validar", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1", { kind: "validation" })] });
    renderSection();

    const group = await screen.findByRole("article", { name: "Question r1?" });
    expect(within(group).getByText("Decision already taken in the conversation, for you to validate")).toBeInTheDocument();
  });

  it("responde com um clique na opção, uma vez só, e relê a lista e o selo", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1")] });
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    const { queryClient } = renderSection();
    const invalidated = vi.spyOn(queryClient, "invalidateQueries");

    await userEvent.click(await screen.findByRole("button", { name: "Yes (recommended)" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "Yes" }]]);
    expect(screen.getByRole("button", { name: "Yes (recommended)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "No" })).toBeDisabled();
    expect(invalidated).not.toHaveBeenCalled();
  });

  it("depois da resposta relê os pedidos e o selo da central", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1")] });
    vi.mocked(post).mockResolvedValue({ request: request("r1", { state: "answered" }) });
    const { queryClient } = renderSection();
    const invalidated = vi.spyOn(queryClient, "invalidateQueries");

    await userEvent.click(await screen.findByRole("button", { name: "No" }));

    await waitFor(() =>
      expect(invalidated.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
        ["central-panel", "central-1", "definition-requests"],
        ["central-summary", "p1"],
      ]),
    );
  });

  it("a opção clicada leva junto a instrução que quem decide escreveu", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1")] });
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderSection();

    const group = await screen.findByRole("article", { name: "Question r1?" });
    await userEvent.type(within(group).getByRole("textbox", { name: "Instruction or another answer (optional)" }), "Only above 100");
    await userEvent.click(within(group).getByRole("button", { name: "No" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "No", instruction: "Only above 100" }]]);
  });

  it("o texto escrito responde sozinho, sem escolher nenhuma opção", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1")] });
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderSection();

    const group = await screen.findByRole("article", { name: "Question r1?" });
    await userEvent.type(within(group).getByRole("textbox", { name: "Instruction or another answer (optional)" }), "Neither of them");
    await userEvent.click(within(group).getByRole("button", { name: "Answer with this text only" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { instruction: "Neither of them" }]]);
  });

  it("responde a pergunta aberta com o texto escrito", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1", { options: undefined })] });
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderSection();

    const group = await screen.findByRole("article", { name: "Question r1?" });
    expect(within(group).getByRole("button", { name: "Answer" })).toBeDisabled();
    await userEvent.type(within(group).getByRole("textbox", { name: "Your answer" }), "Keep the current rule");
    await userEvent.click(within(group).getByRole("button", { name: "Answer" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/answer`, { answer: "Keep the current rule" }]]);
  });

  it("mostra o motivo quando a resposta é recusada", async () => {
    serveRequests({ canAnswer: true, requests: [request("r1")] });
    vi.mocked(post).mockRejectedValue(apiReject(409, "this definition request is no longer open (answered)"));
    renderSection();

    await userEvent.click(await screen.findByRole("button", { name: "No" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The answer was not recorded: this definition request is no longer open (answered)");
  });

  it("o dono da instalação que não decide lê os pedidos sem poder responder", async () => {
    serveRequests({ canAnswer: false, requests: [request("r1"), request("open", { options: undefined })] });
    renderSection();

    const section = await screen.findByRole("region", { name: "Definition requests 2" });
    expect(within(section).getByText("Only who decides in this project answers. You read these as the owner of the installation.")).toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: "Yes (recommended)" })).not.toBeInTheDocument();
    expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(section).getAllByRole("listitem").map((option) => option.textContent)).toEqual(["Yes (recommended)", "No"]);
  });

  it("não aparece para quem não decide e não tem pedido para ler", async () => {
    serveRequests({ canAnswer: false, requests: [] });
    const { container } = renderSection();

    await waitFor(() => expect(vi.mocked(get).mock.calls.some(([url]) => url === REQUESTS_URL)).toBe(true));
    expect(container).toBeEmptyDOMElement();
  });

  it("diz a quem decide que nada espera por ele", async () => {
    serveRequests({ canAnswer: true, requests: [] });
    renderSection();

    const section = await screen.findByRole("region", { name: "Definition requests" });
    expect(within(section).getByText("No request is waiting on you. When someone working on this project needs a decision of yours, it shows up here.")).toBeInTheDocument();
  });

  it("guarda os respondidos recolhidos, com a resposta, quem respondeu e se ela chegou à conversa", async () => {
    serveRequests({
      canAnswer: true,
      requests: [
        request("delivered", {
          state: "answered", answer: "Yes", instruction: "Only above 100", answeredAt: 30, answeredBy: { id: "u1", username: "sam" }, deliveredAt: 31,
        }),
        request("waiting", { state: "answered", answer: "No", answeredAt: 20, answeredBy: { id: "u1", username: "sam" } }),
        request("gone", { state: "answered", answer: "No", answeredAt: 10, answeredBy: { id: "u1", username: "sam" }, cardGoneAt: 11 }),
        request("failed", { state: "answered", answer: "No", answeredAt: 5, answeredBy: { id: "u1", username: "sam" }, deliveryFailed: true }),
      ],
    });
    renderSection();

    const toggle = await screen.findByRole("button", { name: "Answered (4)" });
    expect(screen.queryByText("Question delivered?")).not.toBeInTheDocument();
    await userEvent.click(toggle);

    const answered = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(answered).toEqual([
      "Question delivered?sam answered: Yes\nOnly above 100Delivered to the conversation",
      "Question waiting?sam answered: NoWaiting to enter the conversation",
      "Question gone?sam answered: NoThe conversation was deleted: the answer stays only here",
      "Question failed?sam answered: NoIt did not enter the conversation yet: someone working there has to bring it in",
    ]);
  });

  it("avisa quando os pedidos não carregam, e tenta de novo", async () => {
    serveRequests(apiReject(500, "the store is unreadable"));
    renderSection();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The definition requests could not be loaded.");

    serveRequests({ canAnswer: true, requests: [request("r1")] });
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("article", { name: "Question r1?" })).toBeInTheDocument();
  });
});
