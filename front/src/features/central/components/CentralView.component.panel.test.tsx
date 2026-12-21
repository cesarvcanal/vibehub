import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CentralPanel, CentralPendency, CentralTask, CentralTaskState, DefinitionRequest, ProjectDefinitionRequests } from "@/api/types";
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
  SdkChatView: (props: ChatCallbacks & { cardId: string }) => {
    chatCallbacks.onCentralPanelChanged = props.onCentralPanelChanged;
    chatCallbacks.onDefinitionRequestsChanged = props.onDefinitionRequestsChanged;
    chatCallbacks.onStatus = props.onStatus;
    chatCallbacks.onUploadImage = props.onUploadImage;
    return <div role="log" data-card={props.cardId} />;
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

const NO_DEFINITION_REQUESTS: ProjectDefinitionRequests = { canAnswer: false, requests: [] };

function servePanel(
  panel: CentralPanel | Error, definitionRequests: ProjectDefinitionRequests = NO_DEFINITION_REQUESTS, ownRequests: DefinitionRequest[] = [],
): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === "/features") return Promise.resolve({ sdkChat: true });
    if (url === "/projects/p1/cards") return Promise.resolve({ cards: [WORK_CARD] });
    if (url === "/cards/central-1/central/panel") return panel instanceof Error ? Promise.reject(panel) : Promise.resolve(panel);
    if (url === "/projects/p1/definition-requests") return Promise.resolve(definitionRequests);
    if (url === "/cards/central-1/definition-requests") return Promise.resolve({ requests: ownRequests });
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
    expect(within(panel).getByRole("heading", { name: "Waiting on you 2" })).toBeTruthy();
    expect(screen.getByRole("log").getAttribute("data-card")).toBe("central-1");
    expect(screen.queryByRole("button", { name: /Open decisions and tasks/ })).toBeNull();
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

  it("a resposta de quem decide à pergunta da própria central aparece no painel como respondida, e o aviso da conversa a relê", async () => {
    servePanel({ pendencies: [], tasks: [] }, NO_DEFINITION_REQUESTS, [{
      id: "r2", projectId: "p1", cardId: "central-1", kind: "definition", question: "Keep a price history table?", blocks: "Price history",
      blocksWorkNow: false, state: "answered", createdAt: 1, sentAt: 2, answer: "Current history plus a mandatory reason",
      answeredBy: { id: "u3", username: "cesar" }, answeredAt: 3, deliveredAt: 4,
    }]);
    renderWorkspace();

    const panel = await screen.findByRole("complementary", { name: "Decisions and tasks" });
    const answered = await within(panel).findByRole("group", { name: "Keep a price history table?" });
    expect(within(answered).getByText("Answered")).toBeTruthy();
    expect(within(answered).getByText("cesar answered: Current history plus a mandatory reason")).toBeTruthy();

    const readsOfOwn = (): number => vi.mocked(get).mock.calls.filter(([url]) => url === "/cards/central-1/definition-requests").length;
    const readsBefore = readsOfOwn();
    act(() => chatCallbacks.onDefinitionRequestsChanged?.());
    await waitFor(() => expect(readsOfOwn()).toBe(readsBefore + 1));
  });

  it("a imagem colada na conversa da central sobe para a central, e o caminho vai na mensagem", async () => {
    servePanel({ pendencies: [], tasks: [] });
    vi.mocked(post).mockImplementation((url: string) => {
      if (url === "/projects/p1/central") return Promise.resolve({ card: CENTRAL });
      if (url === "/cards/central-1/upload") return Promise.resolve({ path: "/work/.uploads/central-1/1-print.png" });
      return Promise.reject(new Error(`unexpected POST ${url}`));
    });
    renderWorkspace();
    await screen.findByRole("log");

    const print = new File(["png"], "print.png", { type: "image/png" });
    const path = await chatCallbacks.onUploadImage?.(print);

    expect(path).toBe("/work/.uploads/central-1/1-print.png");
    expect(vi.mocked(post).mock.calls.filter(([url]) => url === "/cards/central-1/upload").map(([, body]) => body)).toEqual([print]);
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
});
