import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CentralEntry } from "@/features/central/components/CentralEntry.component";

describe("CentralEntry", () => {
  it("é um link de verdade para a central do projeto, com o nome fixo", () => {
    render(<CentralEntry projectId="p1" active={false} onOpen={vi.fn()} />);
    const entry = screen.getByRole("link", { name: /Project central/ });
    expect(entry.getAttribute("href")).toBe("?project=p1&central=1");
    expect(entry.getAttribute("aria-current")).toBeNull();
  });

  it("aparece como uma conversa: ícone de conversa, o nome e a linha que diz que ela é permanente", () => {
    render(<CentralEntry projectId="p1" active={false} onOpen={vi.fn()} />);
    const entry = screen.getByRole("link", { name: /Project central/ });
    expect(entry.textContent).toContain("Permanent conversation");
    expect(entry.querySelector("[data-testid='central-avatar']")).not.toBeNull();
  });

  it("o clique simples abre a central pelo roteador, sem recarregar a página", async () => {
    const onOpen = vi.fn();
    render(<CentralEntry projectId="p1" active={false} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("link", { name: /Project central/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("o clique com Ctrl ou Cmd fica com o navegador, para abrir em outra aba", () => {
    const onOpen = vi.fn();
    render(<CentralEntry projectId="p1" active={false} onOpen={onOpen} />);
    const entry = screen.getByRole("link", { name: /Project central/ });
    entry.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(entry, { ctrlKey: true });
    fireEvent.click(entry, { metaKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("com a central aberta o item fica marcado como a página atual", () => {
    render(<CentralEntry projectId="p1" active onOpen={vi.fn()} />);
    expect(screen.getByRole("link", { name: /Project central/ }).getAttribute("aria-current")).toBe("page");
  });
});
