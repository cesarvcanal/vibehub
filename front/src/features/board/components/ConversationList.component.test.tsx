import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { del, get, patch, post } from "@/lib/api";
import type { CardPatch } from "@/api/types";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import { apiReject } from "@/test/render";
import { SIDEBAR_PROJECT, mockSidebarApi, renderProjectSidebarWithMockedApi } from "@/test/renderProjectSidebar";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

const OTHER_PROJECT: BoardProject = { id: "p2", name: "gateway", baseBranch: "main", position: 1, createdAt: 2 };
const MINUTE_MS = 60_000;

function createCard(overrides: Partial<BoardCard> & Pick<BoardCard, "id" | "title">): BoardCard {
  return {
    projectId: SIDEBAR_PROJECT.id, column: "waiting", position: 0, base: "dev",
    tmuxSession: `card-${overrides.id}`, worktreeSlug: overrides.id, createdAt: 1, openedAt: 2, ...overrides,
  };
}

function createConversations(now: number): BoardCard[] {
  return [
    createCard({ id: "done", title: "entregue ontem", column: "done", lastMessageAt: now - 3 * 60 * MINUTE_MS, lastMessageFrom: "agent" }),
    createCard({ id: "asks", title: "precisa de resposta", status: "waiting", declaredState: "needs_me", declaredSummary: "qual branch?", lastMessageAt: now - 5 * MINUTE_MS, lastMessageFrom: "agent" }),
    createCard({ id: "busy", title: "rodando os testes", column: "working", status: "working", branch: "card/testes", lastMessageAt: now - 1000, lastMessageFrom: "user" }),
    createCard({ id: "legacy", title: "card antigo pausado", column: "paused", humanActiveAt: now - 2 * 24 * 60 * MINUTE_MS, pausedAt: now - 60 * MINUTE_MS }),
  ];
}

function listRowTitles(): string[] {
  return Array.from(document.querySelectorAll("[data-conversation-row] a[aria-current], [data-conversation-row] a:first-of-type"))
    .map((link) => link.textContent ?? "")
    .filter((title, index, titles) => titles.indexOf(title) === index);
}

function findRow(title: string): HTMLElement {
  const row = screen.getByRole("link", { name: title }).closest<HTMLElement>("[data-conversation-row]");
  if (!row) throw new Error(`no conversation row for ${title}`);
  return row;
}

function servePatchedCards(cards: BoardCard[]): void {
  vi.mocked(patch).mockImplementation((url: string, body?: unknown) => {
    const patchedCards = cards.map((card) => (`/cards/${card.id}` === url ? { ...card, ...(body as CardPatch) } as BoardCard : card));
    mockSidebarApi(patchedCards);
    return Promise.resolve({ card: patchedCards.find((card) => `/cards/${card.id}` === url) });
  });
}

async function openRowMenu(user: ReturnType<typeof userEvent.setup>, title: string) {
  await user.click(await screen.findByRole("button", { name: `Actions for ${title}` }));
  return await screen.findByRole("menu", { name: `Actions for ${title}` });
}

describe("ConversationList — a lista de conversas do projeto", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("ordena pela última fala, a mais recente primeiro, com o card antigo pelo dado que ele tem", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "entregue ontem", "card antigo pausado"]);
  });

  it.each([
    ["rodando os testes", "working", "Working"],
    ["precisa de resposta", "awaiting_user", "Waiting for you"],
    ["entregue ontem", "idle", "Finished"],
    ["card antigo pausado", "idle", "Paused"],
  ])("a conversa %s tem a cor %s e o rótulo %s em texto", async (title, tone, label) => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: title });
    expect(findRow(title)).toHaveAttribute("data-tone", tone);
    expect(within(findRow(title)).getByTestId("conversation-state")).toHaveTextContent(label);
  });

  it("diz quem falou por último e há quanto tempo", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findRow("rodando os testes")).toHaveTextContent("Working · you last");
    expect(findRow("rodando os testes")).toHaveTextContent("now");
    expect(findRow("precisa de resposta")).toHaveTextContent("Waiting for you · agent last");
    expect(findRow("precisa de resposta")).toHaveTextContent("5 min");
    expect(findRow("card antigo pausado")).toHaveTextContent("2 d");
    expect(findRow("card antigo pausado")).not.toHaveTextContent("last");
  });

  it("a linha de contexto mostra o resumo do agente, a branch ou, com todos os projetos, o nome do projeto", async () => {
    const view = renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(within(findRow("precisa de resposta")).getByTestId("conversation-context")).toHaveTextContent("qual branch?");
    expect(within(findRow("rodando os testes")).getByTestId("conversation-context")).toHaveTextContent("card/testes");
    view.unmount();

    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedProjectId: null });
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(within(findRow("rodando os testes")).getByTestId("conversation-context")).toHaveTextContent("storefront");
  });

  it("a conversa concluída avisa quando o servidor vai apagar o card", async () => {
    const now = Date.now();
    const doneCard = createCard({ id: "done", title: "entregue ontem", column: "done", doneAt: now - 60 * MINUTE_MS, openedAt: 1, lastMessageAt: now - 60 * MINUTE_MS });
    renderProjectSidebarWithMockedApi([doneCard], { doneRetentionDays: 1 });
    await screen.findByRole("link", { name: "entregue ontem" });
    await waitFor(() => expect(within(findRow("entregue ontem")).getByTestId("conversation-context")).toHaveTextContent(/Deleted in 2[23] h/));
  });

  it("ocultar concluídas tira da lista só as conversas concluídas", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "entregue ontem" });
    await user.click(screen.getByRole("switch", { name: "Hide finished" }));
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "card antigo pausado"]);
  });

  it("a busca filtra pelo título e diz quando nada bate", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "entregue ontem" });
    await user.type(screen.getByRole("searchbox", { name: "Search conversations" }), "TESTES");
    expect(listRowTitles()).toEqual(["rodando os testes"]);
    await user.type(screen.getByRole("searchbox", { name: "Search conversations" }), " que não existe");
    expect(screen.getByText("No conversation matches the search and the filter.")).toBeInTheDocument();
  });

  it("o projeto sem conversas diz isso em vez de mostrar uma lista vazia", async () => {
    renderProjectSidebarWithMockedApi([]);
    expect(await screen.findByText("No conversations in this project yet.")).toBeInTheDocument();
  });

  it("a falha ao carregar aparece com o botão de tentar de novo, que busca outra vez", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(apiReject(500, "runner down"));
    expect(await screen.findByRole("alert")).toHaveTextContent("The conversations could not be loaded.");
    mockSidebarApi([]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No conversations in this project yet.")).toBeInTheDocument();
  });

  it("com um projeto escolhido, a lista busca só os cards desse projeto, numa requisição", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { projects: [SIDEBAR_PROJECT, OTHER_PROJECT] });
    await screen.findByRole("link", { name: "rodando os testes" });
    const cardRequests = vi.mocked(get).mock.calls.map(([url]) => url).filter((url) => url.endsWith("/cards"));
    expect(cardRequests).toEqual(["/projects/p1/cards"]);
  });

  it("com todos os projetos, a lista busca os cards da instalação numa requisição só, sem uma por projeto", async () => {
    const cards = [...createConversations(Date.now()), createCard({ id: "other", title: "do outro projeto", projectId: "p2" })];
    renderProjectSidebarWithMockedApi(cards, { projects: [SIDEBAR_PROJECT, OTHER_PROJECT], selectedProjectId: null });
    await screen.findByRole("link", { name: "do outro projeto" });
    const cardRequests = vi.mocked(get).mock.calls.map(([url]) => url).filter((url) => url.endsWith("/cards"));
    expect(cardRequests).toEqual(["/cards"]);
  });

  it("o card de um projeto que o usuário não alcança mais não entra na lista de todos os projetos", async () => {
    const cards = [...createConversations(Date.now()), createCard({ id: "orphan", title: "de projeto apagado", projectId: "gone" })];
    renderProjectSidebarWithMockedApi(cards, { selectedProjectId: null });
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(screen.queryByRole("link", { name: "de projeto apagado" })).not.toBeInTheDocument();
  });

  it("clicar na conversa abre a conversa, e a aberta fica marcada", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedCardId: "asks" });
    await user.click(await screen.findByRole("link", { name: "rodando os testes" }));
    expect(props.onOpenCard).toHaveBeenCalledWith("p1", "busy");
    expect(screen.getByRole("link", { name: "precisa de resposta" })).toHaveAttribute("aria-current", "true");
  });

  it("Nova conversa chama a criação, e o membro não vê o botão", async () => {
    const user = userEvent.setup();
    const owner = renderProjectSidebarWithMockedApi([]);
    await user.click(screen.getByRole("button", { name: "New conversation" }));
    expect(owner.props.onNewConversation).toHaveBeenCalledTimes(1);
    owner.unmount();

    renderProjectSidebarWithMockedApi([], { role: "member" });
    await screen.findByText("No conversations in this project yet.");
    expect(screen.queryByRole("button", { name: "New conversation" })).not.toBeInTheDocument();
  });
});

describe("ConversationList — o menu de cada conversa", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("o dono tem no menu tudo o que o card do quadro oferecia", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    const menu = await openRowMenu(user, "rodando os testes");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename", "Pause", "Restart", "Hibernate", "Finish", "Lock to dev", "Share…", "Delete card",
    ]);
  });

  it("o membro não vê prender, compartilhar nem excluir", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { role: "member" });
    const menu = await openRowMenu(user, "rodando os testes");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename", "Pause", "Restart", "Hibernate", "Finish",
    ]);
  });

  it("a conversa sem sessão viva não oferece pausar, reiniciar nem hibernar, e a concluída não oferece concluir", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { role: "member" });
    const pausedMenu = await openRowMenu(user, "card antigo pausado");
    expect(within(pausedMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Rename", "Finish"]);
    await user.keyboard("{Escape}");
    const doneMenu = await openRowMenu(user, "entregue ontem");
    expect(within(doneMenu).queryByRole("menuitem", { name: "Finish" })).not.toBeInTheDocument();
  });

  it("excluir pede confirmação, apaga o card e fecha o terminal dele", async () => {
    const conversations = createConversations(Date.now());
    vi.mocked(del).mockImplementation((url: string) => {
      mockSidebarApi(conversations.filter((card) => `/cards/${card.id}` !== url));
      return Promise.resolve({ ok: true, incomplete: [], steps: [] });
    });
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedCardId: "busy" });
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Delete card" }));
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete “rodando os testes”?");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/cards/busy"));
    await waitFor(() => expect(props.onClosePane).toHaveBeenCalledWith("busy"));
    expect(props.onOpenCard).toHaveBeenCalledWith("p1", "busy");
    await waitFor(() => expect(screen.queryByRole("link", { name: "rodando os testes" })).not.toBeInTheDocument());
  });

  it("cancelar a exclusão não apaga nada", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Delete card" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(del).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "rodando os testes" })).toBeInTheDocument();
  });

  it("prender na base envia só o campo locked, e a conversa presa oferece soltar", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Lock to dev" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/busy", { locked: true }));
    const menuAfterLock = await openRowMenu(user, "rodando os testes");
    expect(within(menuAfterLock).getByRole("menuitem", { name: "Unlock the card" })).toBeInTheDocument();
  });

  it("compartilhar abre o diálogo de compartilhamento do card", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Share…" }));
    expect(await screen.findByTestId("share-dialog")).toBeInTheDocument();
  });

  it("pausar a conversa aberta encerra a sessão, sai da conversa e fecha o terminal", async () => {
    const [, , busyCard] = createConversations(Date.now());
    vi.mocked(post).mockResolvedValue({ card: { ...busyCard, column: "paused", pausedAt: Date.now(), status: null } });
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedCardId: "busy" });
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Pause" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/cards/busy/pause"));
    await waitFor(() => expect(props.onClosePane).toHaveBeenCalledWith("busy"));
    expect(props.onOpenCard).toHaveBeenCalledWith("p1", "busy");
  });

  it("concluir move o card para concluído no fim da coluna", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "precisa de resposta")).getByRole("menuitem", { name: "Finish" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/asks", { column: "done", position: 1 }));
  });

  it("renomear troca o título por um campo e salva no Enter", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "precisa de resposta")).getByRole("menuitem", { name: "Rename" }));
    const titleField = await screen.findByRole("textbox", { name: "Rename card" });
    await user.clear(titleField);
    await user.type(titleField, "novo nome{Enter}");
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/asks", { title: "novo nome" }));
    expect(await screen.findByRole("link", { name: "novo nome" })).toBeInTheDocument();
  });
});

describe("ConversationList — em português", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    setLanguage("pt-BR");
  });
  afterEach(() => {
    cleanup();
    setLanguage("en");
    localStorage.removeItem(LANGUAGE_KEY);
  });

  it("a linha, o botão de nova conversa, a busca e o filtro saem traduzidos", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findRow("rodando os testes")).toHaveTextContent("Trabalhando · você por último");
    expect(findRow("rodando os testes")).toHaveTextContent("agora");
    expect(findRow("precisa de resposta")).toHaveTextContent("Aguardando você · agente por último");
    expect(screen.getByRole("button", { name: "Ações de rodando os testes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova conversa" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Buscar conversas" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Ocultar concluídas" })).toBeInTheDocument();
  });
});
