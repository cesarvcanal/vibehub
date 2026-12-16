import * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { AccountLoginDialog } from "@/features/accounts/components/AccountLoginDialog.component";
import type { LoginAccount } from "@/features/accounts/types/loginAccount.types";
import { ACCOUNT_USAGE_KEY, cardUsageKey } from "@/features/board/api";
import { renderApp, testQueryClient } from "@/test/render";
import { get, post } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/features/board/components/XTerminal", () => ({
  XTerminal: ({ wsPath }: { wsPath: string }) => <div data-testid="xterm" data-ws={wsPath} />,
}));

const TECH: LoginAccount = { slug: "tech", name: "Tech" };

function LoginDialogOpenedFromCard() {
  const [account, setAccount] = React.useState<LoginAccount | null>(TECH);
  return <AccountLoginDialog account={account} onClose={() => setAccount(null)} />;
}

function openWithCachedUsage() {
  const client = testQueryClient();
  client.setQueryDefaults(["board"], { gcTime: Infinity });
  client.setQueryData(ACCOUNT_USAGE_KEY, { bySlug: {}, fetchedAt: 1 });
  client.setQueryData(cardUsageKey("card-1"), { slug: "tech", usage: { available: false, error: "unauthorized", fetchedAt: 1 } });
  renderApp(<LoginDialogOpenedFromCard />, { queryClient: client });
  const usageInvalidated = () => [ACCOUNT_USAGE_KEY, cardUsageKey("card-1")].map((key) => client.getQueryState(key)?.isInvalidated);
  return { usageInvalidated };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: "owner" } });
    return Promise.resolve({});
  });
});

describe("AccountLoginDialog — fechar depois do /login", () => {
  it("confirma o login da conta e só depois relê o uso das contas e dos cards", async () => {
    const user = userEvent.setup();
    const confirmed: { resolve: (value: { loggedIn: boolean }) => void } = { resolve: () => undefined };
    vi.mocked(post).mockReturnValue(new Promise((resolve) => { confirmed.resolve = resolve; }));
    const { usageInvalidated } = openWithCachedUsage();
    await screen.findByTestId("xterm");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("xterm")).not.toBeInTheDocument());
    expect(post).toHaveBeenCalledWith("/accounts/tech/login/confirm");
    expect(usageInvalidated()).toEqual([false, false]);

    confirmed.resolve({ loggedIn: true });
    await waitFor(() => expect(usageInvalidated()).toEqual([true, true]));
  });

  it("fechar sem login concluído não relê o uso: o back não mudou nada", async () => {
    const user = userEvent.setup();
    vi.mocked(post).mockResolvedValue({ loggedIn: false });
    const { usageInvalidated } = openWithCachedUsage();
    await screen.findByTestId("xterm");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(post).toHaveBeenCalledWith("/accounts/tech/login/confirm"));
    await Promise.resolve();
    expect(usageInvalidated()).toEqual([false, false]);
  });

  it("confirmação que falha avisa na tela e não relê o uso", async () => {
    const user = userEvent.setup();
    vi.mocked(post).mockRejectedValue(new Error("could not read the account login in the runner"));
    const { usageInvalidated } = openWithCachedUsage();
    await screen.findByTestId("xterm");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not check the Tech login. If the chat still says the login was lost, send a message: the first answer clears the warning."));
    expect(usageInvalidated()).toEqual([false, false]);
  });
});
