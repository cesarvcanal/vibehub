import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CentralView } from "@/features/central/components/CentralView.component";
import type { BoardCard, BoardProject } from "@/features/board/api";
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

vi.mock("@/features/board/components/SdkChatView", () => ({
  SdkChatView: ({ cardId, ariaLabel }: { cardId: string; ariaLabel?: string }) => (
    <div role="log" aria-label={ariaLabel} data-card={cardId} />
  ),
}));

const PROJECT: BoardProject = { id: "p1", name: "storefront", baseBranch: "main", position: 0, createdAt: 1 };
const CENTRAL: BoardCard = {
  id: "central-1", projectId: "p1", title: "Central", column: "backlog", central: true,
  tmuxSession: "card-central-1", worktreeSlug: "central-1", createdAt: 1,
};

function serveInstall(features: { sdkChat: boolean } | Error = { sdkChat: true }): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === "/features") return features instanceof Error ? Promise.reject(features) : Promise.resolve(features);
    if (url === "/cards/central-1/central/panel") return Promise.resolve({ pendencies: [], tasks: [] });
    if (url === "/projects/p1/cards") return Promise.resolve({ cards: [] });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderCentral(onOpenMenu = vi.fn()) {
  return renderApp(<CentralView project={PROJECT} onOpenMenu={onOpenMenu} />);
}

describe("CentralView", () => {
  beforeEach(() => {
    vi.mocked(post).mockReset();
    serveInstall();
  });

  it("pede a central do projeto ao servidor e monta o chat nativo no card devolvido", async () => {
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    renderCentral();
    const chat = await screen.findByRole("log", { name: "Conversation with the coordinator of storefront" });
    expect(chat.getAttribute("data-card")).toBe("central-1");
    expect(vi.mocked(post).mock.calls).toEqual([["/projects/p1/central"]]);
  });

  it("o cabeçalho diz de qual projeto é a central e o que ela faz", async () => {
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    renderCentral();
    expect(screen.getByRole("heading", { name: "storefront central" })).toBeTruthy();
    expect(screen.getByText("This project's permanent conversation · delegates, follows up and checks · writes no code")).toBeTruthy();
    expect(screen.queryByText(/yours only/)).toBeNull();
    await screen.findByRole("log");
  });

  it("o cabeçalho traz o mesmo marcador de conversa da linha do menu", async () => {
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    renderCentral();
    const title = screen.getByRole("heading", { name: "storefront central" });
    expect(title.closest("header")!.querySelector("[data-testid='central-avatar']")).not.toBeNull();
    await screen.findByRole("log");
  });

  it("enquanto o servidor não responde mostra que está abrindo, sem montar o chat", () => {
    vi.mocked(post).mockReturnValue(new Promise(() => undefined));
    renderCentral();
    expect(screen.getByRole("status", { name: "Opening the project central" })).toBeTruthy();
    expect(screen.queryByRole("log")).toBeNull();
  });

  it("a recusa do servidor aparece com o motivo, e Tentar de novo pede a central outra vez", async () => {
    vi.mocked(post).mockRejectedValueOnce(apiReject(403, "this project is not shared with you to work on"));
    renderCentral();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The project central could not be opened.");
    expect(alert.textContent).toContain("this project is not shared with you to work on");
    expect(screen.queryByRole("log")).toBeNull();
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("log");
    expect(vi.mocked(post)).toHaveBeenCalledTimes(2);
  });

  it("instalação com o chat nativo desligado explica o motivo em vez de montar um chat que não funciona", async () => {
    serveInstall({ sdkChat: false });
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    renderCentral();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("needs the native chat");
    expect(screen.queryByRole("log")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("falha ao ler a configuração da instalação vira erro com Tentar de novo, não um chat no escuro", async () => {
    serveInstall(new Error("network down"));
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    renderCentral();
    await screen.findByRole("alert");
    expect(screen.queryByRole("log")).toBeNull();
    serveInstall();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("log");
  });

  it("o botão do menu, que só aparece em tela estreita, abre a lista de conversas", async () => {
    vi.mocked(post).mockResolvedValue({ card: CENTRAL });
    const onOpenMenu = vi.fn();
    renderCentral(onOpenMenu);
    await userEvent.click(screen.getByRole("button", { name: "Open the projects and cards" }));
    await waitFor(() => expect(onOpenMenu).toHaveBeenCalledTimes(1));
  });
});
