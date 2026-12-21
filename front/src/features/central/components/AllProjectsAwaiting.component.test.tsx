import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AwaitingAnswersProject, CentralPendency, ProjectDefinitionRequest } from "@/api/types";
import { AllProjectsAwaiting } from "@/features/central/components/AllProjectsAwaiting.component";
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

const AWAITING_URL = "/me/awaiting-answers";

function pendency(id: string, centralId: string, fields: Partial<CentralPendency> = {}): CentralPendency {
  return { id, centralId, question: `Question ${id}?`, options: ["Yes", "No"], blocks: `Task of ${id}`, state: "open", createdAt: 1, ...fields };
}

function request(id: string, projectId: string, fields: Partial<ProjectDefinitionRequest> = {}): ProjectDefinitionRequest {
  return {
    id, projectId, cardId: `work-${projectId}`, kind: "definition", question: `Request ${id}?`, options: ["Round down", "Round up"],
    blocks: `Work of ${id}`, blocksWorkNow: false, state: "sent", createdAt: 1, sentAt: 1,
    requestedBy: { id: "u2", username: "robin" }, cardTitle: "Checkout rounding", cardReachable: true, ...fields,
  };
}

const STOREFRONT: AwaitingAnswersProject = {
  projectId: "p1", projectName: "storefront", centralId: "central-1",
  pendencies: [pendency("store", "central-1")], requests: [request("rounding", "p1")],
};
const DELIVERIES: AwaitingAnswersProject = {
  projectId: "p2", projectName: "deliveries", pendencies: [], requests: [request("route", "p2", { options: undefined })],
};

function serveAwaiting(projects: AwaitingAnswersProject[] | Error): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === AWAITING_URL) return projects instanceof Error ? Promise.reject(projects) : Promise.resolve({ projects });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function awaitingCalls(): number {
  return vi.mocked(get).mock.calls.filter(([url]) => url === AWAITING_URL).length;
}

describe("AllProjectsAwaiting", () => {
  beforeEach(() => {
    setLanguage("en");
    vi.mocked(post).mockReset();
  });

  it("mostra cada projeto com o nome ligado à central dele, os pedidos de pessoas antes das pendências do coordenador, e conta tudo", async () => {
    serveAwaiting([DELIVERIES, STOREFRONT]);
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "Waiting for your answer 3" })).toBeInTheDocument();
    const storefront = screen.getByRole("region", { name: "storefront" });
    expect(within(storefront).getByRole("link", { name: "storefront" })).toHaveAttribute("href", "/?project=p1&central=1");
    const titles = within(storefront).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent);
    expect(titles).toEqual(["Requests from people", "Questions from the coordinator"]);
    const rounding = within(storefront).getByRole("article", { name: "Request rounding?" });
    expect(rounding).toHaveTextContent("robin asked, from Checkout rounding");
    expect(within(storefront).getByText("Question store?")).toBeInTheDocument();
    const deliveries = screen.getByRole("region", { name: "deliveries" });
    expect(within(deliveries).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual(["Requests from people"]);
    expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual(["deliveries", "storefront"]);
  });

  it("responde a pendência do coordenador ali mesmo, na central do projeto dela, com a opção e a instrução, e relê a lista", async () => {
    serveAwaiting([DELIVERIES, STOREFRONT]);
    vi.mocked(post).mockResolvedValue({ pendency: pendency("store", "central-1", { state: "answered" }) });
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    const storefront = await screen.findByRole("region", { name: "storefront" });
    const storePendency = storefront.querySelector<HTMLElement>('[data-pendency="store"]')!;
    await userEvent.type(within(storePendency).getByRole("textbox", { name: "Instruction or another answer (optional)" }), "Only on weekdays.");
    await userEvent.click(within(storePendency).getByRole("button", { name: "No" }));

    expect(vi.mocked(post).mock.calls).toEqual([["/cards/central-1/central/pendencies/store/answer", { answer: "No", instruction: "Only on weekdays." }]]);
    await waitFor(() => expect(awaitingCalls()).toBe(2));
  });

  it("responde o pedido de uma pessoa no projeto dele, com um clique, e os outros botões travam enquanto a resposta vai", async () => {
    serveAwaiting([DELIVERIES, STOREFRONT]);
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    const rounding = await screen.findByRole("article", { name: "Request rounding?" });
    await userEvent.click(within(rounding).getByRole("button", { name: "Round up" }));

    expect(vi.mocked(post).mock.calls).toEqual([["/projects/p1/definition-requests/rounding/answer", { answer: "Round up" }]]);
    expect(within(rounding).getByRole("button", { name: "Round down" })).toBeDisabled();
    expect(within(screen.getByRole("group", { name: "Question store?" })).getByRole("button", { name: "Yes" })).toBeDisabled();
  });

  it("responde por escrito o pedido sem opções de outro projeto", async () => {
    serveAwaiting([DELIVERIES, STOREFRONT]);
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    const route = await screen.findByRole("article", { name: "Request route?" });
    await userEvent.type(within(route).getByRole("textbox", { name: "Your answer" }), "Use the shortest route.");
    await userEvent.click(within(route).getByRole("button", { name: "Answer" }));

    expect(vi.mocked(post).mock.calls).toEqual([["/projects/p2/definition-requests/route/answer", { answer: "Use the shortest route." }]]);
  });

  it("mostra o motivo no item quando a resposta é recusada, e deixa responder de novo", async () => {
    serveAwaiting([STOREFRONT]);
    vi.mocked(post).mockRejectedValue(apiReject(409, "this definition request is no longer open (answered)"));
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    const rounding = await screen.findByRole("article", { name: "Request rounding?" });
    await userEvent.click(within(rounding).getByRole("button", { name: "Round up" }));

    expect(await within(rounding).findByRole("alert")).toHaveTextContent("The answer was not recorded: this definition request is no longer open (answered)");
    expect(within(rounding).getByRole("button", { name: "Round up" })).toBeEnabled();
  });

  it("diz que não há nada esperando quando nenhum projeto tem item aberto", async () => {
    serveAwaiting([]);
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    expect(await screen.findByText("Nothing is waiting for your answer in any project.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Waiting for your answer" })).toBeInTheDocument();
  });

  it("mostra o erro com tentar de novo quando a lista não carrega", async () => {
    serveAwaiting(apiReject(500, "the store is unreadable"));
    renderApp(<AllProjectsAwaiting onBack={vi.fn()} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("the store is unreadable");
    serveAwaiting([STOREFRONT]);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("region", { name: "storefront" })).toBeInTheDocument();
  });

  it("o botão de voltar devolve ao painel deste projeto", async () => {
    serveAwaiting([]);
    const onBack = vi.fn();
    renderApp(<AllProjectsAwaiting onBack={onBack} />);

    await userEvent.click(screen.getByRole("button", { name: "Back to this project" }));

    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
