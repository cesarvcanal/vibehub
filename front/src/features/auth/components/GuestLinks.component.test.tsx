import { beforeEach, describe, expect, it, vi } from "vitest";
import { configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderApp, setupState } from "@/test/render";
import type { GuestLink } from "@/api/types";
import { GuestLinks } from "@/features/auth/components/GuestLinks.component";

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const get = vi.fn();
const post = vi.fn();
const del = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...args: unknown[]) => get(...args),
  post: (...args: unknown[]) => post(...args),
  del: (...args: unknown[]) => del(...args),
  patch: vi.fn(),
}));

const TOKEN = "t".repeat(43);
const OWNER = { id: "u1", username: "sam", role: "owner" };

function guestLink(overrides: Partial<GuestLink> = {}): GuestLink {
  return { id: "l1", cardId: "c1", withOwnerMcps: false, label: "Diego", createdBy: "u1", createdAt: 1_000, expiresAt: null, ...overrides };
}

function serveLinks(links: () => GuestLink[]) {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: OWNER };
    if (url === "/setup/state") return setupState();
    if (url === "/cards/c1/guest-links") return { links: links() };
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => vi.clearAllMocks());

describe("GuestLinks", () => {
  it("sem link ativo, diz que não há nenhum", async () => {
    serveLinks(() => []);
    renderApp(<GuestLinks cardId="c1" />);
    expect(await screen.findByText("No active links.")).toBeInTheDocument();
  });

  it("gera o link com a permissão, a validade e o nome escolhidos, e mostra a URL com o token no fragmento", async () => {
    const created = guestLink({ id: "l9", withOwnerMcps: true, expiresAt: 2_000 });
    const state = { links: [] as GuestLink[] };
    serveLinks(() => state.links);
    post.mockImplementation(async () => {
      state.links = [created];
      return { link: created, token: TOKEN, session: "none" };
    });
    renderApp(<GuestLinks cardId="c1" />);
    await screen.findByText("No active links.");

    await userEvent.type(screen.getByLabelText("Who it is for (optional)"), "  Diego  ");
    await userEvent.selectOptions(screen.getByLabelText("Permission"), "with");
    await userEvent.selectOptions(screen.getByLabelText("Valid for"), "30d");
    await userEvent.click(screen.getByRole("button", { name: "Create link" }));

    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/cards/c1/guest-links", { withOwnerMcps: true, duration: "30d", label: "Diego" }),
    );
    const row = await screen.findByTestId("guest-link-row");
    expect(within(row).getByDisplayValue(`${window.location.origin}/guest#${TOKEN}`)).toBeInTheDocument();
    expect(within(row).getByText(/Collaborate with my MCPs/)).toBeInTheDocument();
    expect(screen.queryByText(/It can only be copied right after/)).toBeNull();
  });

  it("por padrão gera sem os MCPs do dono, por 7 dias e sem nome", async () => {
    serveLinks(() => []);
    post.mockResolvedValue({ link: guestLink(), token: TOKEN, session: "none" });
    renderApp(<GuestLinks cardId="c1" />);
    await screen.findByText("No active links.");

    await userEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/cards/c1/guest-links", { withOwnerMcps: false, duration: "7d", label: undefined }),
    );
  });

  it("um link criado antes não mostra a URL, que o servidor não guarda, e avisa que só se copia ao gerar", async () => {
    serveLinks(() => [guestLink({ label: undefined, expiresAt: null })]);
    renderApp(<GuestLinks cardId="c1" />);

    const row = await screen.findByTestId("guest-link-row");
    expect(within(row).getByText("Guest")).toBeInTheDocument();
    expect(within(row).getByText(/No expiry/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Copy link" })).toBeNull();
    expect(screen.getByText(/It can only be copied right after/)).toBeInTheDocument();
  });

  it("desativa o link pelo id dele e some da lista", async () => {
    const state = { links: [guestLink()] };
    serveLinks(() => state.links);
    del.mockImplementation(async () => {
      state.links = [];
      return { ok: true, removed: true };
    });
    renderApp(<GuestLinks cardId="c1" />);

    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/cards/c1/guest-links/l1"));
    expect(await screen.findByText("No active links.")).toBeInTheDocument();
  });

  it("falha ao gerar não mostra link nenhum", async () => {
    serveLinks(() => []);
    post.mockRejectedValue(new Error("boom"));
    renderApp(<GuestLinks cardId="c1" />);
    await screen.findByText("No active links.");

    await userEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("guest-link-row")).toBeNull();
  });
});
