import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { RouterSearch } from "@/test/RouterSearch";
import { BoardPage } from "@/features/board/BoardPage";
import { renderApp, setupState } from "@/test/render";
import { del, get, patch, post } from "@/lib/api";
import { MOBILE_QUERY } from "@/lib/useIsMobile";
import type { BoardCard, BoardProject } from "@/features/board/api";
import type { PlatformFailure } from "@/api/types";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const terminalMounts: string[] = [];
vi.mock("@/features/board/components/CardTerminalView", () => ({
  CardTerminalView: ({ cardId, active, onOpenMenu }: { cardId: string; active?: boolean; onOpenMenu?: () => void }) => {
    useEffect(() => {
      terminalMounts.push(cardId);
    }, [cardId]);
    return (
      <div data-testid="terminal" data-card={cardId} data-active={active ? "true" : "false"}>
        {cardId}
        {onOpenMenu ? (
          <button type="button" onClick={onOpenMenu}>
            Open the card list
          </button>
        ) : null}
      </div>
    );
  },
}));

const BILLING: BoardProject = { id: "p1", name: "billing", repoFullName: "acme/billing", baseBranch: "dev", position: 0, createdAt: 1 };
const GATEWAY: BoardProject = { id: "p2", name: "gateway", repoFullName: "acme/gateway", baseBranch: "main", position: 1, createdAt: 2 };
const PROJECTS = [BILLING, GATEWAY];

const BACKLOG_CARD: BoardCard = {
  id: "c1", projectId: "p1", title: "fix the totals", column: "backlog", position: 0,
  tmuxSession: "card-c1", worktreeSlug: "fix-the-totals-c1", createdAt: 1,
};
const WORKING_CARD: BoardCard = {
  id: "c2", projectId: "p1", title: "chase the flake", column: "working", position: 0,
  tmuxSession: "card-c2", worktreeSlug: "chase-the-flake-c2", status: "working", openedAt: 10, createdAt: 2,
  lastMessageAt: 300, lastMessageFrom: "user",
};
const WAITING_CARD: BoardCard = {
  id: "c3", projectId: "p1", title: "waiting on review", column: "waiting", position: 0,
  tmuxSession: "card-c3", worktreeSlug: "waiting-on-review-c3", status: "waiting", openedAt: 5, createdAt: 3,
  lastMessageAt: 200, lastMessageFrom: "agent",
};
const GATEWAY_CARD: BoardCard = {
  id: "c4", projectId: "p2", title: "rotate the key", column: "waiting", position: 0,
  tmuxSession: "card-c4", worktreeSlug: "rotate-the-key-c4", status: "waiting", openedAt: 8, createdAt: 4,
  lastMessageAt: 400, lastMessageFrom: "agent",
};
const CARDS = [BACKLOG_CARD, WORKING_CARD, WAITING_CARD, GATEWAY_CARD];
const REVIEWED_CARD: BoardCard = { ...WORKING_CARD, review: { id: "r1", prNumber: 552, phase: "fixing", round: 2 } };

const PLATFORM_FAILURE: PlatformFailure = {
  id: "f1", signature: "backend_error|services/board|write failed", source: "backend_error", status: "open",
  component: "services/board", symptom: "write failed", evidence: "mensagem: write failed",
  occurrences: 1, affectedCardIds: [], firstSeenAt: 0, lastSeenAt: 0,
};

interface ServedInstall {
  cards?: BoardCard[];
  projects?: BoardProject[];
  role?: "owner" | "member";
  platformFailures?: PlatformFailure[];
}

function serveInstall(install: ServedInstall = {}): void {
  const servedCards = install.cards ?? CARDS;
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: install.role ?? "owner" } });
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/projects") return Promise.resolve({ projects: install.projects ?? PROJECTS });
    if (url === "/cards") return Promise.resolve({ cards: servedCards });
    const projectCards = /^\/projects\/([^/]+)\/cards$/.exec(url);
    if (projectCards) return Promise.resolve({ cards: servedCards.filter((card) => card.projectId === projectCards[1]) });
    if (url === "/features") return Promise.resolve({ doneRetentionDays: 0 });
    if (url === "/accounts") return Promise.resolve({ accounts: [{ slug: "personal", name: "Personal", createdAt: 1 }], defaultLabel: "Main" });
    if (url === "/runner") return Promise.resolve(setupState().runner);
    if (url === "/platform-failures" && install.platformFailures) return Promise.resolve({ failures: install.platformFailures });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function listCardRequests(): string[] {
  return vi.mocked(get).mock.calls.map(([url]) => url).filter((url) => url.endsWith("/cards"));
}

function findActiveTerminal(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-card-pane][data-active="true"] [data-testid="terminal"]');
}

function listLivePanes(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-card-pane]")).map(
    (pane) => pane.getAttribute("data-card-pane") ?? "",
  );
}

function findSidebar(): HTMLElement {
  return screen.getByRole("navigation", { name: "Projects" });
}

function listConversationTitles(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-conversation-row]")).map(
    (row) => within(row).getAllByRole("link")[0]?.textContent ?? "",
  );
}

async function findConversationPicker(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: "Pick a conversation" });
}

async function findConversation(title: string | RegExp): Promise<HTMLElement> {
  return await within(await screen.findByRole("navigation", { name: "Projects" })).findByRole("link", { name: title });
}

function setViewport(isMobile: boolean): void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === MOBILE_QUERY ? isMobile : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  onTestFinished(() => {
    window.matchMedia = originalMatchMedia;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  terminalMounts.length = 0;
  serveInstall();
});

describe("BoardPage — a tela principal é a lista de conversas", () => {
  it("sem nada escolhido, lista as conversas de todos os projetos pela última fala e convida a escolher uma", async () => {
    renderApp(<BoardPage />);
    await findConversation("rotate the key");
    expect(listConversationTitles()).toEqual(["rotate the key", "chase the flake", "waiting on review", "fix the totals"]);
    expect(screen.getByRole("heading", { name: "Pick a conversation" })).toBeInTheDocument();
    expect(findActiveTerminal()).toBeNull();
  });

  it("não mostra mais as colunas do quadro", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(screen.queryByRole("region", { name: /Backlog|Working|Waiting|Paused|Done/ })).not.toBeInTheDocument();
  });

  it("com um projeto na URL, lista só as conversas dele", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(listConversationTitles()).toEqual(["chase the flake", "waiting on review", "fix the totals"]);
    expect(screen.getByRole("button", { name: "Switch project" })).toHaveTextContent("billing");
  });

  it("busca a lista numa requisição só: os cards do projeto escolhido, ou os de todos quando não há projeto", async () => {
    const allProjects = renderApp(<BoardPage />);
    await findConversation("rotate the key");
    expect(listCardRequests()).toEqual(["/cards"]);
    allProjects.unmount();

    vi.mocked(get).mockClear();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(listCardRequests()).toEqual(["/projects/p1/cards"]);
  });

  it("o id de um projeto que não existe mais cai na lista de todos os projetos", async () => {
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=deleted&card=c9" });
    await findConversation("rotate the key");
    expect(screen.getByRole("button", { name: "Switch project" })).toHaveTextContent("All projects");
    await waitFor(() => expect(screen.getByTestId("url")).toBeEmptyDOMElement());
    expect(findActiveTerminal()).toBeNull();
  });

  it("sem nenhum projeto, convida o dono a criar o primeiro e não mostra menu lateral", async () => {
    serveInstall({ projects: [], cards: [] });
    renderApp(<BoardPage />);
    expect(await screen.findByRole("button", { name: /Create the first project/ })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Projects" })).not.toBeInTheDocument();
  });

  it("o membro sem nada compartilhado lê por que a tela está vazia, sem botão de criar", async () => {
    serveInstall({ projects: [], cards: [], role: "member" });
    renderApp(<BoardPage />);
    expect(await screen.findByText(/Nothing has been shared with you yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Create the first project/ })).not.toBeInTheDocument();
  });

  it("o membro não vê Nova conversa na lista nem no painel de escolha", async () => {
    serveInstall({ role: "member" });
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(await screen.findByText("Open one from the list.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New conversation" })).not.toBeInTheDocument();
  });
});

describe("BoardPage — a conversa abre à direita da lista", () => {
  it("o card da URL abre o terminal dele com a lista ao lado", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(screen.getByTestId("card-layout")).toBeInTheDocument();
    expect(await findConversation("chase the flake")).toHaveAttribute("aria-current", "true");
  });

  it("clicar numa conversa põe o card na URL e abre o terminal", async () => {
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1" });
    const conversation = await findConversation("chase the flake");
    expect(conversation).toHaveAttribute("href", "?project=p1&card=c2");
    await user.click(conversation);
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&card=c2");
  });

  it("clicar de novo na conversa aberta fecha a conversa e volta ao painel de escolha", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(await findConversation("chase the flake"));
    await waitFor(() => expect(findActiveTerminal()).toBeNull());
    expect(screen.getByRole("heading", { name: "Pick a conversation" })).toBeInTheDocument();
  });

  it("a conversa aberta a partir de todos os projetos abre no projeto dela", async () => {
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>);
    await user.click(await findConversation("rotate the key"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c4"));
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p2&card=c4");
    expect(screen.getByRole("button", { name: "Switch project" })).toHaveTextContent("gateway");
  });

  it("trocar de projeto pelo seletor troca a lista e guarda o terminal que ficou para trás", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(screen.getByRole("button", { name: "Switch project" }));
    await user.click(await screen.findByRole("menuitem", { name: "gateway" }));
    await findConversation("rotate the key");
    expect(listConversationTitles()).toEqual(["rotate the key"]);
    expect(findActiveTerminal()).toBeNull();
    expect(listLivePanes()).toEqual(["c2"]);
  });

  it("a tela da conversa corta o que transborda, para nada rolar a página inteira", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(await findConversation("waiting on review"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c3"));
    expect(screen.getByTestId("card-layout")).toHaveClass("overflow-hidden");
    for (const pane of document.querySelectorAll("[data-card-pane]")) expect(pane).toHaveClass("overflow-hidden");
  });

  it("Escape sai da conversa aberta", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(findActiveTerminal()).toBeNull());
  });
});

describe("BoardPage — o título da aba", () => {
  it("é o nome do projeto escolhido", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    await waitFor(() => expect(document.title).toBe("billing"));
  });

  it("é só o nome do app com todos os projetos", async () => {
    renderApp(<BoardPage />);
    await findConversation("rotate the key");
    await waitFor(() => expect(document.title).toBe("vibehub"));
  });
});

describe("BoardPage — nova conversa", () => {
  it.each(["{Meta>}k{/Meta}", "{Control>}t{/Control}"])("o atalho %s abre o diálogo de novo card", async (shortcut) => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    await user.keyboard(shortcut);
    expect(await screen.findByRole("dialog")).toHaveTextContent(/New card/);
  });

  it("o botão da lista cria o card no projeto escolhido só com o título, e a conversa criada já abre no topo da lista", async () => {
    const createdCard: BoardCard = { ...BACKLOG_CARD, id: "new", title: "write the migration", createdAt: 999 };
    vi.mocked(post).mockImplementation(() => {
      serveInstall({ cards: [...CARDS, createdCard] });
      return Promise.resolve({ card: createdCard });
    });
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1" });
    await findConversation("chase the flake");
    await user.click(within(findSidebar()).getByRole("button", { name: "New conversation" }));
    await user.type(await screen.findByLabelText("Title"), "write the migration");
    await user.click(screen.getByRole("button", { name: /create card/i }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/cards", { projectId: "p1", title: "write the migration" }));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("new"));
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&card=new");
    await waitFor(() => expect(listConversationTitles()[0]).toBe("write the migration"));
  });

  it("com todos os projetos, o diálogo pergunta em qual projeto criar", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />);
    await findConversation("rotate the key");
    await user.click(within(findSidebar()).getByRole("button", { name: "New conversation" }));
    expect(within(await screen.findByRole("dialog")).getByLabelText(/project/i)).toBeInTheDocument();
  });

  it("o painel de escolha também oferece começar uma conversa nova", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await user.click(within(await findConversationPicker()).getByRole("button", { name: "New conversation" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(/New card/);
  });

  it("a escolha de conversa fica direto sobre o fundo da página, sem moldura de painel", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1" });
    expect(await findConversationPicker()).not.toHaveClass("panel");
  });

  it("a nova conversa da escolha é uma ação secundária em contorno, não o botão principal preenchido", async () => {
    renderApp(<BoardPage />, { route: "/?project=p1" });
    const newConversationButton = within(await findConversationPicker()).getByRole("button", { name: "New conversation" });
    expect(newConversationButton).toHaveClass("border-border");
    expect(newConversationButton).not.toHaveClass("bg-primary");
  });
});

describe("BoardPage — gerenciar o projeto escolhido", () => {
  it("mover o projeto para baixo grava a nova posição", async () => {
    vi.mocked(patch).mockResolvedValue({ projects: [{ ...GATEWAY, position: 0 }, { ...BILLING, position: 1 }] });
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    await user.click(screen.getByRole("button", { name: "Actions for billing" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move down" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/projects/p1/order", { position: 1 }));
  });

  it("excluir o projeto pede confirmação, apaga, volta para todos os projetos e fecha os terminais dele", async () => {
    vi.mocked(del).mockImplementation(() => {
      serveInstall({ projects: [GATEWAY], cards: [GATEWAY_CARD] });
      return Promise.resolve({ ok: true });
    });
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(screen.getByRole("button", { name: "Actions for billing" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete project…" }));
    expect(del).not.toHaveBeenCalled();
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete project" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/projects/p1"));
    await waitFor(() => expect(listLivePanes()).toEqual([]));
    await waitFor(() => expect(screen.getByTestId("url")).toBeEmptyDOMElement());
    await waitFor(() => expect(listConversationTitles()).toEqual(["rotate the key"]));
  });
});

describe("BoardPage — telas estreitas", () => {
  it("abaixo do desktop, o painel de escolha tem o botão que abre a lista como gaveta", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    const drawerHandle = await screen.findByRole("button", { name: "Open the projects and cards" });
    expect(drawerHandle.className).toContain("lg:hidden");
    await user.click(drawerHandle);
    expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
  });

  it("com a conversa aberta, quem abre a gaveta é a barra da conversa, e navegar fecha a gaveta", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(screen.queryByRole("button", { name: "Open the projects and cards" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open the card list" }));
    expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
    await user.click(await findConversation("waiting on review"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c3"));
    await waitFor(() => expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument());
  });

  it.each([
    ["sem projeto escolhido", "/", "rotate the key"],
    ["com um projeto escolhido", "/?project=p1", "chase the flake"],
  ])("no celular, %s, a lista de conversas é a própria tela", async (_scenario, route, conversationTitle) => {
    setViewport(true);
    renderApp(<BoardPage />, { route });
    await findConversation(conversationTitle);
    expect(findSidebar().className).toContain("w-full");
    expect(screen.getAllByRole("navigation", { name: "Projects" })).toHaveLength(1);
    expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open the projects and cards" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Pick a conversation" })).not.toBeInTheDocument();
    expect(within(findSidebar()).getByRole("button", { name: "New conversation" })).toBeInTheDocument();
  });

  it("no celular, com a lista como tela, o dono continua alcançando o aviso de falhas da plataforma", async () => {
    setViewport(true);
    serveInstall({ platformFailures: [PLATFORM_FAILURE] });
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(await within(findSidebar()).findByRole("button", { name: /vibehub failure/i })).toBeInTheDocument();
  });

  it("no celular, o membro não recebe o aviso de falhas da plataforma", async () => {
    setViewport(true);
    serveInstall({ role: "member", platformFailures: [PLATFORM_FAILURE] });
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(vi.mocked(get).mock.calls.some(([url]) => url === "/platform-failures")).toBe(false);
    expect(screen.queryByRole("button", { name: /vibehub failure/i })).not.toBeInTheDocument();
  });

  it("no computador, o aviso de falhas da plataforma aparece uma vez só, fora da lista", async () => {
    serveInstall({ platformFailures: [PLATFORM_FAILURE] });
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await findConversation("chase the flake");
    expect(await screen.findAllByRole("button", { name: /vibehub failure/i })).toHaveLength(1);
    expect(within(findSidebar()).queryByRole("button", { name: /vibehub failure/i })).not.toBeInTheDocument();
  });

  it("no celular, abrir uma conversa troca a lista pelo terminal, e a lista volta como gaveta", async () => {
    setViewport(true);
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1" });
    await user.click(await findConversation("chase the flake"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(findSidebar().className).not.toContain("w-full");
    expect(listCardRequests().every((url) => url === "/projects/p1/cards")).toBe(true);
  });
});

describe("BoardPage — os terminais abertos continuam vivos", () => {
  it("alternar entre duas conversas não remonta o terminal da que ficou para trás", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(await findConversation("waiting on review"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c3"));
    expect(listLivePanes()).toEqual(["c2", "c3"]);

    const firstTerminal = document.querySelector('[data-card-pane="c2"] [data-testid="terminal"]');
    await user.click(await findConversation("chase the flake"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(document.querySelector('[data-card-pane="c2"] [data-testid="terminal"]')).toBe(firstTerminal);
    expect(terminalMounts).toEqual(["c2", "c3"]);
  });

  it("sair da conversa estaciona o terminal, e voltar encontra o mesmo terminal", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    const firstTerminal = document.querySelector('[data-card-pane="c2"] [data-testid="terminal"]');

    await user.keyboard("{Escape}");
    await screen.findByRole("heading", { name: "Pick a conversation" });
    expect(findActiveTerminal()).toBeNull();
    expect(screen.getByTestId("terminal-deck")).toHaveAttribute("data-parked", "true");

    await user.click(await findConversation("chase the flake"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(document.querySelector('[data-card-pane="c2"] [data-testid="terminal"]')).toBe(firstTerminal);
    expect(terminalMounts).toEqual(["c2"]);
  });

  it("guarda ao mesmo tempo terminais de projetos diferentes", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(screen.getByRole("button", { name: "Switch project" }));
    await user.click(await screen.findByRole("menuitem", { name: "gateway" }));
    await user.click(await findConversation("rotate the key"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c4"));
    expect(listLivePanes()).toEqual(["c2", "c4"]);
  });

  it("o terminal escondido perde o teclado", async () => {
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    const buttonInsideTerminal = screen.getByRole("button", { name: "Open the card list" });
    buttonInsideTerminal.focus();

    await user.click(await findConversation("waiting on review"));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c3"));
    const hiddenPane = document.querySelector('[data-card-pane="c2"]');
    expect(hiddenPane).toHaveAttribute("inert");
    expect(hiddenPane?.contains(document.activeElement)).toBe(false);
  });

  it("pausar a conversa aberta pelo menu da lista sai dela e fecha o terminal", async () => {
    vi.mocked(post).mockResolvedValue({ card: { ...WORKING_CARD, column: "paused", pausedAt: 1, status: null } });
    const user = userEvent.setup();
    renderApp(<BoardPage />, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(await within(findSidebar()).findByRole("button", { name: "Actions for chase the flake" }));
    await user.click(await screen.findByRole("menuitem", { name: "Pause" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/cards/c2/pause"));
    await waitFor(() => expect(listLivePanes()).toEqual([]));
    expect(findActiveTerminal()).toBeNull();
  });
});

describe("BoardPage — a linha do PR pede o painel da revisão", () => {
  beforeEach(() => {
    serveInstall({ cards: [BACKLOG_CARD, REVIEWED_CARD, WAITING_CARD] });
  });

  it("clicar nela abre a conversa com review=1 na URL", async () => {
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1" });
    await user.click(await findConversation(/PR #552/));
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&card=c2&review=1");
  });

  it("clicar nela com a conversa já aberta mantém a conversa aberta", async () => {
    const user = userEvent.setup();
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1&card=c2" });
    await waitFor(() => expect(findActiveTerminal()).toHaveTextContent("c2"));
    await user.click(await findConversation(/PR #552/));
    await waitFor(() => expect(screen.getByTestId("url")).toHaveTextContent("review=1"));
    expect(screen.getByTestId("url")).toHaveTextContent("card=c2");
    expect(findActiveTerminal()).toHaveTextContent("c2");
  });

  it("a linha acompanha a revisão a cada atualização da lista", async () => {
    const serveReview = (review: BoardCard["review"], status: BoardCard["status"]) =>
      serveInstall({ cards: [BACKLOG_CARD, { ...REVIEWED_CARD, review, status }, WAITING_CARD] });
    serveReview({ id: "r1", prNumber: 552, phase: "ready", round: 1 }, null);
    renderApp(<BoardPage />, { route: "/?project=p1" });
    expect(await findConversation(/PR #552/)).toHaveTextContent("PR #552 · ready to merge");

    serveReview({ id: "r1", prNumber: 552, phase: "ready", round: 1, authorWorking: true }, "working");
    await waitFor(async () => expect(await findConversation(/PR #552/)).toHaveTextContent("PR #552 · AI working on it"), { timeout: 6_000 });

    serveReview({ id: "r1", prNumber: 552, phase: "merged", round: 2 }, "waiting");
    await waitFor(async () => expect(await findConversation(/PR #552/)).toHaveTextContent("PR #552 · merged"), { timeout: 6_000 });
  }, 20_000);
});
