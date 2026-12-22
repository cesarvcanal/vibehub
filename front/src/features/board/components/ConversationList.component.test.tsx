import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BoardCard, BoardProject } from "@/features/board/api";
import { ProjectSidebar } from "@/features/board/components/ProjectSidebar.component";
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
    createCard({ id: "call", title: "conversando por voz", column: "working", status: "working", voiceCallAt: now - MINUTE_MS, lastMessageAt: now - 10 * MINUTE_MS }),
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

function findFolderButton(folderName: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${folderName} \\d+$`) });
}

async function openEveryFolder(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const closedFolders = await waitFor(() => {
    const folderButtons = Array.from(document.querySelectorAll<HTMLElement>("button[data-conversation-folder][aria-expanded='false']"));
    expect(folderButtons.length).toBeGreaterThan(0);
    return folderButtons;
  });
  await closedFolders.reduce((earlierClicks, folderButton) => earlierClicks.then(() => user.click(folderButton)), Promise.resolve());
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

  it("as conversas ativas ficam no topo, pela última fala, e as hibernadas e concluídas só dentro das pastas", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "conversando por voz"]);
  });

  it.each([
    ["rodando os testes", "working", "Working"],
    ["precisa de resposta", "awaiting_user", "Waiting for you"],
    ["entregue ontem", "finished", "Finished"],
    ["card antigo pausado", "dormant", "Paused"],
    ["conversando por voz", "in_call", "In a voice call"],
  ])("a conversa %s tem a cor %s, e o marcador diz %s a quem não vê a cor", async (title, tone, label) => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await openEveryFolder(user);
    expect(findRow(title)).toHaveAttribute("data-tone", tone);
    expect(within(findRow(title)).getByRole("img", { name: label })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: title })).toHaveAccessibleDescription(expect.stringContaining(label));
  });

  it("a bolinha da conversa em chamada usa o mesmo vermelho do microfone do card no board", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "conversando por voz" });
    expect(within(findRow("conversando por voz")).getByRole("img", { name: "In a voice call" })).toHaveClass("bg-rose-500", "dark:bg-rose-400");
  });

  it.each([
    ["dormindo", "dormant", "Hibernated"],
    ["entregue e fria", "finished", "Finished"],
  ])("a conversa hibernada %s tem o tom %s e o marcador %s, sem se confundir com a concluída", async (title, tone, label) => {
    const now = Date.now();
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([
      createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS, lastMessageAt: now - 90 * MINUTE_MS }),
      createCard({ id: "cold", title: "entregue e fria", column: "done", hibernatedAt: now - 60 * MINUTE_MS, lastMessageAt: now - 120 * MINUTE_MS }),
    ]);
    await openEveryFolder(user);
    expect(findRow(title)).toHaveAttribute("data-tone", tone);
    expect(within(findRow(title)).getByRole("img", { name: label })).toBeInTheDocument();
  });

  it.each([
    ["rodando os testes", "Working", "now"],
    ["precisa de resposta", "Waiting for you", "5 min"],
    ["card antigo pausado", "Paused", "2 d"],
    ["entregue ontem", "Finished", "3 h"],
  ])("a linha da conversa %s não escreve o estado %s: mostra só há quanto tempo foi a última fala, %s", async (title, stateName, elapsed) => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await openEveryFolder(user);
    expect(within(findRow(title)).getByTestId("conversation-meta").textContent).toBe(elapsed);
    expect(findRow(title)).not.toHaveTextContent(stateName);
  });

  it("quem falou por último sai do texto da linha e fica na descrição do link", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await openEveryFolder(user);
    expect(findRow("rodando os testes")).not.toHaveTextContent("you last");
    expect(screen.getByRole("link", { name: "rodando os testes" })).toHaveAccessibleDescription(expect.stringContaining("you last"));
    expect(screen.getByRole("link", { name: "precisa de resposta" })).toHaveAccessibleDescription(expect.stringContaining("agent last"));
    expect(screen.getByRole("link", { name: "card antigo pausado" })).not.toHaveAccessibleDescription(expect.stringContaining("last"));
  });

  it("a conversa que a lista traz com rascunho de pedido de definição leva uma marca, e as outras não, sem leitura além da lista", async () => {
    const conversations = createConversations(Date.now()).map((card) => (card.id === "busy" ? { ...card, hasDefinitionDraft: true as const } : card));
    renderProjectSidebarWithMockedApi(conversations);

    const markedRow = await waitFor(() => {
      const row = findRow("rodando os testes");
      expect(within(row).getByRole("img", { name: "Definition request waiting for you to send" })).toBeInTheDocument();
      return row;
    });
    expect(markedRow).toBeInTheDocument();
    expect(within(findRow("precisa de resposta")).queryByRole("img", { name: "Definition request waiting for you to send" })).toBeNull();
  });

  it("o resumo que o agente deixou e a branch não aparecem na linha da conversa", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findRow("precisa de resposta")).not.toHaveTextContent("qual branch?");
    expect(findRow("rodando os testes")).not.toHaveTextContent("card/testes");
    expect(screen.getByRole("link", { name: "rodando os testes" })).toHaveAccessibleDescription(expect.stringContaining("card/testes"));
  });

  it("o nome do projeto vai na linha, depois do tempo, só quando a lista mistura projetos", async () => {
    const view = renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findRow("rodando os testes")).not.toHaveTextContent("storefront");
    view.unmount();

    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedProjectId: null });
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(within(findRow("rodando os testes")).getByTestId("conversation-meta").textContent).toBe("now · storefront");
    expect(screen.getByRole("link", { name: "rodando os testes" })).toHaveAccessibleDescription(expect.stringContaining("storefront"));
  });

  it("a conversa concluída mostra na linha, no lugar do tempo, em quanto tempo o servidor apaga o card", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const doneCard = createCard({ id: "done", title: "entregue ontem", column: "done", doneAt: now - 30 * MINUTE_MS, openedAt: 1, lastMessageAt: now - 60 * MINUTE_MS });
    renderProjectSidebarWithMockedApi([doneCard], { doneRetentionDays: 1 });
    await openEveryFolder(user);
    const meta = within(findRow("entregue ontem")).getByTestId("conversation-meta");
    await waitFor(() => expect(meta.textContent).toBe("Deleted in 23 h"));
    expect(meta.querySelector("time")).toHaveAttribute("datetime", new Date(now - 30 * MINUTE_MS + 24 * 60 * MINUTE_MS).toISOString());
  });

  it("na instalação que não apaga concluídas, a conversa concluída segue mostrando há quanto tempo foi a última fala", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const doneCard = createCard({ id: "done", title: "entregue ontem", column: "done", doneAt: now - 30 * MINUTE_MS, openedAt: 1, lastMessageAt: now - 60 * MINUTE_MS });
    renderProjectSidebarWithMockedApi([doneCard]);
    await openEveryFolder(user);
    expect(within(findRow("entregue ontem")).getByTestId("conversation-meta").textContent).toBe("1 h");
  });

  it.each<[string, Partial<BoardCard>, string]>([
    ["voltou a trabalhar", { status: "working" }, "working"],
    ["parou o turno numa pergunta para a pessoa", { status: "working", awaitingDecisionAt: 1 }, "awaiting_user"],
  ])("a conversa concluída que %s mostra o tempo da última fala, não o prazo de exclusão", async (_label, liveState, tone) => {
    const now = Date.now();
    const reopened = createCard({ id: "reopened", title: "entregue e reaberta", column: "done", doneAt: now - 30 * MINUTE_MS, openedAt: 1, lastMessageAt: now - 60 * MINUTE_MS, ...liveState });
    renderProjectSidebarWithMockedApi([reopened], { doneRetentionDays: 1 });
    await screen.findByRole("link", { name: "entregue e reaberta" });
    await waitFor(() => expect(vi.mocked(get)).toHaveBeenCalledWith("/features"));
    expect(findRow("entregue e reaberta")).toHaveAttribute("data-tone", tone);
    await waitFor(() => expect(within(findRow("entregue e reaberta")).getByTestId("conversation-meta").textContent).toBe("1 h"));
    expect(within(findRow("entregue e reaberta")).getByTestId("conversation-meta").textContent).not.toContain("Deleted");
  });

  it("a conversa concluída parada que pede ação fica entre as ativas e ainda mostra o prazo de exclusão", async () => {
    const now = Date.now();
    const stuck = createCard({
      id: "stuck", title: "entregue com aviso", column: "done", doneAt: now - 30 * MINUTE_MS, openedAt: 1, lastMessageAt: now - 60 * MINUTE_MS,
      review: { id: "r1", prNumber: 227, phase: "ready", round: 1, mergeGateState: "failed" },
    });
    renderProjectSidebarWithMockedApi([stuck], { doneRetentionDays: 1 });
    await screen.findByRole("link", { name: "entregue com aviso" });
    expect(findRow("entregue com aviso")).toHaveAttribute("data-tone", "awaiting_user");
    await waitFor(() => expect(within(findRow("entregue com aviso")).getByTestId("conversation-meta").textContent).toBe("Deleted in 23 h"));
  });

  it("a conversa em andamento não mostra prazo de exclusão, mesmo na instalação que apaga concluídas", async () => {
    const now = Date.now();
    renderProjectSidebarWithMockedApi([createCard({ id: "busy", title: "rodando os testes", column: "working", status: "working", lastMessageAt: now - 60 * MINUTE_MS })], { doneRetentionDays: 1 });
    await screen.findByRole("link", { name: "rodando os testes" });
    await waitFor(() => expect(vi.mocked(get)).toHaveBeenCalledWith("/features"));
    expect(within(findRow("rodando os testes")).getByTestId("conversation-meta").textContent).toBe("1 h");
  });

  it("o interruptor de ocultar concluídas não existe mais", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText("Hide finished")).not.toBeInTheDocument();
  });

  it("a busca filtra pelo título e diz quando nada bate", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.type(screen.getByRole("searchbox", { name: "Search conversations" }), "TESTES");
    expect(listRowTitles()).toEqual(["rodando os testes"]);
    await user.type(screen.getByRole("searchbox", { name: "Search conversations" }), " que não existe");
    expect(screen.getByText("No conversation matches the search.")).toBeInTheDocument();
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

  it("o dono tem no menu as ações do card, com a troca de conta Claude", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    const menu = await openRowMenu(user, "rodando os testes");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename conversation", "Pause", "Restart", "Hibernate", "Finish", "Claude account…", "Lock to dev", "Share…", "Delete conversation",
    ]);
  });

  it("o membro não vê prender, compartilhar nem excluir", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { role: "member" });
    const menu = await openRowMenu(user, "rodando os testes");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename conversation", "Pause", "Restart", "Hibernate", "Finish",
    ]);
  });

  it("a conversa sem sessão viva não oferece pausar, reiniciar nem hibernar, e a concluída não oferece concluir", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { role: "member" });
    await openEveryFolder(user);
    const pausedMenu = await openRowMenu(user, "card antigo pausado");
    expect(within(pausedMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Rename conversation", "Finish"]);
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
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Delete conversation" }));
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
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Delete conversation" }));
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
    expect(within(menuAfterLock).getByRole("menuitem", { name: "Unlock the conversation" })).toBeInTheDocument();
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
    await user.click(within(await openRowMenu(user, "precisa de resposta")).getByRole("menuitem", { name: "Rename conversation" }));
    const titleField = await screen.findByRole("textbox", { name: "Rename conversation" });
    await user.clear(titleField);
    await user.type(titleField, "novo nome{Enter}");
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/asks", { title: "novo nome" }));
    expect(await screen.findByRole("link", { name: "novo nome" })).toBeInTheDocument();
  });
});

describe("ConversationList — o menu pelo teclado", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("o botão de ações abre com Enter, o foco entra no menu, as setas andam e o Esc devolve o foco ao botão", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    const actionsButton = await screen.findByRole("button", { name: "Actions for rodando os testes" });
    expect(actionsButton).toHaveAttribute("aria-expanded", "false");
    actionsButton.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(actionsButton).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: "Rename conversation" })).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "Pause" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(actionsButton).toHaveFocus();
    expect(actionsButton).toHaveAttribute("aria-expanded", "false");
  });

  it("escolher um item pelo teclado executa a ação", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    (await screen.findByRole("button", { name: "Actions for rodando os testes" })).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{End}{ArrowUp}{ArrowUp}{Enter}");
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/busy", { locked: true }));
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Esc", "{Escape}"],
  ])("depois de renomear com %s, o foco volta para a linha da conversa", async (_label, key) => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "precisa de resposta")).getByRole("menuitem", { name: "Rename conversation" }));
    const titleField = await screen.findByRole("textbox", { name: "Rename conversation" });
    await waitFor(() => expect(titleField).toHaveFocus());
    await user.keyboard(key);
    await waitFor(() => expect(screen.getByRole("link", { name: "precisa de resposta" })).toHaveFocus());
  });

  it("o clique com o botão direito continua abrindo o menu de contexto da linha", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.pointer({ keys: "[MouseRight]", target: await screen.findByRole("link", { name: "rodando os testes" }) });
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rename conversation" })).toBeInTheDocument();
  });
});

describe("ConversationList — os sinais de estado na linha", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("a conversa pausando não escreve o aviso na linha, e o menu não oferece pausar de novo", async () => {
    const user = userEvent.setup();
    const pausing = createCard({ id: "pausing", title: "pausando", column: "paused", status: "working", lastMessageAt: Date.now() });
    renderProjectSidebarWithMockedApi([pausing]);
    await screen.findByRole("link", { name: "pausando" });
    expect(findRow("pausando")).not.toHaveTextContent("Pausing when idle…");
    const menu = await openRowMenu(user, "pausando");
    expect(within(menu).queryByRole("menuitem", { name: "Pause" })).not.toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Restart" })).toBeInTheDocument();
  });

  it.each<[string, Partial<BoardCard>]>([
    ["com resumo do agente", { status: "waiting", declaredState: "needs_me", declaredSummary: "qual branch?" }],
    ["pausando", { column: "paused", status: "working" }],
    ["que espera outra conversa", { waitTargetTitle: "migração", waitingFor: { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1" } }],
    [
      "cuja espera falhou",
      { waitTargetTitle: "migração", waitingFor: { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1", readyAt: 2, failure: { at: 3, reason: "runner fora do ar" } } },
    ],
    ["com o merge da análise rodando", { analysisMerging: true }],
    ["com merge na fila", { mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 } }],
    ["com revisão parada na verificação", { review: { id: "r1", prNumber: 227, phase: "ready", round: 1, mergeGateState: "noVerifyScript" } }],
  ])("a linha da conversa %s mostra só o título e o tempo, sem aviso nem alerta", async (_label, signals) => {
    renderProjectSidebarWithMockedApi([createCard({ id: "signals", title: "com sinais", lastMessageAt: Date.now(), ...signals })]);
    await screen.findByRole("link", { name: "com sinais" });
    expect(findRow("com sinais").textContent).toBe("com sinaisnow");
    expect(within(findRow("com sinais")).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(findRow("com sinais")).getAllByRole("link")).toHaveLength(1);
  });

  it.each([
    ["blocked", "Blocked"],
    ["ready", "Ready"],
  ] as const)("o estado %s declarado pelo agente tem nome próprio no marcador, no tom amarelo", async (declaredState, label) => {
    const declared = createCard({ id: "declared", title: "declarado", status: "waiting", declaredState });
    renderProjectSidebarWithMockedApi([declared]);
    await screen.findByRole("link", { name: "declarado" });
    expect(within(findRow("declarado")).getByRole("img", { name: label })).toBeInTheDocument();
    expect(findRow("declarado")).toHaveAttribute("data-tone", "awaiting_user");
  });

  it("o marcador não carrega dica que o mouse não alcança: o estado vai na descrição do link, que cobre a linha", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(within(findRow("rodando os testes")).getByRole("img", { name: "Working" })).not.toHaveAttribute("title");
    expect(screen.getByRole("link", { name: "rodando os testes" })).toHaveAccessibleDescription(expect.stringContaining("Working"));
  });

  it("a conversa com revisão oferece no menu a abertura do painel da revisão", async () => {
    const user = userEvent.setup();
    const reviewed = createCard({ id: "reviewed", title: "em revisão", review: { id: "r1", prNumber: 227, phase: "fixing", round: 2 } });
    const { props } = renderProjectSidebarWithMockedApi([reviewed, createCard({ id: "plain", title: "sem revisão" })]);
    await user.click(within(await openRowMenu(user, "em revisão")).getByRole("menuitem", { name: "Open this PR's review" }));
    expect(props.onOpenReview).toHaveBeenCalledWith("p1", "reviewed");
    expect(props.onOpenCard).not.toHaveBeenCalled();
    const plainMenu = await openRowMenu(user, "sem revisão");
    expect(within(plainMenu).queryByRole("menuitem", { name: "Open this PR's review" })).not.toBeInTheDocument();
  });

  it("a revisão cancelada não põe a abertura do painel no menu", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([createCard({ id: "cancelled", title: "revisão cancelada", review: { id: "r1", prNumber: 227, phase: "cancelled", round: 2 } })]);
    const menu = await openRowMenu(user, "revisão cancelada");
    expect(within(menu).queryByRole("menuitem", { name: "Open this PR's review" })).not.toBeInTheDocument();
  });
});

describe("ConversationList — a conversa em exclusão", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("enquanto o servidor apaga, a linha sai da ordem de tabulação, fica desabilitada e não abre", async () => {
    vi.mocked(del).mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Delete conversation" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    const link = screen.getByRole("link", { name: "rodando os testes" });
    await waitFor(() => expect(link).toHaveAttribute("aria-disabled", "true"));
    expect(link).toHaveAttribute("tabindex", "-1");
    expect(findRow("rodando os testes")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Actions for rodando os testes" })).toBeDisabled();
    link.focus();
    await user.keyboard("{Enter}");
    expect(props.onOpenCard).not.toHaveBeenCalled();
  });

  it("a linha que não está em exclusão segue na ordem de tabulação", async () => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    const link = await screen.findByRole("link", { name: "rodando os testes" });
    expect(link).not.toHaveAttribute("tabindex");
    expect(link).not.toHaveAttribute("aria-disabled");
  });
});

describe("ConversationList — a conta Claude do card", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("o dono troca a conta pelo menu: o diálogo lista as contas e envia só o campo accountSlug", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Claude account…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Claude account for “rodando os testes”");
    const switchButton = within(dialog).getByRole("button", { name: "Switch account" });
    expect(switchButton).toBeDisabled();
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Account" }), await within(dialog).findByRole("option", { name: "Team (team)" }));
    await user.click(switchButton);
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/busy", { accountSlug: "team" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("voltar para a conta padrão envia accountSlug nulo", async () => {
    const [, , busyCard] = createConversations(Date.now());
    const ownAccountCards = [{ ...busyCard, accountSlug: "team" }];
    servePatchedCards(ownAccountCards);
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(ownAccountCards);
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Claude account…" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Team (team)" });
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Account" }), within(dialog).getByRole("option", { name: "Default (Runner)" }));
    await user.click(within(dialog).getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/cards/busy", { accountSlug: null }));
  });

  it("a troca que o servidor recusa avisa o erro e mantém o diálogo aberto", async () => {
    vi.mocked(patch).mockRejectedValue(apiReject(500, "boom"));
    const { toast } = await import("sonner");
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(within(await openRowMenu(user, "rodando os testes")).getByRole("menuitem", { name: "Claude account…" }));
    const dialog = await screen.findByRole("dialog");
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "Account" }), await within(dialog).findByRole("option", { name: "Team (team)" }));
    await user.click(within(dialog).getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("o membro não tem a troca de conta no menu", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { role: "member" });
    const menu = await openRowMenu(user, "rodando os testes");
    expect(within(menu).queryByRole("menuitem", { name: "Claude account…" })).not.toBeInTheDocument();
  });
});

describe("ConversationList — as pastas de hibernadas e de concluídas", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("as duas pastas ficam no fim da lista, recolhidas, com a contagem de conversas de cada uma", async () => {
    const now = Date.now();
    renderProjectSidebarWithMockedApi([
      ...createConversations(now),
      createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS, lastMessageAt: now - 90 * MINUTE_MS }),
    ]);
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findFolderButton("Hibernated")).toHaveAccessibleName("Hibernated 2");
    expect(findFolderButton("Finished")).toHaveAccessibleName("Finished 1");
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    expect(findFolderButton("Finished")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "dormindo" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "card antigo pausado" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
    const lastActiveRow = findRow("precisa de resposta");
    expect(lastActiveRow.compareDocumentPosition(findFolderButton("Hibernated")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(findFolderButton("Hibernated").compareDocumentPosition(findFolderButton("Finished")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("o clique abre a pasta com as conversas dela pela última fala, e outro clique recolhe", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([
      ...createConversations(now),
      createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS, lastMessageAt: now - 90 * MINUTE_MS }),
    ]);
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.click(findFolderButton("Hibernated"));
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "conversando por voz", "dormindo", "card antigo pausado"]);
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
    await user.click(findFolderButton("Hibernated"));
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "dormindo" })).not.toBeInTheDocument();
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Espaço", " "],
  ])("a pasta abre e fecha pelo teclado, com %s", async (_label, key) => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    findFolderButton("Finished").focus();
    await user.keyboard(key);
    expect(await screen.findByRole("link", { name: "entregue ontem" })).toBeInTheDocument();
    expect(findFolderButton("Finished")).toHaveFocus();
    await user.keyboard(key);
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
  });

  it.each<[string, Partial<BoardCard>]>([
    ["hibernada cuja espera por outra conversa falhou", { hibernatedAt: 5, waitingFor: { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1", readyAt: 2, failure: { at: 3, reason: "runner fora do ar" } } }],
    ["pausada com revisão de PR esperando decisão", { column: "paused", pausedAt: 5, review: { id: "r1", prNumber: 227, phase: "reviewing", round: 1, pendingQuestions: 2 } }],
    ["concluída com a verificação do merge reprovada", { column: "done", review: { id: "r1", prNumber: 227, phase: "ready", round: 1, mergeGateState: "failed" } }],
  ])("a conversa %s fica entre as ativas, com o marcador amarelo de aguardando você e sem texto de aviso", async (_label, signals) => {
    const now = Date.now();
    const [, asks, busy] = createConversations(now);
    renderProjectSidebarWithMockedApi([asks, busy, createCard({ id: "stuck", title: "parada com aviso", lastMessageAt: now - 3 * 24 * 60 * MINUTE_MS, ...signals })]);
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "parada com aviso"]);
    expect(document.querySelector("[data-conversation-folder]")).toBeNull();
    expect(findRow("parada com aviso")).toHaveAttribute("data-tone", "awaiting_user");
    expect(within(findRow("parada com aviso")).getByRole("img", { name: "Waiting for you" })).toBeInTheDocument();
    expect(findRow("parada com aviso").textContent).toBe("parada com aviso3 d");
  });

  it("a pasta sem conversa não aparece", async () => {
    const [, asks, busy] = createConversations(Date.now());
    renderProjectSidebarWithMockedApi([asks, busy]);
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(document.querySelector("[data-conversation-folder]")).toBeNull();
  });

  it("o projeto só com conversas hibernadas e concluídas mostra as pastas, não o aviso de lista vazia", async () => {
    const [done, , , paused] = createConversations(Date.now());
    renderProjectSidebarWithMockedApi([done, paused]);
    expect(await screen.findByRole("button", { name: "Hibernated 1" })).toBeInTheDocument();
    expect(findFolderButton("Finished")).toBeInTheDocument();
    expect(screen.queryByText("No conversations in this project yet.")).not.toBeInTheDocument();
  });

  it("a busca acha a conversa dentro da pasta recolhida e mostra os resultados numa lista só, sem pastas", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.type(screen.getByRole("searchbox", { name: "Search conversations" }), "e");
    expect(listRowTitles()).toEqual(["rodando os testes", "precisa de resposta", "conversando por voz", "entregue ontem"]);
    expect(document.querySelector("[data-conversation-folder]")).toBeNull();
    await user.clear(screen.getByRole("searchbox", { name: "Search conversations" }));
    expect(findFolderButton("Finished")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
  });

  it.each([
    ["hibernada", "legacy", "card antigo pausado", "Hibernated", "Finished"],
    ["concluída", "done", "entregue ontem", "Finished", "Hibernated"],
  ])("a conversa %s que está aberta abre sozinha a pasta dela, e só a dela", async (_label, cardId, title, ownFolder, otherFolder) => {
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedCardId: cardId });
    expect(await screen.findByRole("link", { name: title })).toHaveAttribute("aria-current", "true");
    expect(findFolderButton(ownFolder)).toHaveAttribute("aria-expanded", "true");
    expect(findFolderButton(otherFolder)).toHaveAttribute("aria-expanded", "false");
  });

  it("a pasta que abriu sozinha pode ser recolhida, e continua recolhida", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()), { selectedCardId: "done" });
    await screen.findByRole("link", { name: "entregue ontem" });
    await user.click(findFolderButton("Finished"));
    expect(findFolderButton("Finished")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "entregue ontem" })).not.toBeInTheDocument();
  });

  it("o botão da pasta aponta a lista que ele abre, e a lista aberta leva o nome da pasta", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    const controlledId = findFolderButton("Finished").getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();
    expect(document.getElementById(controlledId ?? "")).not.toBeVisible();
    await user.click(findFolderButton("Finished"));
    const folderList = screen.getByRole("list", { name: "Finished" });
    expect(folderList).toHaveAttribute("id", controlledId);
    expect(within(folderList).getByRole("link", { name: "entregue ontem" })).toBeInTheDocument();
  });

  it("a pasta aberta num projeto não aparece aberta no outro projeto", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const cards = [
      ...createConversations(now),
      createCard({ id: "other-asleep", title: "dormindo no gateway", projectId: OTHER_PROJECT.id, hibernatedAt: now - 60 * MINUTE_MS }),
    ];
    const { props, rerender } = renderProjectSidebarWithMockedApi(cards, { projects: [SIDEBAR_PROJECT, OTHER_PROJECT] });
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.click(findFolderButton("Hibernated"));
    expect(screen.getByRole("link", { name: "card antigo pausado" })).toBeInTheDocument();
    rerender(<ProjectSidebar {...props} selectedProjectId={OTHER_PROJECT.id} />);
    expect(await screen.findByRole("button", { name: "Hibernated 1" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "dormindo no gateway" })).not.toBeInTheDocument();
  });

  it("a pasta que abriu sozinha recolhe quando a conversa aberta acorda e sobe para as ativas", async () => {
    const now = Date.now();
    const asleep = createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS, lastMessageAt: now - 90 * MINUTE_MS });
    const conversations = createConversations(now);
    renderProjectSidebarWithMockedApi([...conversations, asleep], { selectedCardId: "asleep" });
    await screen.findByRole("link", { name: "dormindo" });
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    mockSidebarApi([...conversations, { ...asleep, hibernatedAt: null, column: "working", status: "working" }]);
    await waitFor(() => expect(findFolderButton("Hibernated")).toHaveAccessibleName("Hibernated 1"), { timeout: 5_000 });
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    expect(findRow("dormindo")).toHaveAttribute("data-tone", "working");
    expect(screen.queryByRole("link", { name: "card antigo pausado" })).not.toBeInTheDocument();
  });

  it("a pasta aberta à mão continua aberta quando a conversa aberta muda", async () => {
    const user = userEvent.setup();
    const { props, rerender } = renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.click(findFolderButton("Hibernated"));
    rerender(<ProjectSidebar {...props} selectedCardId="busy" />);
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "card antigo pausado" })).toBeInTheDocument();
  });

  it("a pasta recolhida à mão volta a abrir sozinha quando outra conversa dela é aberta", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const cards = [...createConversations(now), createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS })];
    const { props, rerender } = renderProjectSidebarWithMockedApi(cards, { selectedCardId: "asleep" });
    await screen.findByRole("link", { name: "dormindo" });
    await user.click(findFolderButton("Hibernated"));
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    rerender(<ProjectSidebar {...props} selectedCardId="legacy" />);
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "card antigo pausado" })).toHaveAttribute("aria-current", "true");
  });

  it("a pasta da conversa aberta, recolhida e reaberta com um clique, conta como aberta à mão e continua aberta ao ir para uma conversa ativa", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const cards = [...createConversations(now), createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS })];
    const { props, rerender } = renderProjectSidebarWithMockedApi(cards, { selectedCardId: "asleep" });
    await screen.findByRole("link", { name: "dormindo" });
    await user.click(findFolderButton("Hibernated"));
    await user.click(findFolderButton("Hibernated"));
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    rerender(<ProjectSidebar {...props} selectedCardId="busy" />);
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "dormindo" })).toBeInTheDocument();
  });

  it("voltar para a conversa cuja pasta foi recolhida abre a pasta de novo", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const cards = [...createConversations(now), createCard({ id: "asleep", title: "dormindo", hibernatedAt: now - 60 * MINUTE_MS })];
    const { props, rerender } = renderProjectSidebarWithMockedApi(cards, { selectedCardId: "asleep" });
    await screen.findByRole("link", { name: "dormindo" });
    await user.click(findFolderButton("Hibernated"));
    rerender(<ProjectSidebar {...props} selectedCardId="busy" />);
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    rerender(<ProjectSidebar {...props} selectedCardId="asleep" />);
    await waitFor(() => expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("link", { name: "dormindo" })).toHaveAttribute("aria-current", "true");
  });

  it("voltar ao projeto onde uma pasta foi aberta à mão mostra as pastas recolhidas de novo", async () => {
    const now = Date.now();
    const user = userEvent.setup();
    const cards = [
      ...createConversations(now),
      createCard({ id: "other-asleep", title: "dormindo no gateway", projectId: OTHER_PROJECT.id, hibernatedAt: now - 60 * MINUTE_MS }),
    ];
    const { props, rerender } = renderProjectSidebarWithMockedApi(cards, { projects: [SIDEBAR_PROJECT, OTHER_PROJECT] });
    await screen.findByRole("link", { name: "rodando os testes" });
    await user.click(findFolderButton("Hibernated"));
    rerender(<ProjectSidebar {...props} selectedProjectId={OTHER_PROJECT.id} />);
    await screen.findByRole("button", { name: "Hibernated 1" });
    rerender(<ProjectSidebar {...props} selectedProjectId={SIDEBAR_PROJECT.id} />);
    await screen.findByRole("link", { name: "rodando os testes" });
    expect(findFolderButton("Hibernated")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "card antigo pausado" })).not.toBeInTheDocument();
  });

  it("renomear uma conversa dentro da pasta mantém a pasta aberta e devolve o foco à linha", async () => {
    servePatchedCards(createConversations(Date.now()));
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await openEveryFolder(user);
    await user.click(within(await openRowMenu(user, "entregue ontem")).getByRole("menuitem", { name: "Rename conversation" }));
    const titleField = await screen.findByRole("textbox", { name: "Rename conversation" });
    await waitFor(() => expect(titleField).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("link", { name: "entregue ontem" })).toHaveFocus());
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
    expect(within(findRow("rodando os testes")).getByTestId("conversation-meta").textContent).toBe("agora");
    expect(within(findRow("rodando os testes")).getByRole("img", { name: "Trabalhando" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "rodando os testes" })).toHaveAccessibleDescription(expect.stringContaining("você por último"));
    expect(within(findRow("precisa de resposta")).getByRole("img", { name: "Aguardando você" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ações de rodando os testes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova conversa" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Buscar conversas" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Hibernadas 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Concluídas 1" })).toBeInTheDocument();
  });

  it("o menu e os diálogos da lista falam em conversa, não em card", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi(createConversations(Date.now()));
    await user.click(await screen.findByRole("button", { name: "Ações de rodando os testes" }));
    const menu = await screen.findByRole("menu");
    const itemLabels = within(menu).getAllByRole("menuitem").map((item) => item.textContent ?? "");
    expect(itemLabels).toContain("Renomear conversa");
    expect(itemLabels).toContain("Excluir conversa");
    expect(itemLabels.filter((label) => /card/i.test(label))).toEqual([]);
    await user.click(within(menu).getByRole("menuitem", { name: "Excluir conversa" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Apaga a conversa e TUDO dela");
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await user.click(await screen.findByRole("button", { name: "Ações de rodando os testes" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Renomear conversa" }));
    expect(await screen.findByRole("textbox", { name: "Renomear conversa" })).toBeInTheDocument();
  });
});
