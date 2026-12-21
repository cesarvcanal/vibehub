import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CentralEntry } from "@/features/central/components/CentralEntry.component";
import { get } from "@/lib/api";
import { renderApp, setupState } from "@/test/render";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

function serveOpenPendencies(openPendencies: number): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === "/projects/p1/central/summary") return Promise.resolve({ openPendencies });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

describe("CentralEntry", () => {
  beforeEach(() => serveOpenPendencies(0));

  it("é um link de verdade para a central do projeto, com o nome fixo", () => {
    renderApp(<CentralEntry projectId="p1" active={false} onOpen={vi.fn()} />);
    const entry = screen.getByRole("link", { name: "Project central" });
    expect(entry.getAttribute("href")).toBe("?project=p1&central=1");
    expect(entry.getAttribute("aria-current")).toBeNull();
  });

  it("o clique simples abre a central pelo roteador, sem recarregar a página", async () => {
    const onOpen = vi.fn();
    renderApp(<CentralEntry projectId="p1" active={false} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("link", { name: "Project central" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("o clique com Ctrl ou Cmd fica com o navegador, para abrir em outra aba", () => {
    const onOpen = vi.fn();
    renderApp(<CentralEntry projectId="p1" active={false} onOpen={onOpen} />);
    const entry = screen.getByRole("link", { name: "Project central" });
    entry.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(entry, { ctrlKey: true });
    fireEvent.click(entry, { metaKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it.each([
    [1, "1 decision waiting on you"],
    [3, "3 decisions waiting on you"],
  ])("com %i pendência aberta mostra a contagem embaixo do nome", async (openPendencies, countLabel) => {
    serveOpenPendencies(openPendencies);
    renderApp(<CentralEntry projectId="p1" active={false} onOpen={vi.fn()} />);
    expect(await screen.findByText(countLabel)).toBeTruthy();
    expect(screen.getByRole("link", { name: `Project central ${countLabel}` })).toBeTruthy();
  });

  it("sem pendência aberta não mostra contagem", async () => {
    renderApp(<CentralEntry projectId="p1" active={false} onOpen={vi.fn()} />);
    await vi.waitFor(() => expect(vi.mocked(get)).toHaveBeenCalledWith("/projects/p1/central/summary"));
    expect(screen.queryByText(/waiting on you/)).toBeNull();
  });

  it("com a central aberta o item fica marcado como a página atual", () => {
    renderApp(<CentralEntry projectId="p1" active onOpen={vi.fn()} />);
    expect(screen.getByRole("link", { name: "Project central" }).getAttribute("aria-current")).toBe("page");
  });
});
