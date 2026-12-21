import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RouterSearch } from "@/test/RouterSearch";
import { BoardPage } from "@/features/board/BoardPage";
import { renderApp, setupState } from "@/test/render";
import { createQueryClient } from "@/providers/query";
import { get, post } from "@/lib/api";
import { MOBILE_QUERY } from "@/lib/useIsMobile";
import type { BoardCard, BoardProject } from "@/features/board/api";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@/features/board/components/CardTerminalView", () => ({
  CardTerminalView: ({ cardId, active }: { cardId: string; active?: boolean }) => (
    <div data-testid="terminal" data-card={cardId} data-active={active ? "true" : "false"} />
  ),
}));

vi.mock("@/features/board/components/SdkChatView", () => ({
  SdkChatView: ({ cardId, ariaLabel }: { cardId: string; ariaLabel?: string }) => (
    <div role="log" aria-label={ariaLabel} data-card={cardId} />
  ),
}));

const BILLING: BoardProject = { id: "p1", name: "billing", baseBranch: "dev", position: 0, createdAt: 1 };
const WORK_CARD: BoardCard = {
  id: "c1", projectId: "p1", title: "fix the totals", column: "waiting", position: 0, status: "waiting",
  tmuxSession: "card-c1", worktreeSlug: "fix-the-totals-c1", openedAt: 5, createdAt: 1,
};
const CENTRAL: BoardCard = {
  id: "central-1", projectId: "p1", title: "Central", column: "backlog", central: true, ownerUserId: "1",
  tmuxSession: "card-central-1", worktreeSlug: "central-1", createdAt: 1,
};
const CENTRAL_OF_SOMEONE_ELSE: BoardCard = { ...CENTRAL, id: "central-9", ownerUserId: "2" };

function serveInstall(role: "owner" | "member" = "member"): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role } });
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/projects") return Promise.resolve({ projects: [BILLING] });
    if (url === "/cards" || url === "/projects/p1/cards") return Promise.resolve({ cards: [WORK_CARD] });
    if (url === "/features") return Promise.resolve({ sdkChat: true, doneRetentionDays: 0 });
    if (url === "/accounts") return Promise.resolve({ accounts: [], defaultLabel: "Main" });
    if (url === "/platform-failures") return Promise.resolve({ failures: [] });
    if (url === "/cards/central-1") return Promise.resolve({ card: CENTRAL });
    if (url === "/cards/central-9") return Promise.resolve({ card: CENTRAL_OF_SOMEONE_ELSE });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  vi.mocked(post).mockImplementation((url: string) =>
    url === "/projects/p1/central" ? Promise.resolve({ card: CENTRAL }) : Promise.reject(new Error(`unexpected POST ${url}`)),
  );
}

function setMobileViewport(): void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === MOBILE_QUERY,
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

function renderBoard(route: string) {
  return renderApp(<><RouterSearch /><BoardPage /></>, { route });
}

async function findCentralChat(): Promise<HTMLElement> {
  return await screen.findByRole("log", { name: "Conversation with the coordinator of billing" });
}

describe("BoardPage — a central do projeto", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    serveInstall();
  });

  it("o item fixo do menu abre a central no meio da tela, com o endereço próprio e a lista de conversas ao lado", async () => {
    renderBoard("/?project=p1");
    await userEvent.click(await screen.findByRole("link", { name: "Project central" }));
    expect((await findCentralChat()).getAttribute("data-card")).toBe("central-1");
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&central=1");
    expect(screen.getByRole("heading", { name: "billing central" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Project central" })).toHaveAttribute("aria-current", "page");
    const sidebar = screen.getByRole("navigation", { name: "Projects" });
    expect(await within(sidebar).findByRole("link", { name: "fix the totals" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Pick a conversation" })).not.toBeInTheDocument();
  });

  it("o endereço da central colado numa aba nova abre direto nela", async () => {
    renderBoard("/?project=p1&central=1");
    await findCentralChat();
    expect(vi.mocked(post).mock.calls).toEqual([["/projects/p1/central"]]);
  });

  it("abrir uma conversa de trabalho sai da central e tira a marca do endereço", async () => {
    renderBoard("/?project=p1&central=1");
    await findCentralChat();
    await userEvent.click(await screen.findByRole("link", { name: "fix the totals" }));
    await waitFor(() => expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&card=c1"));
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Project central" })).not.toHaveAttribute("aria-current");
  });

  it("sem a central pedida no endereço, nenhuma central é criada", async () => {
    renderBoard("/?project=p1");
    await screen.findByRole("link", { name: "Project central" });
    await screen.findByRole("heading", { name: "Pick a conversation" });
    expect(vi.mocked(post)).not.toHaveBeenCalled();
  });

  it("o id da central posto à mão no endereço de card leva à central, sem a tela de card com o terminal", async () => {
    renderBoard("/?project=p1&card=central-1");
    expect((await findCentralChat()).getAttribute("data-card")).toBe("central-1");
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&central=1");
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
    expect(screen.queryByTestId("card-layout")).not.toBeInTheDocument();
  });

  it("o dono da instalação que abre o endereço da central de outra pessoa vê que ela não foi encontrada, sem criar a própria", async () => {
    serveInstall("owner");
    renderBoard("/?project=p1&card=central-9");
    expect(await screen.findByRole("alert")).toHaveTextContent("This conversation was not found.");
    expect(vi.mocked(post)).not.toHaveBeenCalled();
    expect(screen.getByTestId("url")).toHaveTextContent("?project=p1&card=central-9");
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
    expect(screen.queryByTestId("terminal")).not.toBeInTheDocument();
  });

  it("abrir a central de novo pede a central outra vez e mostra a que o servidor devolve agora", async () => {
    renderApp(<><RouterSearch /><BoardPage /></>, { route: "/?project=p1&central=1", queryClient: createQueryClient() });
    expect((await findCentralChat()).getAttribute("data-card")).toBe("central-1");
    await userEvent.click(await screen.findByRole("link", { name: "fix the totals" }));
    await waitFor(() => expect(screen.queryByRole("log")).not.toBeInTheDocument());
    vi.mocked(post).mockResolvedValue({ card: { ...CENTRAL, id: "central-2" } });

    await userEvent.click(screen.getByRole("link", { name: "Project central" }));

    await waitFor(async () => expect((await findCentralChat()).getAttribute("data-card")).toBe("central-2"));
    expect(vi.mocked(post).mock.calls).toEqual([["/projects/p1/central"], ["/projects/p1/central"]]);
  });

  it("a central pedida num projeto que não existe ou que a pessoa não alcança cai no board geral, sem criar nada", async () => {
    renderBoard("/?project=ghost&central=1");
    await screen.findByRole("link", { name: "fix the totals" });
    await waitFor(() => expect(screen.getByTestId("url")).toHaveTextContent(/^$/));
    expect(vi.mocked(post)).not.toHaveBeenCalled();
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Project central" })).not.toBeInTheDocument();
  });

  it("a central de um projeto que a pessoa só pode ler mostra o erro com o botão de tentar de novo, sem o chat", async () => {
    vi.mocked(post).mockRejectedValue(Object.assign(new Error("this project is not shared with you to work on"), { status: 403 }));
    renderBoard("/?project=p1&central=1");
    expect(await screen.findByText("The project central could not be opened.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
  });

  it("no celular a central ocupa a tela, e o botão do cabeçalho abre o menu por cima", async () => {
    setMobileViewport();
    renderBoard("/?project=p1&central=1");
    await findCentralChat();
    expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open the projects and cards" }));
    expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
  });
});
