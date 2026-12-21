import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  AwaitingAnswersProject, CentralPanel, CentralPendency, CentralTask, CentralTaskState, DefinitionRequest, ProjectDefinitionRequests, SentDefinitionRequests,
} from "@/api/types";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { CentralView } from "@/features/central/components/CentralView.component";
import { THREE_COLUMNS_QUERY } from "@/features/central/constants/centralQuery.constant";
import { get, post } from "@/lib/api";
import { apiReject, renderApp, setupState } from "@/test/render";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

interface ChatCallbacks {
  onCentralPanelChanged?: () => void;
  onDefinitionRequestsChanged?: () => void;
  onStatus?: (connection: string) => void;
  onUploadImage?: (file: File) => Promise<string | null>;
}

const chatCallbacks: ChatCallbacks = {};

vi.mock("@/features/board/components/SdkChatView", () => ({
  SdkChatView: (props: ChatCallbacks & { cardId: string; footer?: React.ReactNode }) => {
    chatCallbacks.onCentralPanelChanged = props.onCentralPanelChanged;
    chatCallbacks.onDefinitionRequestsChanged = props.onDefinitionRequestsChanged;
    chatCallbacks.onStatus = props.onStatus;
    chatCallbacks.onUploadImage = props.onUploadImage;
    return (
      <div role="log" data-card={props.cardId}>
        {props.footer}
      </div>
    );
  },
}));

const PROJECT: BoardProject = { id: "p1", name: "storefront", baseBranch: "main", position: 0, createdAt: 1 };
const CENTRAL: BoardCard = {
  id: "central-1", projectId: "p1", title: "Central", column: "backlog", central: true,
  tmuxSession: "card-central-1", worktreeSlug: "central-1", createdAt: 1,
};
const WORK_CARD: BoardCard = {
  id: "work-1", projectId: "p1", title: "Checkout rounding", column: "working", tmuxSession: "card-work-1", worktreeSlug: "work-1", createdAt: 1,
};

function pendency(id: string, fields: Partial<CentralPendency> = {}): CentralPendency {
  return { id, centralId: CENTRAL.id, question: `Question ${id}?`, blocks: `Task of ${id}`, state: "open", createdAt: 1, ...fields };
}

function task(id: string, state: CentralTaskState, fields: Partial<CentralTask> = {}): CentralTask {
  return { id, centralId: CENTRAL.id, title: `Task ${id}`, state, createdAt: 1, updatedAt: 1, ...fields };
}

const STORE_PENDENCY = pendency("store", { question: "Which store for the test?", options: ["Warehouse (recommended)", "Downtown"], createdAt: 10 });
const PUBLISH_PENDENCY = pendency("publish", { question: "Publish with the caveat?", options: ["Publish", "Hold"], createdAt: 20 });

const OTHER_PROJECT_AWAITING: AwaitingAnswersProject = {
  projectId: "p2", projectName: "deliveries", centralId: "central-2",
  pendencies: [{ id: "route", centralId: "central-2", question: "Which route first?", options: ["North", "South"], blocks: "The route plan", state: "open", createdAt: 1 }],
  requests: [],
};
const NO_DEFINITION_REQUESTS: ProjectDefinitionRequests = { canAnswer: false, requests: [] };
const SENT_REQUESTS_URL = "/projects/p1/definition-requests/sent";
const NO_SENT_REQUESTS: SentDefinitionRequests = { requests: [] };

function servePanel(
  panel: CentralPanel | Error, definitionRequests: ProjectDefinitionRequests = NO_DEFINITION_REQUESTS, sentRequests: SentDefinitionRequests = NO_SENT_REQUESTS,
  centralRequests: DefinitionRequest[] = [],
): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === "/features") return Promise.resolve({ sdkChat: true });
    if (url === "/projects/p1/cards") return Promise.resolve({ cards: [WORK_CARD] });
    if (url === "/cards/central-1/central/panel") return panel instanceof Error ? Promise.reject(panel) : Promise.resolve(panel);
    if (url === "/projects/p1/definition-requests") return Promise.resolve(definitionRequests);
    if (url === SENT_REQUESTS_URL) return Promise.resolve(sentRequests);
    if (url === "/cards/central-1/definition-requests") return Promise.resolve({ canAnswer: false, requests: centralRequests });
    if (url === "/me/awaiting-answers") return Promise.resolve({ projects: [OTHER_PROJECT_AWAITING] });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function serveAnswer(answerOf: () => Promise<unknown> = () => new Promise(() => undefined)): void {
  vi.mocked(post).mockImplementation((url: string) => (url === "/projects/p1/central" ? Promise.resolve({ card: CENTRAL }) : answerOf()));
}

function answerCalls(): unknown[][] {
  return vi.mocked(post).mock.calls.filter(([url]) => url !== "/projects/p1/central");
}

function setScreenWidth(fitsThreeColumns: boolean): void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === THREE_COLUMNS_QUERY && fitsThreeColumns, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  onTestFinished(() => {
    window.matchMedia = original;
  });
}

function renderWorkspace() {
  return renderApp(<CentralView project={PROJECT} onOpenMenu={vi.fn()} />);
}

function panelCalls(): number {
  return vi.mocked(get).mock.calls.filter(([url]) => url === "/cards/central-1/central/panel").length;
}

describe("CentralView com a central aberta, em tela larga", () => {
  beforeEach(() => {
    vi.mocked(post).mockReset();
    serveAnswer();
    setScreenWidth(true);
  });

  it("mostra o painel ao lado da conversa, com a pendência mais antiga expandida e as outras recolhidas", async () => {
    servePanel({ pendencies: [PUBLISH_PENDENCY, STORE_PENDENCY, pendency("answered", { state: "answered" })], tasks: [] });
    renderWorkspace();

    const panel = await screen.findByRole("complementary", { name: "Decisions and tasks" });
    const options = await within(panel).findByRole("group", { name: "Which store for the test?" });
    expect(within(options).getAllByRole("button").map((button) => button.textContent)).toEqual(["Warehouse (recommended)", "Downtown"]);
    expect(within(panel).getByText("Blocks: Task of store")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /Publish with the caveat\?/, expanded: false })).toBeTruthy();
    expect(within(panel).queryByText("Question answered?")).toBeNull();
    expect(within(panel).getByRole("heading", { name: "Questions from the coordinator 2" })).toBeTruthy();
    expect(screen.getByRole("log").getAttribute("data-card")).toBe("central-1");
    expect(screen.queryByRole("button", { name: /Open decisions and tasks/ })).toBeNull();
  });

  it("Todos os projetos, no topo do painel ao lado da conversa, mostra o que espera resposta nos outros projetos, e voltar devolve o painel", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    renderWorkspace();
    const panel = await screen.findByRole("complementary", { name: "Decisions and tasks" });

    await userEvent.click(await within(panel).findByRole("button", { name: "All projects" }));

    expect(await within(panel).findByRole("link", { name: "deliveries" })).toHaveAttribute("href", "/?project=p2&central=1");
    expect(within(panel).queryByText("Which store for the test?")).toBeNull();
    await userEvent.click(within(panel).getByRole("button", { name: "Back to this project" }));
    expect(await within(panel).findByText("Which store for the test?")).toBeTruthy();
  });

  it("os pedidos de definição dos cards do projeto vêm antes das pendências da própria central, e o aviso do painel os relê", async () => {
    servePanel(
      { pendencies: [STORE_PENDENCY], tasks: [] },
      {
        canAnswer: true,
        requests: [{
          id: "r1", projectId: "p1", cardId: "work-1", kind: "definition", question: "Round the total up or down?", options: ["Round down", "Round up"],
          blocks: "The checkout total", blocksWorkNow: true, state: "sent", createdAt: 1, sentAt: 2,
          requestedBy: { id: "u2", username: "robin" }, cardTitle: "Checkout rounding", cardReachable: true,
        }],
      },
    );
    renderWorkspace();

    const panel = await screen.findByRole("complementary", { name: "Decisions and tasks" });
    const request = await within(panel).findByRole("group", { name: "Round the total up or down?" });
    const ownPendency = within(panel).getByRole("group", { name: "Which store for the test?" });
    expect(request.compareDocumentPosition(ownPendency) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const readsBefore = vi.mocked(get).mock.calls.filter(([url]) => url === "/projects/p1/definition-requests").length;
    act(() => chatCallbacks.onCentralPanelChanged?.());
    await waitFor(() =>
      expect(vi.mocked(get).mock.calls.filter(([url]) => url === "/projects/p1/definition-requests").length).toBe(readsBefore + 1),
    );
  });

  it("separa os pedidos de pessoas, as pendências do coordenador e os pedidos que a pessoa enviou, nesta ordem, e o aviso do painel relê os enviados", async () => {
    const requestFields = {
      projectId: "p1", cardId: "work-1", kind: "definition" as const, blocks: "The checkout total", blocksWorkNow: false, createdAt: 1, sentAt: 2,
      cardTitle: "Checkout rounding", cardReachable: true,
    };
    servePanel(
      { pendencies: [STORE_PENDENCY], tasks: [task("queued", "queued")] },
      { canAnswer: true, requests: [{ ...requestFields, id: "received", question: "Round up or down?", state: "sent", requestedBy: { id: "u2", username: "robin" } }] },
      {
        requests: [{
          ...requestFields, id: "sent", question: "Which currency?", state: "answered", answer: "The customer's", answeredAt: 5, deliveredAt: 6,
          requestedBy: { id: "u1", username: "sam" }, answeredBy: { id: "u2", username: "robin" },
        }],
      },
    );
    renderWorkspace();

    const panel = await screen.findByRole("complementary", { name: "Decisions and tasks" });
    await within(panel).findByRole("article", { name: "Which currency?" });
    expect(within(panel).getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual([
      "Requests from people1", "Questions from the coordinator1", "Requests you sent", "Tasks1",
    ]);
    expect(within(panel).getByText("Sent by people working on this project, from their conversations, for you to decide.")).toBeTruthy();
    expect(within(panel).getByText("Raised by the agent of this Central about the work you asked for here.")).toBeTruthy();

    const readsBefore = vi.mocked(get).mock.calls.filter(([url]) => url === SENT_REQUESTS_URL).length;
    act(() => chatCallbacks.onCentralPanelChanged?.());
    await waitFor(() => expect(vi.mocked(get).mock.calls.filter(([url]) => url === SENT_REQUESTS_URL).length).toBe(readsBefore + 1));
  });

  it("o rascunho que a central preparou para quem decide aparece junto da conversa e é enviado pela própria central", async () => {
    servePanel({ pendencies: [], tasks: [] }, NO_DEFINITION_REQUESTS, NO_SENT_REQUESTS, [{
      id: "r9", projectId: "p1", cardId: "central-1", kind: "definition", question: "Keep a price history table?", options: ["Yes", "No"],
      blocks: "Price history", blocksWorkNow: false, state: "draft", createdAt: 1,
    }]);
    renderWorkspace();

    const conversation = await screen.findByRole("log");
    const draft = await within(conversation).findByRole("group", { name: "Keep a price history table?" });
    await userEvent.click(within(draft).getByRole("button", { name: "Send to who decides" }));

    expect(answerCalls()).toEqual([["/cards/central-1/definition-requests/r9/send"]]);
  });

  it("o aviso de pedido mudado que chega pela conversa da central relê os pedidos dela e o painel", async () => {
    servePanel({ pendencies: [], tasks: [] });
    renderWorkspace();
    await screen.findByRole("log");
    const reads = (url: string): number => vi.mocked(get).mock.calls.filter(([calledUrl]) => calledUrl === url).length;
    await waitFor(() => expect(reads("/cards/central-1/definition-requests")).toBe(1));
    const sentBefore = reads(SENT_REQUESTS_URL);

    act(() => chatCallbacks.onDefinitionRequestsChanged?.());

    await waitFor(() => expect(reads("/cards/central-1/definition-requests")).toBe(2));
    await waitFor(() => expect(reads(SENT_REQUESTS_URL)).toBe(sentBefore + 1));
  });

  it("a imagem colada na conversa da central sobe para a central, e o caminho vai na mensagem", async () => {
    servePanel({ pendencies: [], tasks: [] });
    serveAnswer(() => Promise.resolve({ path: "/work/.uploads/central-1/1-print.png" }));
    renderWorkspace();
    await screen.findByRole("log");

    const print = new File(["png"], "print.png", { type: "image/png" });
    const path = await chatCallbacks.onUploadImage?.(print);

    expect(path).toBe("/work/.uploads/central-1/1-print.png");
    expect(answerCalls().map(([url, body]) => [url, body])).toEqual([["/cards/central-1/upload", print]]);
  });

  it("clicar na pendência recolhida expande as opções dela", async () => {
    servePanel({ pendencies: [STORE_PENDENCY, PUBLISH_PENDENCY], tasks: [] });
    renderWorkspace();

    await userEvent.click(await screen.findByRole("button", { name: /Publish with the caveat\?/ }));

    expect(within(screen.getByRole("group", { name: "Publish with the caveat?" })).getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByRole("group", { name: "Which store for the test?" })).toBeNull();
  });

  it("clicar numa opção envia a resposta, e a pendência respondida sai da lista", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    serveAnswer(() => {
      servePanel({ pendencies: [{ ...STORE_PENDENCY, state: "answered", answer: "Downtown" }], tasks: [] });
      return Promise.resolve({ pendency: { ...STORE_PENDENCY, state: "answered", answer: "Downtown" } });
    });
    renderWorkspace();

    await userEvent.click(await screen.findByRole("button", { name: "Downtown" }));

    await screen.findByText("Nothing is waiting on you. When the coordinator needs a decision, it shows up here.");
    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/store/answer", { answer: "Downtown" }]]);
    expect(screen.queryByText("Which store for the test?")).toBeNull();
  });

  it("enquanto a resposta é enviada as opções ficam travadas: dois cliques enviam uma resposta só", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    renderWorkspace();

    const option = await screen.findByRole("button", { name: "Downtown" });
    await userEvent.click(option);
    await userEvent.click(option);
    await userEvent.click(screen.getByRole("button", { name: "Warehouse (recommended)" }));

    expect(answerCalls()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Downtown" })).toHaveProperty("disabled", true);
  });

  it("depois de o servidor aceitar a resposta as opções seguem travadas até o painel recarregar sem a pendência", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    const reload: { finish: (panel: CentralPanel) => void } = { finish: () => undefined };
    const reloadedPanel = new Promise<CentralPanel>((finish) => { reload.finish = finish; });
    serveAnswer(() => {
      vi.mocked(get).mockImplementation((url: string) => {
        if (url === "/cards/central-1/central/panel") return reloadedPanel;
        if (url === SENT_REQUESTS_URL) return Promise.resolve(NO_SENT_REQUESTS);
        return Promise.resolve(url === "/projects/p1/definition-requests" ? NO_DEFINITION_REQUESTS : { openPendencies: 0 });
      });
      return Promise.resolve({ pendency: { ...STORE_PENDENCY, state: "answered", answer: "Downtown" } });
    });
    renderWorkspace();

    await userEvent.click(await screen.findByRole("button", { name: "Downtown" }));
    await waitFor(() => expect(panelCalls()).toBeGreaterThan(1));

    expect(screen.getByRole("button", { name: "Downtown" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Warehouse (recommended)" })).toHaveProperty("disabled", true);
    reload.finish({ pendencies: [], tasks: [] });
    await screen.findByText("Nothing is waiting on you. When the coordinator needs a decision, it shows up here.");
  });

  it("a opção recomendada leva a marca da tela, e a resposta enviada é só o texto da opção", async () => {
    servePanel({ pendencies: [pendency("ship", { question: "Ship today?", options: ["Ship", "Hold"], recommendedOption: "Ship" })], tasks: [] });
    serveAnswer(() => new Promise(() => undefined));
    renderWorkspace();

    const options = await screen.findByRole("group", { name: "Ship today?" });
    expect(within(options).getAllByRole("button").map((button) => button.textContent)).toEqual(["Ship (recommended)", "Hold"]);
    await userEvent.click(within(options).getByRole("button", { name: "Ship (recommended)" }));

    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/ship/answer", { answer: "Ship" }]]);
  });

  it("sem opção recomendada nenhuma opção leva a marca", async () => {
    servePanel({ pendencies: [PUBLISH_PENDENCY], tasks: [] });
    renderWorkspace();

    const options = await screen.findByRole("group", { name: "Publish with the caveat?" });
    expect(within(options).getAllByRole("button").map((button) => button.textContent)).toEqual(["Publish", "Hold"]);
  });

  it("a instrução escrita vai junto com a opção clicada, em campo próprio", async () => {
    servePanel({ pendencies: [PUBLISH_PENDENCY], tasks: [] });
    serveAnswer(() => new Promise(() => undefined));
    renderWorkspace();

    await userEvent.type(await screen.findByRole("textbox", { name: "Instruction or another answer (optional)" }), "Only after lunch");
    await userEvent.click(screen.getByRole("button", { name: "Hold" }));

    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/publish/answer", { answer: "Hold", instruction: "Only after lunch" }]]);
  });

  it("com texto escrito a pessoa pode responder só com ele, sem escolher opção", async () => {
    servePanel({ pendencies: [PUBLISH_PENDENCY], tasks: [] });
    serveAnswer(() => new Promise(() => undefined));
    renderWorkspace();

    await userEvent.type(await screen.findByRole("textbox", { name: "Instruction or another answer (optional)" }), "Publish half today");
    await userEvent.click(screen.getByRole("button", { name: "Answer with this text only" }));

    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/publish/answer", { instruction: "Publish half today" }]]);
    expect(screen.getByRole("button", { name: "Answer with this text only" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Hold" })).toHaveProperty("disabled", true);
  });

  it.each([["vazio", ""], ["só com espaços", "   "]])("com o campo de instrução %s o clique na opção envia só a opção, e não há botão de responder só com texto", async (_case, typed) => {
    servePanel({ pendencies: [PUBLISH_PENDENCY], tasks: [] });
    serveAnswer(() => new Promise(() => undefined));
    renderWorkspace();

    const instruction = await screen.findByRole("textbox", { name: "Instruction or another answer (optional)" });
    if (typed) await userEvent.type(instruction, typed);
    expect(screen.queryByRole("button", { name: "Answer with this text only" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Publish" }));

    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/publish/answer", { answer: "Publish" }]]);
  });

  it("pergunta aberta tem campo de texto, e só envia quando há texto", async () => {
    servePanel({ pendencies: [pendency("open-question", { question: "What goes in the report?" })], tasks: [] });
    renderWorkspace();

    const send = await screen.findByRole("button", { name: "Answer" });
    expect(send).toHaveProperty("disabled", true);
    await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Only the totals by store");
    await userEvent.click(send);

    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/open-question/answer", { answer: "Only the totals by store" }]]);
  });

  it("a resposta que o servidor não entregou aparece com o motivo, e a pendência continua na lista", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    serveAnswer(() => Promise.reject(apiReject(502, "the terminal has no live session")));
    renderWorkspace();

    await userEvent.click(await screen.findByRole("button", { name: "Downtown" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The answer was not delivered: the terminal has no live session");
    expect(screen.getByRole("button", { name: "Downtown" })).toHaveProperty("disabled", false);
  });

  it("lista as tarefas abertas pelo estado, com o estado escrito e a nota, e guarda as encerradas recolhidas", async () => {
    servePanel({
      pendencies: [],
      tasks: [
        task("queued", "queued"),
        task("working", "working", { note: "running the tests" }),
        task("waiting", "waiting_owner"),
        task("review", "ready_for_review"),
        task("delivered", "delivered", { updatedAt: 5 }),
        task("cancelled", "cancelled", { updatedAt: 9 }),
      ],
    });
    renderWorkspace();

    const openTasks = await screen.findByRole("list", { name: "Tasks 4" });
    expect(within(openTasks).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Task waitingWaiting on you",
      "Task reviewReady for your review",
      "Task workingWorking · running the tests",
      "Task queuedQueued",
    ]);
    expect(screen.queryByText("Task delivered")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "2 closed", expanded: false }));
    expect(screen.getByText("Task cancelled").closest("li")?.textContent).toBe("Task cancelledCancelled");
    expect(screen.getByText("Task delivered").closest("li")?.textContent).toBe("Task deliveredDelivered");
  });

  it("a tarefa com um card que a pessoa alcança abre esse card; sem card, ou com card fora do alcance, é só texto", async () => {
    servePanel({
      pendencies: [],
      tasks: [task("linked", "working", { cardId: WORK_CARD.id }), task("unreachable", "working", { cardId: "hidden-card" }), task("plain", "queued")],
    });
    renderWorkspace();

    const link = await screen.findByRole("link", { name: "Task linked" });
    expect(link.getAttribute("href")).toBe("/?project=p1&card=work-1");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByText("Task unreachable")).toBeTruthy();
  });

  it("sem nada registrado explica o que vai aparecer em cada parte", async () => {
    servePanel({ pendencies: [], tasks: [] });
    renderWorkspace();

    expect(await screen.findByText("Nothing is waiting on you. When the coordinator needs a decision, it shows up here.")).toBeTruthy();
    expect(screen.getByText("No tasks yet. The coordinator lists here what you ask for.")).toBeTruthy();
  });

  it("falha ao carregar o painel aparece com o motivo, sem derrubar a conversa, e Tentar de novo recarrega", async () => {
    servePanel(apiReject(500, "disk unavailable"));
    renderWorkspace();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Decisions and tasks could not be loaded.");
    expect(alert.textContent).toContain("disk unavailable");
    expect(screen.getByRole("log")).toBeTruthy();
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [] });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Which store for the test?")).toBeTruthy();
  });

  it("o aviso de mudança que chega pela conversa recarrega o painel sem recarregar a página", async () => {
    servePanel({ pendencies: [], tasks: [] });
    renderWorkspace();
    await screen.findByText("No tasks yet. The coordinator lists here what you ask for.");
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [task("new", "working")] });

    act(() => chatCallbacks.onCentralPanelChanged?.());

    expect(await screen.findByText("Which store for the test?")).toBeTruthy();
    expect(screen.getByText("Task new")).toBeTruthy();
  });

  it("a conversa que reconecta recarrega o painel, que pode ter mudado enquanto ela estava fora", async () => {
    servePanel({ pendencies: [], tasks: [] });
    renderWorkspace();
    await screen.findByText("No tasks yet. The coordinator lists here what you ask for.");
    const callsBeforeReconnect = panelCalls();

    act(() => chatCallbacks.onStatus?.("reconnecting"));
    expect(panelCalls()).toBe(callsBeforeReconnect);
    act(() => chatCallbacks.onStatus?.("open"));

    await waitFor(() => expect(panelCalls()).toBe(callsBeforeReconnect + 1));
  });
});

describe("CentralView com a central aberta, em tela estreita", () => {
  beforeEach(() => {
    vi.mocked(post).mockReset();
    serveAnswer();
    setScreenWidth(false);
  });

  it("o painel sai do lado da conversa e vira um botão no cabeçalho, com a contagem de pendências", async () => {
    servePanel({ pendencies: [STORE_PENDENCY, PUBLISH_PENDENCY], tasks: [] });
    renderWorkspace();

    const openPanel = await screen.findByRole("button", { name: "Open decisions and tasks: 2 decisions waiting on you" });
    expect(openPanel.textContent).toBe("Decisions and tasks2");
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByText("Which store for the test?")).toBeNull();
    expect(screen.getByRole("log")).toBeTruthy();
  });

  it("sem pendência aberta o botão não mostra número", async () => {
    servePanel({ pendencies: [], tasks: [task("only", "working")] });
    renderWorkspace();

    const openPanel = await screen.findByRole("button", { name: "Open decisions and tasks: 0 decisions waiting on you" });
    await waitFor(() => expect(panelCalls()).toBeGreaterThan(0));
    expect(openPanel.textContent).toBe("Decisions and tasks");
  });

  it("o botão abre a gaveta com o mesmo painel, e a resposta dada nela é enviada", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [task("only", "working")] });
    serveAnswer(() => Promise.resolve({ pendency: { ...STORE_PENDENCY, state: "answered", answer: "Downtown" } }));
    renderWorkspace();

    await userEvent.click(await screen.findByRole("button", { name: /Open decisions and tasks: 1 decision/ }));

    const drawer = await screen.findByRole("dialog", { name: "Decisions and tasks" });
    expect(within(drawer).getByText("Task only")).toBeTruthy();
    await userEvent.click(within(drawer).getByRole("button", { name: "Downtown" }));
    expect(answerCalls()).toEqual([["/cards/central-1/central/pendencies/store/answer", { answer: "Downtown" }]]);
    await userEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("na gaveta, Todos os projetos troca o painel pela visão de todos os projetos, responde ali e volta ao painel deste projeto", async () => {
    servePanel({ pendencies: [STORE_PENDENCY], tasks: [task("only", "working")] });
    renderWorkspace();
    await userEvent.click(await screen.findByRole("button", { name: /Open decisions and tasks: 1 decision/ }));
    const drawer = await screen.findByRole("dialog", { name: "Decisions and tasks" });

    await userEvent.click(within(drawer).getByRole("button", { name: "All projects" }));

    const deliveries = await within(drawer).findByRole("region", { name: "deliveries" });
    expect(within(drawer).queryByText("Task only")).toBeNull();
    await userEvent.click(within(deliveries).getByRole("button", { name: "South" }));
    expect(answerCalls()).toEqual([["/cards/central-2/central/pendencies/route/answer", { answer: "South" }]]);
    await userEvent.click(within(drawer).getByRole("button", { name: "Back to this project" }));
    expect(await within(drawer).findByText("Task only")).toBeTruthy();
  });
});
