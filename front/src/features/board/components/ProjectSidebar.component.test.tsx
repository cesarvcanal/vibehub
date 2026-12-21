import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BoardProject } from "@/features/board/api";
import { SIDEBAR_PROJECT, renderProjectSidebarWithMockedApi } from "@/test/renderProjectSidebar";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const SECOND_PROJECT: BoardProject = { id: "p2", name: "gateway", baseBranch: "main", position: 1, createdAt: 2 };
const THIRD_PROJECT: BoardProject = { id: "p3", name: "mobile", baseBranch: "main", position: 2, createdAt: 3 };
const THREE_PROJECTS = [SIDEBAR_PROJECT, SECOND_PROJECT, THIRD_PROJECT];
const NEW_TAB_GESTURES = [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }];

function findSwitcher(): HTMLElement {
  return screen.getByRole("button", { name: "Switch project" });
}

async function openSwitcherMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(findSwitcher());
  return await screen.findByRole("menu");
}

async function openProjectActions(user: ReturnType<typeof userEvent.setup>, projectName: string): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name: `Actions for ${projectName}` }));
  return await screen.findByRole("menu");
}

describe("ProjectSidebar — a estrutura do menu lateral", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("empilha a marca, o seletor de projeto, a central, a lista de conversas e a conta, nessa ordem", async () => {
    renderProjectSidebarWithMockedApi([]);
    const navigation = screen.getByRole("navigation", { name: "Projects" });
    const [brandRow, switcherRow, centralRow, conversations, accountRow] = Array.from(navigation.children) as HTMLElement[];
    expect(brandRow).toHaveTextContent("vibehub");
    expect(switcherRow).toContainElement(findSwitcher());
    expect(centralRow).toContainElement(screen.getByRole("link", { name: "Project central" }));
    expect(conversations).toContainElement(screen.getByRole("searchbox", { name: "Search conversations" }));
    expect(accountRow).toContainElement(screen.getByRole("button", { name: "Preferences" }));
    expect(accountRow).toContainElement(await screen.findByRole("button", { name: /sam/ }));
    expect(navigation.children).toHaveLength(5);
  });

  it("é uma coluna fixa da altura da tela, para a conta nunca rolar para fora", () => {
    renderProjectSidebarWithMockedApi([]);
    const navigation = screen.getByRole("navigation", { name: "Projects" });
    expect(navigation.className).toContain("lg:sticky");
    expect(navigation.className).toContain("lg:h-[calc(100vh-1.5rem)]");
  });

  it("no celular, como tela inicial, ocupa a largura toda e não tem fundo de gaveta", () => {
    renderProjectSidebarWithMockedApi([], { props: { inline: true, mobileOpen: true } });
    expect(screen.getByRole("navigation", { name: "Projects" }).className).toContain("w-full");
    expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
  });

  it("como gaveta aberta, o toque no fundo escuro fecha a gaveta", () => {
    const { props } = renderProjectSidebarWithMockedApi([], { props: { mobileOpen: true } });
    fireEvent.click(screen.getByTestId("sidebar-backdrop"));
    expect(props.onCloseMobile).toHaveBeenCalledTimes(1);
  });
});

describe("ProjectSidebar — a marca leva para todos os projetos", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("é um link de verdade, e o clique simples navega dentro do app", () => {
    const { props } = renderProjectSidebarWithMockedApi([]);
    const brand = screen.getByRole("link", { name: "All projects" });
    expect(brand).toHaveAttribute("href", "?");
    const navigationWasLeftToTheBrowser = fireEvent.click(brand);
    expect(navigationWasLeftToTheBrowser).toBe(false);
    expect(props.onShowAllProjects).toHaveBeenCalledTimes(1);
  });

  it.each(NEW_TAB_GESTURES)("o clique com %o deixa o navegador abrir outra aba", (gesture) => {
    const { props } = renderProjectSidebarWithMockedApi([]);
    expect(fireEvent.click(screen.getByRole("link", { name: "All projects" }), gesture)).toBe(true);
    expect(props.onShowAllProjects).not.toHaveBeenCalled();
  });
});

describe("ProjectSidebar — o seletor de projeto fica sempre à vista", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("sem projeto escolhido, o seletor aparece dizendo Todos os projetos", () => {
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: null });
    expect(findSwitcher()).toHaveTextContent("All projects");
    expect(findSwitcher()).toHaveAttribute("href", "?");
  });

  it("com projeto escolhido, o seletor mostra o nome dele e aponta para a URL dele", () => {
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: "p2" });
    expect(findSwitcher()).toHaveTextContent("gateway");
    expect(findSwitcher()).toHaveAttribute("href", "?project=p2");
  });

  it("o id de um projeto que não existe mais cai em Todos os projetos", () => {
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: "gone" });
    expect(findSwitcher()).toHaveTextContent("All projects");
  });

  it("o menu lista Todos os projetos e cada projeto, e escolher um troca o projeto", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS });
    const menu = await openSwitcherMenu(user);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "All projects", "storefront", "gateway", "mobile", "New project",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "gateway" }));
    expect(props.onSelectProject).toHaveBeenCalledWith("p2");
  });

  it("escolher o projeto que já está aberto não navega de novo", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS });
    await user.click(within(await openSwitcherMenu(user)).getByRole("menuitem", { name: "storefront" }));
    expect(props.onSelectProject).not.toHaveBeenCalled();
  });

  it("escolher Todos os projetos volta para a lista de todos", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS });
    await user.click(within(await openSwitcherMenu(user)).getByRole("menuitem", { name: "All projects" }));
    expect(props.onShowAllProjects).toHaveBeenCalledTimes(1);
  });

  it("cada projeto do menu é um link para a URL dele", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS });
    const menu = await openSwitcherMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "gateway" })).toHaveAttribute("href", "?project=p2");
  });

  it("o clique simples abre o menu sem deixar o navegador navegar", () => {
    renderProjectSidebarWithMockedApi([]);
    const navigationWasLeftToTheBrowser = fireEvent.click(findSwitcher());
    expect(navigationWasLeftToTheBrowser).toBe(false);
  });

  it.each(NEW_TAB_GESTURES)("o clique com %o deixa o navegador abrir o projeto e não abre o menu", (gesture) => {
    renderProjectSidebarWithMockedApi([]);
    fireEvent.pointerDown(findSwitcher(), { button: 0, ...gesture });
    expect(fireEvent.click(findSwitcher(), gesture)).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("ProjectSidebar — o que o dono gerencia e o membro não vê", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("o dono cria projeto pelo menu do seletor", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([]);
    await user.click(within(await openSwitcherMenu(user)).getByRole("menuitem", { name: "New project" }));
    expect(props.onNewProject).toHaveBeenCalledTimes(1);
  });

  it("o membro não vê Novo projeto, compartilhar nem o menu de ações do projeto", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([], { role: "member" });
    expect(screen.queryByRole("button", { name: "Share project storefront" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for storefront" })).not.toBeInTheDocument();
    expect(within(await openSwitcherMenu(user)).queryByRole("menuitem", { name: "New project" })).not.toBeInTheDocument();
  });

  it("o dono abre o compartilhamento do projeto pelo botão ao lado do seletor", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([]);
    await user.click(screen.getByRole("button", { name: "Share project storefront" }));
    expect(await screen.findByTestId("share-dialog")).toBeInTheDocument();
  });

  it("o membro também abre os PRs abertos do projeto", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([], { role: "member" });
    await user.click(screen.getByRole("button", { name: "Open pull requests of storefront" }));
    expect(await screen.findByTestId("project-prs-dialog")).toBeInTheDocument();
    expect(await screen.findByText("No open pull requests")).toBeInTheDocument();
  });

  it("o projeto sem repositório ligado não oferece o botão de PRs", () => {
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: "p2" });
    expect(screen.queryByRole("button", { name: "Open pull requests of gateway" })).not.toBeInTheDocument();
  });

  it("sem projeto escolhido não há compartilhar, PRs nem ações de projeto", () => {
    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: null });
    expect(screen.queryByRole("button", { name: /^Share project/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open pull requests of/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it("o projeto do meio sobe e desce uma posição pelo menu de ações", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: "p2" });
    await user.click(within(await openProjectActions(user, "gateway")).getByRole("menuitem", { name: "Move up" }));
    expect(props.onReorder).toHaveBeenLastCalledWith("p2", 0);
    await user.click(within(await openProjectActions(user, "gateway")).getByRole("menuitem", { name: "Move down" }));
    expect(props.onReorder).toHaveBeenLastCalledWith("p2", 2);
  });

  it("o primeiro projeto não oferece subir e o último não oferece descer", async () => {
    const user = userEvent.setup();
    const first = renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS });
    const firstMenu = await openProjectActions(user, "storefront");
    expect(within(firstMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Move down", "Who decides…", "Delete project…"]);
    first.unmount();

    renderProjectSidebarWithMockedApi([], { projects: THREE_PROJECTS, selectedProjectId: "p3" });
    const lastMenu = await openProjectActions(user, "mobile");
    expect(within(lastMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Move up", "Who decides…", "Delete project…"]);
  });

  it("o dono da instalação abre pelo menu do projeto a escolha de quem decide nele", async () => {
    const user = userEvent.setup();
    renderProjectSidebarWithMockedApi([]);

    await user.click(within(await openProjectActions(user, "storefront")).getByRole("menuitem", { name: "Who decides…" }));

    expect(await screen.findByRole("dialog", { name: "Who decides in storefront" })).toBeInTheDocument();
  });

  it("quem não é dono da instalação não tem o menu do projeto, nem a escolha de quem decide", () => {
    renderProjectSidebarWithMockedApi([], { role: "member" });

    expect(screen.queryByRole("button", { name: "Actions for storefront" })).toBeNull();
  });

  it("excluir projeto entrega o projeto escolhido a quem confirma a exclusão", async () => {
    const user = userEvent.setup();
    const { props } = renderProjectSidebarWithMockedApi([]);
    await user.click(within(await openProjectActions(user, "storefront")).getByRole("menuitem", { name: "Delete project…" }));
    expect(props.onDeleteProject).toHaveBeenCalledWith(SIDEBAR_PROJECT);
  });
});

describe("ProjectSidebar — alvos de toque do seletor de projeto", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(["Share project storefront", "Open pull requests of storefront", "Actions for storefront"])(
    "o botão %s tem 44px de área no celular e volta ao tamanho compacto no computador",
    async (buttonName) => {
      renderProjectSidebarWithMockedApi([]);
      const button = await screen.findByRole("button", { name: buttonName });
      expect(button.className).toContain("h-11 w-11");
      expect(button.className).toContain("lg:h-7 lg:w-7");
    },
  );

  it("o seletor de projeto tem 44px de altura mínima no celular", async () => {
    renderProjectSidebarWithMockedApi([]);
    const switcher = await screen.findByRole("button", { name: "Switch project" });
    expect(switcher.className).toContain("min-h-11");
  });
});

describe("ProjectSidebar — o item fixo da central do projeto", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("fica entre o seletor de projeto e a lista de conversas, fora da lista", () => {
    renderProjectSidebarWithMockedApi([]);
    const navigation = screen.getByRole("navigation", { name: "Projects" });
    const [, switcherRow, centralRow, conversations] = Array.from(navigation.children) as HTMLElement[];
    const centralEntry = screen.getByRole("link", { name: "Project central" });
    expect(switcherRow).toContainElement(findSwitcher());
    expect(centralRow).toContainElement(centralEntry);
    expect(conversations).toContainElement(screen.getByRole("searchbox", { name: "Search conversations" }));
    expect(conversations).not.toContainElement(centralEntry);
  });

  it.each(["owner", "member"] as const)("aparece para %s e o clique abre a central do projeto escolhido", async (role) => {
    const { props } = renderProjectSidebarWithMockedApi([], { role });
    await userEvent.click(screen.getByRole("link", { name: "Project central" }));
    expect(props.onOpenCentral).toHaveBeenCalledWith(SIDEBAR_PROJECT.id);
  });

  it("marca o item como a página atual quando a central está aberta", () => {
    renderProjectSidebarWithMockedApi([], { props: { centralOpen: true } });
    expect(screen.getByRole("link", { name: "Project central" })).toHaveAttribute("aria-current", "page");
  });

  it("sem projeto escolhido não há central para abrir", () => {
    renderProjectSidebarWithMockedApi([], { selectedProjectId: null });
    expect(screen.queryByRole("link", { name: "Project central" })).not.toBeInTheDocument();
  });
});
