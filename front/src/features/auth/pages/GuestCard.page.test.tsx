import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, screen, waitFor } from "@testing-library/react";
import { renderApp, setupState } from "@/test/render";
import { GuestCardPage } from "@/features/auth/pages/GuestCard.page";

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const get = vi.fn();
const post = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...args: unknown[]) => get(...args),
  post: (...args: unknown[]) => post(...args),
  del: vi.fn(),
  patch: vi.fn(),
}));

const cardView = vi.fn();
vi.mock("@/features/board/components/CardTerminalView", () => ({
  CardTerminalView: (props: { cardId: string; guest?: boolean; project: { name: string } }) => {
    cardView(props);
    return <div data-testid="card-view">{props.project.name}</div>;
  },
}));

const TOKEN = "k".repeat(43);
const PROJECT = { id: "p1", name: "multi-hire-ai", baseBranch: "main", position: 0, createdAt: 1 };
const unauthorized = Object.assign(new Error("Request failed with status code 401"), { response: { status: 401 } });

function serveGuest(guest: () => Promise<unknown>) {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") throw unauthorized;
    if (url === "/setup/state") return setupState();
    if (url === "/guest/me") return guest();
    throw new Error(`unexpected ${url}`);
  });
}

function openAt(hash: string) {
  window.history.replaceState(null, "", `/guest${hash}`);
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => window.history.replaceState(null, "", "/"));

describe("GuestCardPage", () => {
  it("troca o token pela sessão, tira o token da barra de endereço e abre só o card, como convidado", async () => {
    openAt(`#${TOKEN}`);
    post.mockResolvedValue({ cardId: "c1" });
    serveGuest(async () => ({ guest: { cardId: "c1", project: PROJECT, label: "Diego", expiresAt: null, withOwnerMcps: false } }));
    renderApp(<GuestCardPage />, { route: "/guest" });

    expect(await screen.findByTestId("card-view")).toHaveTextContent("multi-hire-ai");
    expect(post).toHaveBeenCalledWith("/guest/session", { token: TOKEN });
    expect(window.location.hash).toBe("");
    expect(cardView).toHaveBeenLastCalledWith(expect.objectContaining({ cardId: "c1", guest: true }));
    expect(screen.getByTestId("guest-badge")).toHaveTextContent("Guest");
  });

  it("pede a sessão antes de perguntar quem é o convidado", async () => {
    openAt(`#${TOKEN}`);
    const order: string[] = [];
    post.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("session");
      return { cardId: "c1" };
    });
    serveGuest(async () => {
      order.push("me");
      return { guest: { cardId: "c1", project: PROJECT, label: null, expiresAt: null, withOwnerMcps: true } };
    });
    renderApp(<GuestCardPage />, { route: "/guest" });

    await screen.findByTestId("card-view");
    expect(order).toEqual(["session", "me"]);
  });

  it("link vencido ou desativado mostra o aviso e não abre o card", async () => {
    openAt(`#${TOKEN}`);
    post.mockRejectedValue(unauthorized);
    serveGuest(async () => {
      throw unauthorized;
    });
    renderApp(<GuestCardPage />, { route: "/guest" });

    expect(await screen.findByTestId("guest-unavailable")).toHaveTextContent(
      "This link expired or was revoked. Ask whoever shared it for a new one.",
    );
    expect(screen.queryByTestId("card-view")).toBeNull();
  });

  it("recarregar a página sem o token usa a sessão de convidado que já existe", async () => {
    openAt("");
    serveGuest(async () => ({ guest: { cardId: "c1", project: PROJECT, label: null, expiresAt: 5_000, withOwnerMcps: false } }));
    renderApp(<GuestCardPage />, { route: "/guest" });

    expect(await screen.findByTestId("card-view")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("sem token e sem sessão de convidado, mostra o aviso", async () => {
    openAt("");
    serveGuest(async () => {
      throw unauthorized;
    });
    renderApp(<GuestCardPage />, { route: "/guest" });

    await waitFor(() => expect(screen.getByTestId("guest-unavailable")).toBeInTheDocument());
  });
});
