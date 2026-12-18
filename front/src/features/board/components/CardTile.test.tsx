import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CardTile } from "@/features/board/components/CardTile";
import { get } from "@/lib/api";
import { renderApp } from "@/test/render";
import type { BoardCard } from "@/features/board/api";

// The shell's auth probe would otherwise reach for a real XHR under jsdom.
vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn().mockResolvedValue({}),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

function card(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "c1",
    projectId: "p1",
    title: "fix the totals",
    column: "working",
    position: 0,
    tmuxSession: "card-c1",
    worktreeSlug: "fix-the-totals-c1",
    createdAt: 1,
    ...overrides,
  };
}

describe("CardTile — what the card says", () => {
  it("does not repeat the column it is sitting in", () => {
    // "Working" under a card in the Working column is a word that has already been read.
    renderApp(<CardTile card={card({ status: "working" })} onOpen={vi.fn()} />);
    const tile = screen.getByRole("link", { name: "fix the totals" });
    expect(within(tile).queryByText("Working")).not.toBeInTheDocument();
    expect(within(tile).queryByText("Turn finished — your move")).not.toBeInTheDocument();
  });

  it("still carries the state on the icon, for anyone who cannot see colour", () => {
    renderApp(<CardTile card={card({ status: "waiting", column: "waiting" })} onOpen={vi.fn()} />);
    expect(screen.getByRole("status", { name: "Turn finished — your move" })).toBeInTheDocument();
  });

  it("shows the agent's own report on the icon once the turn is over", () => {
    renderApp(
      <CardTile
        card={card({ status: "waiting", column: "waiting", openedAt: 1, declaredState: "needs_me", declaredSummary: "qual branch?" })}
        onOpen={vi.fn()}
      />,
    );
    const icon = screen.getByRole("status", { name: "Needs you — the agent is waiting for a decision" });
    expect(icon).toHaveAttribute("data-state", "needs_me");
    expect(icon.getAttribute("title")).toContain("qual branch?");
  });

  it("spins only while the agent is working", () => {
    renderApp(<CardTile card={card({ status: "working", column: "working", openedAt: 1 })} onOpen={vi.fn()} />);
    expect(screen.getByRole("status", { name: "Working" }).querySelector("svg")?.getAttribute("class")).toContain(
      "animate-spin",
    );
  });

  it.each([
    { status: "waiting", column: "waiting", stateName: "Turn finished — your move", stateKind: "your_turn" },
    { status: "working", column: "working", stateName: "Working", stateKind: "working" },
  ] as const)(
    "com alguém em chamada de voz no chat, o microfone ocupa o lugar do ícone de $stateKind e o nome ainda diz o estado do turno",
    ({ status, column, stateName, stateKind }) => {
      renderApp(<CardTile card={card({ status, column, openedAt: 1, voiceCallAt: 5 })} onOpen={vi.fn()} />);
      const icon = screen.getByRole("status", {
        name: `${stateName} · In a voice call — someone is talking to the AI in this card's chat`,
      });
      expect(icon).toHaveAttribute("data-state", stateKind);
      expect(within(icon).getByTestId("card-voice-call")).toBeInTheDocument();
      expect(icon.querySelectorAll("svg")).toHaveLength(1);
    },
  );

  it("sem chamada, nenhum microfone no ícone", () => {
    renderApp(<CardTile card={card({ status: "waiting", column: "waiting", openedAt: 1, voiceCallAt: null })} onOpen={vi.fn()} />);
    expect(screen.queryByTestId("card-voice-call")).not.toBeInTheDocument();
  });

  it("says a pause is waiting for the turn to end — something no column shows", () => {
    renderApp(<CardTile card={card({ column: "paused", openedAt: 5 })} onOpen={vi.fn()} />);
    expect(screen.getByText("Pausing when idle…")).toBeInTheDocument();
  });

  it("says a configuration change will land when the card finishes", () => {
    renderApp(
      <CardTile card={card({ openedAt: 5, restartPendingAt: 111, restartReason: "brain" })} onOpen={vi.fn()} />,
    );
    expect(screen.getByText("Updating when it finishes…")).toBeInTheDocument();
  });

  it("lets a pending pause win over a pending update — the server resolves it that way", () => {
    renderApp(
      <CardTile card={card({ column: "paused", openedAt: 5, restartPendingAt: 111 })} onOpen={vi.fn()} />,
    );
    expect(screen.getByText("Pausing when idle…")).toBeInTheDocument();
    expect(screen.queryByText("Updating when it finishes…")).not.toBeInTheDocument();
  });

  it("says nothing extra once the card is actually paused", () => {
    renderApp(<CardTile card={card({ column: "paused", pausedAt: 9, restartPendingAt: 111 })} onOpen={vi.fn()} />);
    expect(screen.queryByText(/Pausing when idle/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Updating when it finishes/)).not.toBeInTheDocument();
  });
});

describe("CardTile — right-click", () => {
  const handlers = () => ({ onPause: vi.fn(), onRestart: vi.fn(), onDone: vi.fn() });

  it("offers Pause, Restart and Finish, in that order", async () => {
    const user = userEvent.setup();
    renderApp(<CardTile card={card({ openedAt: 5 })} onOpen={vi.fn()} {...handlers()} />);

    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Pause", "Restart", "Finish"]);
  });

  it("runs the action without also opening the card", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const h = handlers();
    renderApp(<CardTile card={card({ openedAt: 5 })} onOpen={onOpen} {...h} />);

    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    await user.click(screen.getByRole("menuitem", { name: "Restart" }));

    expect(h.onRestart).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
    // The panel is a DOM child of the tile: without stopping propagation this would open it too.
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("closes after choosing", async () => {
    const user = userEvent.setup();
    renderApp(<CardTile card={card({ openedAt: 5 })} onOpen={vi.fn()} {...handlers()} />);
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    await user.click(screen.getByRole("menuitem", { name: "Pause" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    renderApp(<CardTile card={card({ openedAt: 5 })} onOpen={vi.fn()} {...handlers()} />);
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("hides Pause and Restart on a card that has never been opened — there is no session yet", async () => {
    const user = userEvent.setup();
    renderApp(<CardTile card={card({ column: "backlog" })} onOpen={vi.fn()} {...handlers()} />);

    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Finish"]);
  });

  it("drops Finish on a card that is already done", async () => {
    const user = userEvent.setup();
    renderApp(<CardTile card={card({ column: "done", openedAt: 5 })} onOpen={vi.fn()} {...handlers()} />);

    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Pause", "Restart"]);
  });

  it("leaves the browser's own menu alone when there is no action to offer", async () => {
    const user = userEvent.setup();
    // A read-only tile: no handlers at all, so suppressing the native menu would give nothing back.
    renderApp(<CardTile card={card({ column: "done" })} onOpen={vi.fn()} />);
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name: "fix the totals" }) });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("CardTile — the card is a link", () => {
  it("carries the href of its own card, so the browser's habits work", () => {
    renderApp(<CardTile card={card()} onOpen={vi.fn()} />);
    expect(screen.getByRole("link", { name: "fix the totals" })).toHaveAttribute(
      "href",
      "?project=p1&card=c1",
    );
  });

  it("handles a plain click itself", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    renderApp(<CardTile card={card()} onOpen={onOpen} />);
    await user.click(screen.getByRole("link", { name: "fix the totals" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
  });

  it("gets out of the way of a modified click — that one belongs to the browser", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    renderApp(<CardTile card={card()} onOpen={onOpen} />);

    const tile = screen.getByRole("link", { name: "fix the totals" });
    // Cmd-click (and Ctrl/Shift/middle): the router must not intercept it, or "open in a new tab"
    // would silently navigate this one instead.
    await user.keyboard("{Meta>}");
    await user.click(tile);
    await user.keyboard("{/Meta}");

    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("CardTile — the ⋯ menu", () => {
  it("offers Share\u2026 to the owner, who is the only one who can hand a card on", async () => {
    const user = userEvent.setup();
    // The default mock answers {} to everything, so there is no session and no Share item — which
    // is exactly what a member sees. Here somebody IS signed in, and they own the install.
    vi.mocked(get).mockImplementation(async (url: string) =>
      url === "/auth/me" ? { user: { id: "u1", username: "sam", role: "owner" } } : {},
    );
    try {
      renderApp(<CardTile card={card({ openedAt: 5 })} onOpen={vi.fn()} onDelete={vi.fn()} />);
      // The trigger only exists once /auth/me answered: every remaining item is the owner's.
      await user.click(await screen.findByRole("button", { name: "Actions for fix the totals" }));
      const items = await screen.findAllByRole("menuitem");
      expect(items.map((i) => i.textContent)).toContain("Share\u2026");
    } finally {
      vi.mocked(get).mockResolvedValue({});
    }
  });

  it("offers card management, in order, behind one trigger", async () => {
    const user = userEvent.setup();
    // Account switch and Delete are the OWNER's items now, so this menu needs an owner session.
    vi.mocked(get).mockImplementation(async (url: string) =>
      url === "/auth/me" ? { user: { id: "u1", username: "sam", role: "owner" } } : {},
    );
    try {
      renderApp(
        <CardTile
          card={card({ openedAt: 5 })}
          onOpen={vi.fn()}
          onDone={vi.fn()}
          onPause={vi.fn()}
          onAccount={vi.fn()}
          onDelete={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole("button", { name: "Actions for fix the totals" }));
      const items = await screen.findAllByRole("menuitem");
      expect(items.map((i) => i.textContent)).toEqual([
        "Finish (move to Done)",
        "Pause (ends the session)",
        "Claude account…",
        "Share…",
        "Delete card",
      ]);
    } finally {
      vi.mocked(get).mockResolvedValue({});
    }
  });

  it("offers the LOCK both ways — lock a free card, unlock a locked one", async () => {
    const user = userEvent.setup();
    const onLock = vi.fn();
    vi.mocked(get).mockImplementation(async (url: string) =>
      url === "/auth/me" ? { user: { id: "u1", username: "sam", role: "owner" } } : {},
    );
    try {
      const { unmount } = renderApp(
        <CardTile card={card({ base: "dev" })} onOpen={vi.fn()} onLock={onLock} />,
      );
      await user.click(await screen.findByRole("button", { name: "Actions for fix the totals" }));
      await user.click(await screen.findByRole("menuitem", { name: "Lock to dev" }));
      expect(onLock).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
      unmount();

      // A card locked by accident must be one menu away from being free again.
      renderApp(<CardTile card={card({ base: "dev", locked: true })} onOpen={vi.fn()} onLock={onLock} />);
      await user.click(await screen.findByRole("button", { name: "Actions for fix the totals" }));
      expect(await screen.findByRole("menuitem", { name: "Unlock the card" })).toBeInTheDocument();
    } finally {
      vi.mocked(get).mockResolvedValue({});
    }
  });

  it("runs an action without also opening the card", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onDelete = vi.fn();
    vi.mocked(get).mockImplementation(async (url: string) =>
      url === "/auth/me" ? { user: { id: "u1", username: "sam", role: "owner" } } : {},
    );
    try {
      renderApp(<CardTile card={card()} onOpen={onOpen} onDelete={onDelete} />);

      await user.click(await screen.findByRole("button", { name: "Actions for fix the totals" }));
      await user.click(await screen.findByRole("menuitem", { name: "Delete card" }));

      expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      vi.mocked(get).mockResolvedValue({});
    }
  });

  it("has no trigger at all where the board offers no actions", () => {
    renderApp(<CardTile card={card()} onOpen={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Actions for/ })).not.toBeInTheDocument();
  });
});

describe("CardTile — the chips", () => {
  it("shows the card's OWN account and never the one it merely inherits", () => {
    renderApp(<CardTile card={card({ accountSlug: "personal" })} onOpen={vi.fn()} />);
    expect(screen.getByText("personal")).toBeInTheDocument();
  });

  it("shows a LOCKED card's base branch, because the lock changes what the card can do", () => {
    renderApp(<CardTile card={card({ locked: true, base: "dev" })} onOpen={vi.fn()} />);
    expect(screen.getByText("dev")).toBeInTheDocument();
    expect(screen.getByTitle("Locked: delivers only as a PR against dev")).toBeInTheDocument();
  });

  it("says nothing about the base on a card that is NOT locked — an inherited base is not news", () => {
    renderApp(<CardTile card={card({ base: "dev" })} onOpen={vi.fn()} />);
    expect(screen.queryByText("dev")).not.toBeInTheDocument();
  });

  it("says nothing about the model — that is a setting, not news", () => {
    renderApp(<CardTile card={card({ model: "opus" })} onOpen={vi.fn()} />);
    expect(screen.queryByText(/opus/i)).not.toBeInTheDocument();
  });

  it("renders no dot placeholder for a card the runner has said nothing about", () => {
    renderApp(<CardTile card={card({ status: undefined, column: "backlog" })} onOpen={vi.fn()} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows the agent's declared state as a chip, with the summary in the tooltip", () => {
    renderApp(
      <CardTile card={card({ declaredState: "needs_me", declaredSummary: "which currency for the totals?" })} onOpen={vi.fn()} />,
    );
    const chip = screen.getByText("Needs you");
    expect(chip).toBeInTheDocument();
    expect(chip).toHaveAttribute("title", "which currency for the totals?");
  });

  it("shows no state chip when the agent has declared nothing", () => {
    renderApp(<CardTile card={card()} onOpen={vi.fn()} />);
    for (const label of ["On it", "Ready", "Needs you", "Blocked"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });
});

describe("CardTile — on its way out", () => {
  // `pointer-events-none` stops the mouse, not the keyboard: the tile stayed in the Tab order and
  // Enter opened a card whose purge was already running on the server.
  it("a card being deleted cannot be reached or opened from the keyboard", async () => {
    const onOpen = vi.fn();
    renderApp(<CardTile card={card()} onOpen={onOpen} deleting />);
    const tile = screen.getByRole("link", { name: "fix the totals" });

    tile.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onOpen).not.toHaveBeenCalled();

    expect(tile).toHaveAttribute("aria-disabled", "true");
    expect(tile).toHaveAttribute("tabindex", "-1");
  });

  it("offers no actions menu on a card being deleted", () => {
    renderApp(<CardTile card={card()} onOpen={vi.fn()} onDelete={vi.fn()} onDone={vi.fn()} deleting />);
    expect(screen.queryByRole("button", { name: /actions for/i })).not.toBeInTheDocument();
  });
});

describe("CardTile — the countdown on a done card", () => {
  const HOUR = 60 * 60_000;
  /** The install says done cards live one day (GET /api/features). */
  function withRetention(days: number | undefined): void {
    vi.mocked(get).mockImplementation(async (url: string) =>
      url === "/features" ? { sdkChat: true, ...(days === undefined ? {} : { doneRetentionDays: days }) } : {},
    );
  }
  /** Lets the features query answer INSIDE act, so asserting an absence is not just asserting "too early". */
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(get).mockResolvedValue({});
  });

  it("says how long a done card has before the server deletes it", async () => {
    withRetention(1);
    // Done 90 minutes ago: 22h30 left, printed in whole hours.
    renderApp(<CardTile card={card({ column: "done", doneAt: Date.now() - 90 * 60_000 })} onOpen={vi.fn()} />);
    expect(await screen.findByText("Deleted in 22 h")).toBeInTheDocument();
  });

  it("explains the rule in the tooltip — with the worktree and the attachments, and how to keep it", async () => {
    withRetention(1);
    renderApp(<CardTile card={card({ column: "done", doneAt: Date.now() - HOUR })} onOpen={vi.fn()} />);
    const line = await screen.findByText(/Deleted in/);
    expect(line).toHaveAttribute("title", expect.stringMatching(/1 day without activity/));
    expect(line).toHaveAttribute("title", expect.stringMatching(/attachments/));
    // Opening a card is not activity on the server's clock — the tooltip must not let anyone think so.
    expect(line).toHaveAttribute("title", expect.stringMatching(/just opening it does not/));
  });

  it("past the deadline it says 'any moment now' (the hourly sweep has not reached it yet)", async () => {
    withRetention(1);
    renderApp(<CardTile card={card({ column: "done", doneAt: Date.now() - 30 * HOUR })} onOpen={vi.fn()} />);
    expect(await screen.findByText("Deleted any moment now")).toBeInTheDocument();
  });

  it("keeps counting while the board is open — minutes in the last hour", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    withRetention(1);
    // 61 minutes left.
    renderApp(<CardTile card={card({ column: "done", doneAt: Date.now() - 24 * HOUR + 61 * 60_000 })} onOpen={vi.fn()} />);
    expect(await screen.findByText("Deleted in 1 h")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    expect(screen.getByText("Deleted in 58 min")).toBeInTheDocument();
  });

  it("says nothing outside done — no other column is ever deleted", async () => {
    withRetention(1);
    renderApp(<CardTile card={card({ column: "working", doneAt: undefined, updatedAt: Date.now() })} onOpen={vi.fn()} />);
    // Let the features query settle before asserting an absence.
    await screen.findByRole("link", { name: "fix the totals" });
    await settle();
    expect(screen.queryByText(/Deleted/)).not.toBeInTheDocument();
  });

  it("says nothing while the retention is unknown — no countdown beats a wrong one", async () => {
    withRetention(undefined);
    renderApp(<CardTile card={card({ column: "done", doneAt: Date.now() - HOUR })} onOpen={vi.fn()} />);
    await settle();
    expect(screen.queryByText(/Deleted/)).not.toBeInTheDocument();
  });
});

describe("CardTile — espera por outro card", () => {
  const wait = { cardId: "c2", instruction: "faça o PR complementar", createdAt: 1, createdBy: "u1" };

  it("mostra quem o card aguarda e, no tooltip, o que ele fará depois", () => {
    renderApp(<CardTile card={card({ waitingFor: wait, waitTargetTitle: "Captura de falhas" })} onOpen={vi.fn()} />);
    const chip = screen.getByText("Waiting for Captura de falhas");
    expect(chip.closest("[title]")).toHaveAttribute("title", "When it finishes: faça o PR complementar");
  });

  it("sem acesso ao card esperado fala de outro card", () => {
    renderApp(<CardTile card={card({ waitingFor: wait })} onOpen={vi.fn()} />);
    expect(screen.getByText("Waiting for another card")).toBeInTheDocument();
  });

  it("card sem espera não ganha o selo", () => {
    renderApp(<CardTile card={card()} onOpen={vi.fn()} />);
    expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument();
  });
});

describe("CardTile — dependências removidas pela limpeza do card parado", () => {
  it("avisa no card que as dependências saíram e explica, no tooltip, que o código ficou", () => {
    const sleepingCard = card({ column: "waiting", openedAt: 1, hibernatedAt: 2, idleCleanup: "dependencies_removed" });
    renderApp(<CardTile card={sleepingCard} onOpen={vi.fn()} />);
    const notice = screen.getByText("Dependencies removed to free disk space");
    expect(notice.getAttribute("title")).toContain("The code, the branch and the conversation are still here");
  });

  it.each<{ label: string; overrides: Partial<BoardCard> }>([
    { label: "limpeza que só apagou temporários", overrides: { idleCleanup: "cleaned" } },
    { label: "limpeza ainda em andamento", overrides: { idleCleanup: "running" } },
    { label: "card que nunca foi limpo", overrides: {} },
  ])("$label não ganha o aviso", ({ overrides }) => {
    renderApp(<CardTile card={card({ column: "waiting", openedAt: 1, hibernatedAt: 2, ...overrides })} onOpen={vi.fn()} />);
    expect(screen.queryByText("Dependencies removed to free disk space")).not.toBeInTheDocument();
  });
});
