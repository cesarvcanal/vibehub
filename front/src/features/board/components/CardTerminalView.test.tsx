import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { RouterSearch } from "@/test/RouterSearch";
import { CardTerminalView } from "@/features/board/components/CardTerminalView";
import { renderApp, testQueryClient } from "@/test/render";
import { get, patch, post } from "@/lib/api";
import { cardsKey, type BoardCard, type BoardProject } from "@/features/board/api";
import { writeCardMode, type CardViewMode } from "@/features/board/lib/chat";
import { MOBILE_QUERY } from "@/lib/useIsMobile";
import { readQueue } from "@/features/board/lib/sdkQueue";
import { cardRateLimitsKey } from "@/features/board/components/PlanUsage";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    loading: vi.fn(() => "toast-id"),
    dismiss: vi.fn(),
  }),
}));

// xterm needs a real canvas and a WebSocket; the terminal itself has its own test file. Here we
// only care that it is mounted, and on which path.
vi.mock("@/features/board/components/XTerminal", () => ({
  XTerminal: ({ wsPath, reconnectKey }: { wsPath: string; reconnectKey?: string }) => (
    <div data-testid="xterm" data-ws={wsPath} data-reconnect={reconnectKey ?? ""} />
  ),
}));

// The chat owns a websocket of its own and has its own test file; here we only care that it is the
// thing on screen, and that the terminal is NOT (the whole point of switching is dropping that socket).
// It carries the REAL composer, because the composer is the one thing the two panes share — and
// what a half-written message survives is exactly the swap between them.
vi.mock("@/features/board/components/ChatView", async (importOriginal) => {
  const { TerminalComposer } = await import("@/features/board/components/TerminalComposer");
  return {
    // The rest of the module (LinkifiedText) stays real: the queue tray renders with it.
    ...(await importOriginal<typeof import("@/features/board/components/ChatView")>()),
    ChatView: ({ cardId, working, active, footer }: { cardId: string; working: boolean; active?: boolean; footer?: ReactNode }) => (
      <div data-testid="chat" data-card={cardId} data-working={String(working)}>
        {footer}
        <TerminalComposer cardId={cardId} active={active} onSend={() => undefined} />
      </div>
    ),
  };
});

vi.mock("@/features/board/components/VncPanel", () => ({
  VncPanel: ({ cardId }: { cardId: string }) => <div data-testid="vnc">{cardId}</div>,
}));

// The review panel has its own test file; here the only question is WHEN the card view mounts it.
vi.mock("@/features/board/components/ReviewPanel", () => ({
  ReviewPanel: ({ cardId, onClose }: { cardId: string; onClose: () => void }) => (
    <div data-testid="review-panel" data-card={cardId}>
      <button type="button" onClick={onClose}>close-review</button>
    </div>
  ),
}));

vi.mock("@/features/board/components/AnalysisPanel", () => ({
  AnalysisPanel: ({ cardId, cardState }: { cardId: string; cardState?: { kind: string } }) => (
    <div data-testid="analysis-panel" data-card={cardId} data-card-state={cardState?.kind} />
  ),
}));

// The native (SDK) chat also owns a websocket and has its own test file; here the only question is
// WHICH of the two chats got mounted — the bug was the legacy one flashing in on a beta card.
// The upload handler it was given is kept, so a test can attach an image the way its composer does.
const sdkChatUpload: { current?: (file: File) => Promise<string | null> } = {};
vi.mock("@/features/board/components/SdkChatView", () => ({
  SdkChatView: ({
    cardId,
    footer,
    accountNotice,
    onUploadImage,
    analysisCard,
  }: {
    cardId: string;
    footer?: ReactNode;
    accountNotice?: ReactNode;
    onUploadImage?: (file: File) => Promise<string | null>;
    analysisCard?: boolean;
  }) => {
    sdkChatUpload.current = onUploadImage;
    return (
      <div data-testid="sdk-chat" data-card={cardId} data-analysis-card={String(analysisCard === true)}>
        {accountNotice}
        {footer}
        <div data-testid="sdk-composer-stub" />
      </div>
    );
  },
}));

const mockGet = vi.mocked(get);
const mockPost = vi.mocked(post);
const mockPatch = vi.mocked(patch);

const project: BoardProject = {
  id: "p1",
  name: "billing",
  repoFullName: "acme/billing",
  baseBranch: "dev",
  position: 0,
  createdAt: 1,
};

function card(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "c1",
    projectId: "p1",
    title: "fix the totals",
    column: "working",
    position: 0,
    base: "dev",
    tmuxSession: "card-abcdef12",
    worktreeSlug: "fix-the-totals-abcd",
    createdAt: 1,
    ...overrides,
  };
}

function serve() {
  mockGet.mockImplementation((url: string) => {
    if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: "owner" } });
    if (url === "/setup/state") {
      return Promise.resolve({
        fresh: false,
        steps: { owner: true, runner: true, claude: true, github: true },
        runner: { running: true, exists: true, claudeInstalled: true, dockerReachable: true, container: "r" },
      });
    }
    if (url === "/accounts") {
      return Promise.resolve({
        accounts: [{ slug: "personal", name: "Personal", createdAt: 1 }],
        defaultLabel: "Main",
      });
    }
    if (url === "/transcribe") return Promise.resolve({ available: false, proofread: false, language: null });
    // Which chat the Chat tab mounts is this INSTALL flag now. Most suites here exercise the
    // classic panes, so the base fixture answers "off"; the native-chat suite overrides it.
    if (url === "/features") return Promise.resolve({ sdkChat: false });
    if (url === "/accounts/usage") {
      return Promise.resolve({
        bySlug: {
          default: {
            available: true,
            fiveHour: { utilization: 31, resetsAt: null },
            sevenDay: { utilization: 12, resetsAt: null },
            sevenDayOpus: { utilization: 74, resetsAt: null },
            fetchedAt: 1,
          },
          personal: { available: false, error: "no_credentials", fetchedAt: 1 },
        },
        fetchedAt: 1,
      });
    }
    // Nothing has answered yet: the route says so with nulls rather than inventing a model.
    if (url === "/cards/c1/session") {
      return Promise.resolve({ model: null, modelLabel: null, account: { slug: null, name: "" } });
    }
    // The outbox: empty, which is the normal state and renders nothing at all.
    if (/^\/cards\/[^/]+\/messages$/.test(url)) {
      return Promise.resolve({ pending: [], agent: "running" });
    }
    // No browser running on this card — the quiet state every other suite here assumes.
    if (/^\/cards\/[^/]+\/browser$/.test(url)) {
      return Promise.resolve({ live: false, busy: false, control: "agent", controlBy: null });
    }
    if (/^\/cards\/[^/]+\/definition-requests$/.test(url)) return Promise.resolve({ requests: [] });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

/** Serves the session route with a live reading, on top of the usual fixtures. */
function serveSession(info: {
  model?: string | null;
  modelLabel?: string | null;
  effort?: string | null;
  account?: { slug: string | null; name: string };
  situation?: string;
}) {
  const base = mockGet.getMockImplementation();
  mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
    if (url === "/cards/c1/session") {
      return Promise.resolve({
        model: info.model ?? null,
        modelLabel: info.modelLabel ?? null,
        effort: info.effort ?? null,
        account: info.account ?? { slug: null, name: "" },
        situation: info.situation ?? "waiting",
      });
    }
    return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
  });
}

/** Signs in a MEMBER instead of the owner, on top of the usual fixtures. */
function serveMember() {
  const base = mockGet.getMockImplementation();
  mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
    url === "/auth/me"
      ? Promise.resolve({ user: { id: "2", username: "ada", role: "member" } })
      : (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest),
  );
}

/** Serves the card-browser route with a live reading, on top of the usual fixtures. */
function serveBrowser(browser: { live: boolean; busy?: boolean; control?: "agent" | "human"; controlBy?: string | null }) {
  const base = mockGet.getMockImplementation();
  mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
    if (/^\/cards\/[^/]+\/browser$/.test(url)) {
      return Promise.resolve({
        live: browser.live,
        busy: browser.busy ?? false,
        control: browser.control ?? "agent",
        controlBy: browser.controlBy ?? null,
      });
    }
    return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
  });
}

function servePersonalWeeklyUsage() {
  const base = mockGet.getMockImplementation();
  mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
    url === "/cards/c1/usage"
      ? Promise.resolve({
          slug: "personal",
          usage: { available: true, sevenDay: { utilization: 57, resetsAt: null }, fetchedAt: 1 },
        })
      : (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest),
  );
}

/**
 * Renders the view with `seed` already in the board cache — i.e. arriving from the board.
 *
 * The pane is chosen EXPLICITLY (terminal by default here) rather than left to the app's own
 * default: a card now opens in chat, and most of what this file asserts is about the terminal.
 * Tests that are about the default say so by passing the mode themselves, or by writing none.
 */
function renderWithCache(
  seed: BoardCard[],
  client: QueryClient = testQueryClient(),
  mode: CardViewMode | null = "terminal",
) {
  client.setQueryData(cardsKey(project.id), seed);
  if (mode) writeCardMode("c1", mode);
  return renderApp(
    <CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />,
    { queryClient: client },
  );
}

describe("CardTerminalView — instant open", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
  });

  it("attaches immediately for a card that has been opened before — and asks the runner for NOTHING", async () => {
    // The open call runs a provisioning script that is serialized per project. A card that is
    // already open and live needs none of it: the websocket attaches on its own, and firing the
    // call anyway is what puts the card that DOES need provisioning behind a queue.
    mockPost.mockImplementation(() => new Promise(() => {}));

    renderWithCache([card({ openedAt: 10 })]);

    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalledWith("/cards/c1/open");
  });

  it("still opens a card whose session was killed — paused, hibernated, or back in the backlog", async () => {
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });

    const paused = renderWithCache([card({ openedAt: 10, pausedAt: 20, column: "paused" })]);
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/open"));
    paused.unmount();

    mockPost.mockClear();
    const hibernated = renderWithCache([card({ openedAt: 10, hibernatedAt: 30 })]);
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/open"));
    hibernated.unmount();

    mockPost.mockClear();
    renderWithCache([card({ openedAt: 10, column: "backlog" })]);
    // Opening a backlog card is what moves it to `waiting`; that is a change, so it is asked for.
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/open"));
  });

  it("attaches immediately for a card that was pre-provisioned but never opened", async () => {
    mockPost.mockImplementation(() => new Promise(() => {}));
    renderWithCache([card({ preparedAt: 20, openedAt: undefined })]);
    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
  });

  it("waits for the open on a card that has never been opened, and says why it may be slow", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    mockPost.mockImplementation(() => new Promise((resolve) => (resolveOpen = resolve)));

    renderWithCache([card({ column: "backlog" })]);

    expect(await screen.findByText(/Preparing the worktree and session/i)).toBeInTheDocument();
    expect(screen.getByText(/clones the whole repository/i)).toBeInTheDocument();
    expect(screen.queryByTestId("xterm")).not.toBeInTheDocument();

    resolveOpen({ card: card({ openedAt: 99 }) });
    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
  });

  it("offers a retry when the first open fails", async () => {
    mockPost.mockRejectedValue(
      Object.assign(new Error("boom"), { response: { status: 502, data: { error: "runner unreachable" } } }),
    );
    renderWithCache([card({ column: "backlog" })]);
    expect(await screen.findByText("runner unreachable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
  });

  it("reads the card from the server on a deep link, then attaches", async () => {
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    mockGet.mockImplementation((url: string) => {
      if (url === "/cards/c1") return Promise.resolve({ card: card({ openedAt: 10 }) });
      if (url === "/accounts") return Promise.resolve({ accounts: [], defaultLabel: "" });
      if (url === "/features") return Promise.resolve({ sdkChat: false });
      if (url === "/transcribe") return Promise.resolve({ available: false, proofread: false, language: null });
      if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: "owner" } });
      if (url === "/setup/state") return Promise.reject(new Error("not needed"));
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });

    // No cache seed at all: this is a refresh or a pasted link. The pane is named because what is
    // being asserted is the ATTACH, not which of the two views the card opens in.
    writeCardMode("c1", "terminal");
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);
    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
    localStorage.clear();
  });
});

describe("CardTerminalView — which chat the Chat tab mounts (the INSTALL flag, not the card)", () => {
  beforeEach(() => {
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });
  afterEach(() => localStorage.clear());

  /** The base fixture answers `/features` with off; this suite is about the flag being ON. */
  function serveFeaturesOn() {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
      if (url === "/features") return Promise.resolve({ sdkChat: true });
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });
  }

  it("no chat NATIVO não existe 'Claude parou': o painel do tmux não é com quem se está falando", async () => {
    // Production, 2026-10-02: the native chat's claude is a child of the BACK, not of the tmux pane — the
    // server's probe reads the bare `bash` under it as "Claude saiu" and the warning hung over
    // a conversation that was answering normally. Here it is not drawn: the next
    // message spawns a driver and resumes the same conversation; there is no silent terminal to warn about.
    serveFeaturesOn();
    serveSession({ situation: "stopped" });
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");
    expect(await screen.findByTestId("sdk-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("claude-stopped-banner")).toBeNull();
  });

  it("o rascunho do pedido de definição do card aparece junto ao campo de mensagem, com enviar e descartar", async () => {
    serveFeaturesOn();
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
      if (url === "/cards/c1/definition-requests") {
        return Promise.resolve({
          requests: [{
            id: "r1", projectId: project.id, cardId: "c1", kind: "definition", question: "Round the total up or down?",
            options: ["Round down", "Round up"], recommendedOption: "Round down", blocks: "The checkout total", blocksWorkNow: false, state: "draft", createdAt: 1,
          }],
        });
      }
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");

    const draft = await within(await screen.findByTestId("sdk-chat")).findByRole("group", { name: "Round the total up or down?" });
    expect(within(draft).getByRole("button", { name: "Send to who decides" })).toBeInTheDocument();
    expect(within(draft).getByRole("button", { name: "Discard" })).toBeInTheDocument();
    expect(draft.compareDocumentPosition(screen.getByTestId("sdk-composer-stub")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // Production, 2026-11-10: a message pasted during the "Preparando…" of a freshly created card went to
  // the SERVER's outbox, which typed it into the tmux Claude — another session, which the native chat does not
  // show. When the card opened, it was gone. In the native chat it waits in the CHAT's queue.
  it("no chat nativo, a mensagem escrita durante o 'Preparando…' espera na fila do chat, não no outbox do tmux", async () => {
    serveFeaturesOn();
    let resolveOpen: (value: unknown) => void = () => {};
    mockPost.mockImplementation(() => new Promise((resolve) => (resolveOpen = resolve)));
    renderWithCache([card({ column: "backlog" })], testQueryClient(), "chat");
    await screen.findByText(/Preparing the worktree and session/i);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/features"));

    const box = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    await userEvent.type(box, "comece pelo schema{Enter}");

    expect(await screen.findByTestId("sdk-queue")).toHaveTextContent(/comece pelo schema/);
    expect(mockPost).not.toHaveBeenCalledWith("/cards/c1/messages", expect.anything());
    expect(readQueue("c1").map((m) => [m.text, m.from?.name])).toEqual([["comece pelo schema", "operator"]]);

    // The X still removes it from the queue before the chat opens.
    await userEvent.click(screen.getByTestId("sdk-queued-remove"));
    expect(screen.queryByTestId("sdk-queue")).toBeNull();
    expect(readQueue("c1")).toEqual([]);

    await userEvent.type(box, "segunda{Enter}");
    resolveOpen({ card: card({ openedAt: 99 }) });
    // The native chat takes over and finds the message in its queue — it is the one that delivers it.
    expect(await screen.findByTestId("sdk-chat")).toBeInTheDocument();
    expect(readQueue("c1").map((m) => m.text)).toEqual(["segunda"]);
  });

  it("card numa conta reserva cuja original renovou: o Voltar devolve o card à conta original", async () => {
    serveFeaturesOn();
    const loan = { originalCardAccountSlug: "albert", originalEffectiveAccount: "albert", renewsAt: 1, exhausted: [] };
    mockPost.mockImplementation((url: string) => (url === "/cards/c1/account-return"
      ? Promise.resolve({ card: card({ openedAt: 10, accountSlug: "albert" }), session: "restarted" })
      : Promise.resolve({ card: card({ openedAt: 10, accountSlug: "cesar", accountLoan: loan }) })));
    renderWithCache([card({ openedAt: 10, accountSlug: "cesar", accountLoan: loan })], testQueryClient(), "chat");

    await userEvent.click(await screen.findByRole("button", { name: "Back to albert" }));

    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/account-return"));
    await waitFor(() => expect(screen.queryByTestId("account-loan-notice")).toBeNull());
  });

  it("aberto por link direto, o Voltar também tira o aviso: vale o card devolvido, não o da abertura", async () => {
    serveFeaturesOn();
    const loan = { originalCardAccountSlug: "albert", originalEffectiveAccount: "albert", renewsAt: 1, exhausted: [] };
    const base = mockGet.getMockImplementation() as (url: string) => Promise<unknown>;
    mockGet.mockImplementation((url: string) => (url === "/cards/c1"
      ? Promise.resolve({ card: card({ accountSlug: "cesar", accountLoan: loan }) })
      : base(url)));
    mockPost.mockImplementation((url: string) => (url === "/cards/c1/account-return"
      ? Promise.resolve({ card: card({ openedAt: 10, accountSlug: "albert" }), session: "restarted" })
      : Promise.resolve({ card: card({ openedAt: 10, accountSlug: "cesar", accountLoan: loan }) })));
    writeCardMode("c1", "chat");
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Back to albert" }));

    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/account-return"));
    await waitFor(() => expect(screen.queryByTestId("account-loan-notice")).toBeNull());
  });

  it("card sem empréstimo de conta não mostra o aviso", async () => {
    serveFeaturesOn();
    renderWithCache([card({ openedAt: 10, accountSlug: "cesar" })], testQueryClient(), "chat");

    expect(await screen.findByTestId("sdk-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("account-loan-notice")).toBeNull();
  });

  it("…mas na aba Terminal, onde se digita NO painel, o aviso continua", async () => {
    serveFeaturesOn();
    serveSession({ situation: "stopped" });
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "terminal");
    expect(await screen.findByTestId("claude-stopped-banner")).toBeInTheDocument();
  });

  it("an image attached in the native chat says nothing while it goes up — the chip's spinner is the whole story", async () => {
    // Production, 2026-10-31: "Uploading image…" stayed at the top of the screen along with the chip's spinner, and
    // both spun forever. The composer already draws the wait over the thumbnail; the toast belongs to the
    // raw terminal, where there is no thumbnail at all.
    serveFeaturesOn();
    vi.mocked(toast.loading).mockClear();
    mockPost.mockImplementation((url: string) =>
      url === "/cards/c1/upload"
        ? Promise.resolve({ path: "/work/.uploads/c1/1-a.png" })
        : Promise.resolve({ card: card({ openedAt: 10 }) }),
    );
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");
    await screen.findByTestId("sdk-chat");
    const upload = sdkChatUpload.current;
    expect(upload).toBeTypeOf("function");
    const path = await upload?.(new File(["x"], "a.png", { type: "image/png" }));
    expect(path).toBe("/work/.uploads/c1/1-a.png");
    expect(toast.loading).not.toHaveBeenCalled();
  });

  it("an upload whose connection died says SO, in the person's language — not a raw English error", async () => {
    serveFeaturesOn();
    vi.mocked(toast.error).mockClear();
    const { UploadStalledError } = await import("@/features/board/lib/uploadWatchdog");
    mockPost.mockImplementation((url: string) =>
      url === "/cards/c1/upload"
        ? Promise.reject(new UploadStalledError())
        : Promise.resolve({ card: card({ openedAt: 10 }) }),
    );
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");
    await screen.findByTestId("sdk-chat");
    const path = await sdkChatUpload.current?.(new File(["x"], "a.png", { type: "image/png" }));
    expect(path).toBeNull(); // the chip turns into an error with Retry
    expect(mockPost.mock.calls.filter(([url]) => url === "/cards/c1/upload")).toHaveLength(2); // tried again once
    expect(toast.error).toHaveBeenCalledWith("The connection dropped while sending the file. Tap Retry on it.");
  });

  it("with the install flag on, ANY card opens the Chat tab in the NATIVE chat — no per-card opt-in", async () => {
    serveFeaturesOn();
    // A card that never set `sdkChat` (a TUI-only card): the native chat mounts anyway; its replay
    // path (the manager's transcript merge, #43/#51) is what brings the TUI history along.
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");
    expect(await screen.findByTestId("sdk-chat")).toBeInTheDocument();
    expect(screen.queryByTestId("chat")).toBeNull();
  });

  it("WAITS for the install flag before choosing a chat — the legacy view never flashes in", async () => {
    // Regression (from the per-card era): while the answer was unknown the LEGACY chat mounted
    // first — "reabri o card e o modo nativo sumiu" — then swapped, losing whatever the person had
    // started doing in the wrong view.
    let resolveFeatures: (value: unknown) => void = () => undefined;
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
      if (url === "/features") return new Promise((r) => { resolveFeatures = r; });
      return (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    });

    writeCardMode("c1", "chat");
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "chat");

    // While the flag is unknown: NEITHER chat is mounted (a spinner is what shows).
    expect(await screen.findByTestId("chat-mode-deciding")).toBeInTheDocument();
    expect(screen.queryByTestId("chat")).toBeNull();
    expect(screen.queryByTestId("sdk-chat")).toBeNull();

    resolveFeatures({ sdkChat: true });
    expect(await screen.findByTestId("sdk-chat")).toBeInTheDocument();
    // the legacy chat was NEVER mounted along the way
    expect(screen.queryByTestId("chat")).toBeNull();
  });

  it("with the install flag OFF, every card lands in the legacy chat — even one that once opted in", async () => {
    // The vestigial per-card field must not resurrect the native chat when the global switch is off.
    renderWithCache([card({ openedAt: 10, sdkChat: true })], testQueryClient(), "chat");
    expect(await screen.findByTestId("chat")).toBeInTheDocument();
    expect(screen.queryByTestId("sdk-chat")).toBeNull();
  });
});

describe("CardTerminalView — behind another card", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    // This suite is about the TERMINAL pane surviving behind another card.
    writeCardMode("c1", "terminal");
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    document.documentElement.classList.remove("card-view-locked");
    localStorage.clear();
  });

  it.each([
    { scene: "o card na tela, apagado, volta ao board do projeto e sai do deck", active: true, leavesCard: true },
    {
      scene: "um card escondido atrás de outro, apagado, só sai do deck sem tirar ninguém do card que está na tela",
      active: false,
      leavesCard: false,
    },
  ])("$scene", async ({ active, leavesCard }) => {
    const onBack = vi.fn();
    const onClose = vi.fn();
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    renderApp(
      <CardTerminalView project={project} cardId="c1" active={active} onBack={onBack} onClose={onClose} />,
      { queryClient: client },
    );
    await screen.findByTestId("xterm");
    expect(onClose).not.toHaveBeenCalled();

    client.setQueryData(cardsKey(project.id), []);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onBack).toHaveBeenCalledTimes(leavesCard ? 1 : 0);
  });

  it("keeps its terminal attached but leaves the tab title to the card on screen", async () => {
    // A pane in the deck is a live session, not a live screen: the socket stays, everything that
    // reaches out of the component does not.
    document.title = "billing · vibehub";
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    renderApp(
      <CardTerminalView project={project} cardId="c1" active={false} onBack={vi.fn()} />,
      { queryClient: client },
    );

    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
    expect(document.title).toBe("billing · vibehub");
  });

  it("stops polling the session it is not showing", async () => {
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    renderApp(
      <CardTerminalView project={project} cardId="c1" active={false} onBack={vi.fn()} />,
      { queryClient: client },
    );

    await screen.findByTestId("xterm");
    // The pills those routes feed are in a bar nobody can see.
    expect(mockGet).not.toHaveBeenCalledWith("/cards/c1/session");
    expect(mockGet).not.toHaveBeenCalledWith("/accounts/usage");
  });

  it("does not lock the phone's page scroll — the visible card owns that", async () => {
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    renderApp(
      <CardTerminalView project={project} cardId="c1" active={false} onBack={vi.fn()} />,
      { queryClient: client },
    );

    await screen.findByTestId("xterm");
    expect(document.documentElement.classList.contains("card-view-locked")).toBe(false);
  });
});

describe("CardTerminalView — composing a message", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
  });

  it("hands Enter to the card's OUTBOX rather than typing it into the socket", async () => {
    mockPost.mockResolvedValue({ delivered: true, pending: [], agent: "running" });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");

    await userEvent.type(screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement, "run the tests{Enter}");

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/cards/c1/messages", { text: "run the tests" }),
    );
  });

  it("shows what could not be delivered, with the reason", async () => {
    mockPost.mockResolvedValue({
      delivered: false,
      pending: [{ id: "m1", text: "run the tests", createdAt: 1, attempts: 0 }],
      agent: "shell",
    });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");

    await userEvent.type(screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement, "run the tests{Enter}");

    // The message left the field and is visibly waiting instead of having vanished into a shell.
    expect(await screen.findByTestId("card-outbox")).toHaveTextContent(/run the tests/);
  });

  it("lets you write while the card is still being prepared — it queues", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    mockPost.mockImplementation((url: string) => {
      if (url === "/cards/c1/messages") {
        return Promise.resolve({
          delivered: false,
          pending: [{ id: "m1", text: "start with the schema", createdAt: 1, attempts: 0 }],
          agent: "none",
        });
      }
      return new Promise((resolve) => (resolveOpen = resolve));
    });

    renderWithCache([card({ column: "backlog" })]);
    await screen.findByText(/Preparing the worktree and session/i);

    const box = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    await userEvent.type(box, "start with the schema{Enter}");

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/cards/c1/messages", { text: "start with the schema" }),
    );
    expect(await screen.findByTestId("card-outbox")).toHaveTextContent(/start with the schema/);
    resolveOpen({ card: card({ openedAt: 10 }) });
  });

  // Production, 2026-10-08: typing during the "Preparando…", the card becomes ready, the field is swapped
  // for the real pane's and the caret jumped to the START of the draft — the rest of the sentence went in
  // before what was already written.
  it("a message half-typed while the card prepares keeps the caret at its END when the card opens", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    mockPost.mockImplementation(() => new Promise((resolve) => (resolveOpen = resolve)));

    renderWithCache([card({ column: "backlog" })]);
    await screen.findByText(/Preparing the worktree and session/i);
    const before = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    await userEvent.type(before, "comece pelo schema");

    resolveOpen({ card: card({ openedAt: 99 }) });
    await screen.findByTestId("xterm");

    const box = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    expect(box).not.toBe(before); // a NEW field, with the draft restored
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box).toHaveValue("comece pelo schema");
    expect(box.selectionStart).toBe("comece pelo schema".length);
  });

  // The first message goes out during the "Preparando…", the person is already on the next one, and the card opens
  // BEFORE the outbox answers: the pane's field is born from the draft, which still holds both.
  it("a message sent while the card prepares, accepted after it opened, leaves only the NEXT one in the field", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    const messages: ((value: unknown) => void)[] = [];
    mockPost.mockImplementation((url: string) =>
      url === "/cards/c1/messages"
        ? new Promise((resolve) => messages.push(resolve))
        : new Promise((resolve) => (resolveOpen = resolve)),
    );

    renderWithCache([card({ column: "backlog" })]);
    await screen.findByText(/Preparing the worktree and session/i);
    const before = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    await userEvent.type(before, "schema{Enter}");
    await userEvent.type(before, " testes");

    resolveOpen({ card: card({ openedAt: 99 }) });
    await screen.findByTestId("xterm");
    const box = screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    expect(box).not.toBe(before);
    expect(box).toHaveValue("schema testes");

    // Enter in the new field does not resend what is still on its way.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(messages).toHaveLength(1);

    messages[0]?.({ pending: [], agent: "none" });
    await waitFor(() => expect(box).toHaveValue("testes"));
  });

  it("the COMPOSER takes the keyboard when the card opens, not the terminal", async () => {
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    const box = screen.getByTestId("terminal-composer").querySelector("textarea");
    await waitFor(() => expect(document.activeElement).toBe(box));
  });
});

describe("CardTerminalView — the card bar", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("shows the title, the project and the status dot", async () => {
    mockPost.mockResolvedValue({ card: card({ openedAt: 10, status: "working" }) });
    renderWithCache([card({ openedAt: 10, status: "working" })]);
    expect(await screen.findByRole("heading", { name: "fix the totals" })).toBeInTheDocument();
    expect(screen.getByText("· billing")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Working" })).toBeInTheDocument();
  });

  it("renames the card inline", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, title: "new title" }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    await user.click(await screen.findByRole("heading", { name: "fix the totals" }));
    const input = await screen.findByLabelText("Card title");
    await user.clear(input);
    await user.type(input, "new title{Enter}");

    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { title: "new title" }));
  });

  it("abandons a rename on Escape", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await user.click(await screen.findByRole("heading", { name: "fix the totals" }));
    await user.type(await screen.findByLabelText("Card title"), "junk{Escape}");
    expect(mockPatch).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "fix the totals" })).toBeInTheDocument();
  });

  it("pauses, which ends the session and returns to the board", async () => {
    const onBack = vi.fn();
    const user = userEvent.setup();
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={onBack} />, {
      queryClient: client,
    });

    await user.click(await screen.findByRole("button", { name: /pause/i }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/pause"));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
  });

  it("finishing is a manual move to done", async () => {
    mockPatch.mockResolvedValue({ card: card({ column: "done" }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await user.click(await screen.findByRole("button", { name: /^done$/i }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { column: "done", position: 0 }),
    );
  });

  it("hides pause and restart on a card with no live session", async () => {
    const prepared = card({ column: "backlog", openedAt: undefined, preparedAt: 5 });
    mockPost.mockResolvedValue({ card: prepared });
    renderWithCache([prepared]);
    await screen.findByTestId("xterm");
    expect(screen.queryByRole("button", { name: /pause/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /restart/i })).not.toBeInTheDocument();
  });

  it("shows a 'Claude parou' banner with Restart when the agent has exited (situation=stopped)", async () => {
    // J: Claude exited to a bare shell. Without this the card is a mute terminal that queues what
    // you type; the banner names it and offers the restart.
    serveSession({ situation: "stopped" });
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    const banner = await screen.findByTestId("claude-stopped-banner");
    expect(banner).toHaveTextContent(/claude stopped/i);

    await user.click(within(banner).getByRole("button", { name: /restart/i }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith("/cards/c1/restart"));
  });

  it("shows NO 'Claude parou' banner while the agent is alive (situation=waiting)", async () => {
    serveSession({ situation: "waiting" });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByTestId("claude-stopped-banner")).not.toBeInTheDocument();
  });

  /** Opens one of the two bar menus and hands back its items. */
  async function openMenu(user: ReturnType<typeof userEvent.setup>, label: string) {
    await user.click(await screen.findByLabelText(label));
    return within(await screen.findByRole("menu")).getAllByRole("menuitemcheckbox");
  }

  // Every checkable row, in order: an extra model row (a session id no row matched) breaks this.
  const MENU_ROWS = ["Fable", "Opus", "Sonnet", "Haiku", "Low", "Medium", "High", "Extra high", "Max"];

  it("switching the model reconnects the terminal on the same conversation", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, model: "sonnet" }), session: "restarted" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    const before = (await screen.findByTestId("xterm")).getAttribute("data-reconnect");
    await openMenu(user, "Model");
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Sonnet" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { model: "sonnet" }));
    await waitFor(() =>
      expect(screen.getByTestId("xterm").getAttribute("data-reconnect")).not.toBe(before),
    );
  });

  it("an intelligence switch made elsewhere reattaches at once — the server restarted the session", async () => {
    const client = testQueryClient();
    renderWithCache([card({ openedAt: 10 })], client);

    const before = (await screen.findByTestId("xterm")).getAttribute("data-reconnect");
    // another tab, or a member with a work share, picked a level: the board mirror brings it here
    act(() => client.setQueryData(cardsKey(project.id), [card({ openedAt: 10, effort: "max" })]));
    await waitFor(() =>
      expect(screen.getByTestId("xterm").getAttribute("data-reconnect")).not.toBe(before),
    );
  });

  it("the model menu is the FIXED list — the trigger is what names the model in use", async () => {
    serveSession({ model: "claude-opus-5", modelLabel: "Opus" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, model: undefined })]);

    // The pill answers "what am I talking to".
    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Opus"));

    const items = await openMenu(user, "Model");
    expect(items.map((i) => i.textContent)).toEqual(MENU_ROWS);
    // "Default model" was the one answer nobody wants: the question is which model is answering.
    expect(screen.queryByRole("menuitem", { name: "Default model" })).not.toBeInTheDocument();
    // The check marks the model IN USE, even though the card pins none…
    expect(screen.getByRole("menuitemcheckbox", { name: "Opus" })).toHaveAttribute("aria-checked", "true");
    // …and clearing the pin is an ACTION, so it carries no competing check.
    expect(screen.getByRole("menuitem", { name: "Use account default" })).toBeInTheDocument();
  });

  it("names a model the whitelist has never heard of from the server's own label", async () => {
    serveSession({ model: "claude-experimental-9", modelLabel: "Experimental" });
    renderWithCache([card({ openedAt: 10 })]);
    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Experimental"));
  });

  it("assumes Opus, the card default, until the first reply, and says so in the title", async () => {
    // It used to assume Fable and flip to Opus only once the first reply landed.
    renderWithCache([card({ openedAt: 10 })]);

    const pill = await screen.findByLabelText("Model");
    expect(pill).toHaveTextContent("Opus");
    expect(pill).toHaveAttribute("title", "The card's default until the first reply");
  });

  it("the SESSION wins over the card's pin — the bar is about the conversation on screen", async () => {
    // The bug: the card pinned Opus, so the bar said Opus, while every reply came from Fable. A pin
    // only reaches Claude when the process starts; the server weighs the two and answers with the
    // one that is actually talking.
    serveSession({ model: "claude-fable-5", modelLabel: "Fable" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, model: "claude-opus-5" })]);

    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Fable"));
    await openMenu(user, "Model");
    expect(screen.getByRole("menuitemcheckbox", { name: "Fable" })).toHaveAttribute("aria-checked", "true");
  });

  it("an alias or a dated id ticks the row it belongs to instead of growing a second one", async () => {
    // The transcript names a dated id, which matches no row exactly: the menu used to show
    // Fable/Opus/Sonnet/Haiku AND a second, checked "Opus 5.5" underneath.
    serveSession({ model: "claude-opus-5-5-20261001", modelLabel: "Opus 5.5" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Opus 5.5"));
    const items = await openMenu(user, "Model");
    expect(items.map((i) => i.textContent)).toEqual(MENU_ROWS);
    expect(screen.getByRole("menuitemcheckbox", { name: "Opus" })).toHaveAttribute("aria-checked", "true");
  });

  it("a switch the server could not apply yet says so instead of promising the conversation continues", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, model: "opus" }), session: "pending" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    await openMenu(user, "Model");
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Opus" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/takes effect the moment Claude finishes/i)),
    );
  });

  it("the pill names the VERSION the session runs on, and the card's intelligence next to it", async () => {
    serveSession({ model: "claude-opus-5-5", modelLabel: "Opus 5.5" });
    renderWithCache([card({ openedAt: 10, model: "opus", effort: "high" })]);
    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Opus 5.5 · High"));
  });

  it("the same menu picks the intelligence: the level is PATCHed and the session restarts on it", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, effort: "max" }), session: "restarted" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    const before = (await screen.findByTestId("xterm")).getAttribute("data-reconnect");
    const items = await openMenu(user, "Model");
    // The model rows come first; the five levels follow, in order of strength.
    expect(items.map((i) => i.textContent)).toEqual(["Fable", "Opus", "Sonnet", "Haiku", "Low", "Medium", "High", "Extra high", "Max"]);
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Max" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { effort: "max" }));
    await waitFor(() => expect(screen.getByTestId("xterm").getAttribute("data-reconnect")).not.toBe(before));
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Max/));
  });

  it("a level the native chat took LIVE says so, keeps the terminal attached, and the pill shows it at once", async () => {
    // Production, 2026-10-27: Médio → Alto with the turn running read "vale assim que o Claude terminar"
    // and the pill went on saying Médio. Now the driver applies it in place, and the bar follows the click.
    serveSession({ model: "claude-opus-5-5", modelLabel: "Opus 5.5", effort: "medium" });
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, effort: "high" }), session: "live" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, effort: "medium" })]);

    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Opus 5.5 · Medium"));
    const before = screen.getByTestId("xterm").getAttribute("data-reconnect");
    await openMenu(user, "Model");
    // The next reading has not landed yet (a slow runner): the pill must not wait for it.
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/cards/c1/session" ? new Promise(() => {}) : (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    await user.click(screen.getByRole("menuitemcheckbox", { name: "High" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { effort: "high" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/High — in effect now, Claude goes on from where it was/)),
    );
    expect(screen.getByLabelText("Model")).toHaveTextContent("Opus 5.5 · High");
    // Nothing was restarted, so there is no restart nonce: only the pin itself is in the key.
    expect(screen.getByTestId("xterm").getAttribute("data-reconnect")).toBe(before!.replace(":medium", ":high"));
  });

  it("an UNPINNED card still ticks the level its session runs on — read from the transcript", async () => {
    serveSession({ model: "claude-opus-5-5", modelLabel: "Opus 5.5", effort: "medium" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, effort: undefined })]);

    await waitFor(() => expect(screen.getByLabelText("Model")).toHaveTextContent("Opus 5.5 · Medium"));
    await openMenu(user, "Model");
    expect(screen.getByRole("menuitemcheckbox", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Max" })).toHaveAttribute("aria-checked", "false");
  });

  it("the pinned level is ticked, and clearing it is an action that sends null", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10 }), session: "restarted" });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, effort: "low" })]);

    await openMenu(user, "Model");
    expect(screen.getByRole("menuitemcheckbox", { name: "Low" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "High" })).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByRole("menuitem", { name: "Use account default intelligence" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { effort: null }));
  });

  it("names the account in USE on the pill, with no (default) or (inherited) suffix", async () => {
    serveSession({ account: { slug: null, name: "Main" } });
    renderWithCache([card({ openedAt: 10 })]);

    const pill = await screen.findByLabelText("Claude account");
    await waitFor(() => expect(pill).toHaveTextContent("Main"));
    expect(pill.textContent).not.toMatch(/\(default\)/);
    expect(pill.textContent).not.toMatch(/inherited/i);
  });

  it("a member sees the account in use as a read-only pill, next to the plan meter", async () => {
    serveSession({ account: { slug: null, name: "Main" } });
    serveMember();
    renderWithCache([card({ openedAt: 10 })]);

    const pill = await screen.findByTestId("card-account-readonly");
    await waitFor(() => expect(pill).toHaveTextContent("Main"));
    expect(pill.tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: "Claude account" })).toBeNull();
    expect(screen.getByTestId("plan-meter")).toBeInTheDocument();
  });

  it("the account menu is one EXPLICIT row per account, the built-in profile first", async () => {
    serveSession({ account: { slug: null, name: "Main" } });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    const items = await openMenu(user, "Claude account");
    // Two accounts, two rows, each named for itself — never for whatever is in use right now.
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Main");
    expect(items[1]).toHaveTextContent("Personal");
    expect(items[0]).toHaveAttribute("aria-checked", "true");
  });

  it("keeps both labels distinct after switching account — the menu never renames itself", async () => {
    // The bug this pins: the first row used to be labelled with the account IN USE, so switching to
    // "Personal" made the menu show "Personal" twice, and switching back flipped the labels again.
    serveSession({ account: { slug: "personal", name: "Personal" } });
    mockPost.mockResolvedValue({ card: card({ openedAt: 10, accountSlug: "personal" }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })]);

    await waitFor(() => expect(screen.getByLabelText("Claude account")).toHaveTextContent("Personal"));
    const items = await openMenu(user, "Claude account");
    expect(items[0]).toHaveTextContent("Main");
    expect(items[1]).toHaveTextContent("Personal");
    expect(items[1]).toHaveAttribute("aria-checked", "true");
  });

  it("lists the install's OWN names: the default profile's label, then each account", async () => {
    // The exact bug the owner hit: with the built-in profile signed in as owner@example.com and
    // one account "tech", the first row was labelled with whatever was in use — so he saw
    // "tech / ✓ tech", and picking one renamed the other.
    mockGet.mockImplementation((url: string) => {
      if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: "owner" } });
      if (url === "/accounts") {
        return Promise.resolve({
          accounts: [{ slug: "tech", name: "tech", createdAt: 1 }],
          defaultLabel: "owner@example.com",
        });
      }
      if (url === "/cards/c1/session") {
        return Promise.resolve({ model: null, modelLabel: null, account: { slug: "tech", name: "tech" } });
      }
      if (url === "/transcribe") return Promise.resolve({ available: false, proofread: false, language: null });
      return Promise.resolve({});
    });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    const items = await openMenu(user, "Claude account");
    expect(items.map((i) => i.textContent)).toEqual(["owner@example.com", "tech"]);
    // The check follows the account the SESSION is signed in to, not the card's (absent) pin.
    expect(items[1]).toHaveAttribute("aria-checked", "true");
    expect(items[0]).toHaveAttribute("aria-checked", "false");
  });

  it("falls back to the profile's own slug when the session says nothing and nobody renamed it", async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === "/auth/me") return Promise.resolve({ user: { id: "1", username: "operator", role: "owner" } });
      // "" is what the server sends for "never named" — an empty pill would be worse than a slug.
      if (url === "/accounts") return Promise.resolve({ accounts: [], defaultLabel: "" });
      if (url === "/transcribe") return Promise.resolve({ available: false, proofread: false, language: null });
      return Promise.resolve({});
    });
    renderWithCache([card({ openedAt: 10 })]);
    expect(await screen.findByLabelText("Claude account")).toHaveTextContent("default");
  });

  it("choosing the built-in profile clears the card's pin", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10 }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })]);

    await openMenu(user, "Claude account");
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Main/ }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { accountSlug: null }));
  });

  it("choosing a named account pins it", async () => {
    mockPatch.mockResolvedValue({ card: card({ openedAt: 10, accountSlug: "personal" }) });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);

    await openMenu(user, "Claude account");
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Personal/ }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { accountSlug: "personal" }));
  });

  it("trocar de conta troca o medidor semanal na hora: nem a leitura nem o aviso ao vivo da conta anterior ficam", async () => {
    const weeklyOf = { personal: 57, default: 3 } as const;
    const pinned: { slug: "personal" | "default" } = { slug: "personal" };
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/cards/c1/usage"
        ? Promise.resolve({
            slug: pinned.slug,
            usage: { available: true, sevenDay: { utilization: weeklyOf[pinned.slug], resetsAt: null }, fetchedAt: 1 },
          })
        : (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    mockPatch.mockImplementation(() => {
      pinned.slug = "default";
      return Promise.resolve({ card: card({ openedAt: 10 }), session: "restarted" });
    });
    const client = testQueryClient();
    client.setQueryData(cardRateLimitsKey("c1"), {
      seven_day: { status: "allowed", window: "seven_day", utilization: 57, resetsAt: Date.now() + 3 * 86_400_000 },
    });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })], client);
    expect(await screen.findByTestId("plan-meter-value")).toHaveTextContent("57%");

    await openMenu(user, "Claude account");
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Main/ }));

    await waitFor(() => expect(screen.getByTestId("plan-meter-value")).toHaveTextContent("3%"));
  });

  it("no clique, mostra a leitura da conta nova assim que ela é escolhida, sem esperar o PATCH que reinicia a sessão", async () => {
    servePersonalWeeklyUsage();
    mockPatch.mockImplementation(() => new Promise(() => {}));
    const client = testQueryClient();
    client.setQueryData(cardRateLimitsKey("c1"), {
      seven_day: { status: "allowed", window: "seven_day", utilization: 57, resetsAt: Date.now() + 3 * 86_400_000 },
    });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })], client);
    expect(await screen.findByTestId("plan-meter-value")).toHaveTextContent("57%");

    await openMenu(user, "Claude account");
    await waitFor(() => expect(screen.getByRole("menuitemcheckbox", { name: /Main/ })).toHaveTextContent("31%"));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Main/ }));

    await waitFor(() => expect(screen.getByTestId("plan-meter-value")).toHaveTextContent("12%"));
    expect(mockPatch).toHaveBeenCalledWith("/cards/c1", { accountSlug: null });
  });

  it("no clique, se a troca falha, o medidor volta a ler a conta que o card ainda usa", async () => {
    servePersonalWeeklyUsage();
    mockPatch.mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })], testQueryClient());
    expect(await screen.findByTestId("plan-meter-value")).toHaveTextContent("57%");

    await openMenu(user, "Claude account");
    await waitFor(() => expect(screen.getByRole("menuitemcheckbox", { name: /Main/ })).toHaveTextContent("31%"));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /Main/ }));

    await waitFor(() => expect(mockPatch).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("plan-meter-value")).toHaveTextContent("57%"));
  });
});

describe("CardTerminalView — the account pill knows how much plan is left", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("appends the 5-hour utilization of the account IN USE", async () => {
    serveSession({ account: { slug: null, name: "Main" } });
    renderWithCache([card({ openedAt: 10 })]);
    await waitFor(() => expect(screen.getByLabelText("Claude account")).toHaveTextContent("31% session"));
  });

  it("conta sem janela de sessão de 5h mostra só o nome: o semanal não se repete ao lado do medidor semanal", async () => {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/accounts/usage"
        ? Promise.resolve({
            bySlug: {
              default: { available: true, sevenDay: { utilization: 64, resetsAt: null }, fetchedAt: 1 },
              personal: { available: true, fiveHour: { utilization: 46, resetsAt: null }, fetchedAt: 1 },
            },
            fetchedAt: 1,
          })
        : (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    serveSession({ account: { slug: null, name: "Main" } });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    const accountPill = await screen.findByLabelText("Claude account");
    await user.click(accountPill);
    const rows = within(await screen.findByRole("menu")).getAllByRole("menuitemcheckbox");
    await waitFor(() => expect(rows[1]).toHaveTextContent("46% session"));
    expect(rows[0].textContent).not.toMatch(/%/);
    expect(accountPill).toHaveTextContent("Main");
    expect(accountPill.textContent).not.toMatch(/%/);
  });

  it("shows the percentage of each account in the menu, so the choice is informed", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await user.click(await screen.findByLabelText("Claude account"));
    const rows = within(await screen.findByRole("menu")).getAllByRole("menuitemcheckbox");
    expect(rows[0]).toHaveTextContent("31%");
    // The account with no interactive login has no number to show — and no fake one either.
    expect(rows[1].textContent).not.toMatch(/%/);
  });

  it("says what to do about an account that never logged in, instead of a blank bar", async () => {
    serveSession({ account: { slug: "personal", name: "Personal" } });
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10, accountSlug: "personal" })]);

    // The pill carries no percentage at all for that account…
    await waitFor(() => expect(screen.getByLabelText("Claude account")).toHaveTextContent("Personal"));
    expect(screen.getByLabelText("Claude account").textContent).not.toMatch(/%/);

    // …and the tooltip says the command that fixes it, naming the profile directory.
    await user.hover(screen.getByLabelText("Claude account"));
    const tip = await screen.findAllByText(/no interactive login on the runner/i);
    expect(tip[0]).toHaveTextContent("/root/.claude-profiles/personal");
  });
});

/**
 * Which Claude account a card runs on is the OWNER's call: `PATCH /api/cards/:id` with
 * `accountSlug` answers 403 to a member, even one with a work share. A member used to get the
 * account pill anyway — with only the "default" row in it (the account list is owner-only too),
 * and picking it sent `accountSlug: null` straight into that 403. The model is theirs to pick.
 */
describe("CardTerminalView — a member gets the model, not the account", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    serveMember();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("shows the model pill and no account pill on the desktop bar", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    expect(await screen.findByLabelText("Model")).toBeInTheDocument();
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/auth/me"));
    expect(screen.queryByLabelText("Claude account")).not.toBeInTheDocument();
  });
});

describe("CardTerminalView — extra panes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("opens a plain shell on the same worktree with ?shell=1", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");

    await user.click(screen.getByRole("button", { name: /shell/i }));
    const paths = (await screen.findAllByTestId("xterm")).map((el) => el.getAttribute("data-ws"));
    expect(paths).toContain("/api/cards/c1/terminal");
    expect(paths).toContain("/api/cards/c1/terminal?shell=1");
  });

  it("closes the shell again", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    await user.click(screen.getByRole("button", { name: /shell/i }));
    await user.click(await screen.findByRole("button", { name: /close shell/i }));
    expect(await screen.findAllByTestId("xterm")).toHaveLength(1);
  });

  it("opens the card browser", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    await user.click(screen.getByRole("button", { name: /browser/i }));
    expect(await screen.findByTestId("vnc")).toHaveTextContent("c1");
  });

  it("keeps where the card lives in the runner in the title's tooltip, not in a footer row", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    // The footer line cost a row of terminal height to say three things you need roughly never.
    expect(screen.queryByText(/card\/fix-the-totals-abcd/)).not.toBeInTheDocument();
    const title = await screen.findByRole("button", { name: /fix the totals/ });
    expect(title.getAttribute("title")).toContain(
      "card/fix-the-totals-abcd · base dev · tmux card-abcdef12",
    );
  });

  it("puts Browser and Shell in the card bar, and keeps New card out of it", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    // "New card" lives on the board's chrome and in ⌘K; a third copy here only competed with the
    // controls that are actually about the card you are looking at.
    expect(screen.queryByRole("button", { name: /new card/i })).not.toBeInTheDocument();
    const bar = screen.getByTestId("card-bar");
    expect(bar).toContainElement(screen.getByRole("button", { name: /browser/i }));
    expect(bar).toContainElement(screen.getByRole("button", { name: /shell/i }));
  });
});

describe("CardTerminalView — narrow screens", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("offers a menu button that asks the page to open the card list", async () => {
    const user = userEvent.setup();
    const onOpenMenu = vi.fn();
    renderApp(
      <CardTerminalView
        project={project}
        cardId="c1"
        onBack={vi.fn()}
        onOpenMenu={onOpenMenu}
      />,
    );

    const button = await screen.findByRole("button", { name: "Open the card list" });
    // Only on narrow screens: the real list is a permanent column from `lg` up.
    expect(button.className).toContain("lg:hidden");
    await user.click(button);
    expect(onOpenMenu).toHaveBeenCalled();
  });

  it("renders no menu button when the page does not offer a drawer", async () => {
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);
    await screen.findByTestId("card-bar");
    expect(screen.queryByRole("button", { name: "Open the card list" })).not.toBeInTheDocument();
  });
});

/**
 * The phone.
 *
 * Four separate reports, one screen: no way back except the drawer, a bar whose controls sat on top
 * of each other at 390px, a page that scrolled while the terminal did not, and a keyboard that
 * zoomed everything. What is asserted here is the STRUCTURE those fixes depend on — two rows on a
 * phone, one row on a desktop, and an arrow that goes back from either.
 */
describe("CardTerminalView — the phone", () => {
  const originalMatchMedia = window.matchMedia;

  /** Drives the media query the view reads. `true` = a phone-width viewport. */
  function setViewport(mobile: boolean): void {
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_QUERY ? mobile : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }

  beforeEach(() => {
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    setViewport(false);
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    document.documentElement.classList.remove("card-view-locked");
  });

  it("goes back to the board from the arrow, on a phone and on a desktop alike", async () => {
    for (const mobile of [true, false]) {
      setViewport(mobile);
      const user = userEvent.setup();
      const onBack = vi.fn();
      const { unmount } = renderApp(
        <CardTerminalView project={project} cardId="c1" onBack={onBack} />,
      );

      await user.click(await screen.findByTestId("card-back"));
      expect(onBack).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("splits the bar into identity and a row of icons on a phone", async () => {
    setViewport(true);
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);

    const identity = await screen.findByTestId("card-bar-identity");
    const actions = screen.getByTestId("card-bar-actions");

    // Row one is who you are looking at: back, the dot, the title. Nothing else.
    expect(within(identity).getByTestId("card-back")).toBeInTheDocument();
    expect(await within(identity).findByRole("heading", { name: "fix the totals" })).toBeInTheDocument();

    // Row two is the three things you press mid-task, as icons, plus one overflow menu.
    expect(within(actions).getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(within(actions).getByRole("button", { name: "Restart" })).toBeInTheDocument();
    expect(within(actions).getByRole("button", { name: "Done" })).toBeInTheDocument();
    expect(within(actions).getByTestId("card-bar-more")).toBeInTheDocument();

    // Nothing scrolls sideways: a row you have to scroll to find a button in is not simpler.
    expect(actions.className).not.toContain("overflow-x-auto");
    expect(screen.getByTestId("card-bar").className).toContain("flex-col");
    // Browser, Shell and the two pills are behind the menu, not in the row.
    expect(within(actions).queryByRole("button", { name: "Browser" })).not.toBeInTheDocument();
    expect(within(actions).queryByRole("button", { name: "Claude account" })).not.toBeInTheDocument();
  });

  it("keeps Browser, Shell, the model and the account behind the one overflow menu", async () => {
    setViewport(true);
    const user = userEvent.setup();
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);

    await user.click(await screen.findByTestId("card-bar-more"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemcheckbox", { name: "Browser" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemcheckbox", { name: "Shell" })).toBeInTheDocument();
    // The SAME rows the desktop pill offers, under a heading rather than in a second menu.
    expect(within(menu).getByText("Model")).toBeInTheDocument();
    expect(within(menu).getByText("Claude account")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Sonnet/ })).toBeInTheDocument();
  });

  it("shows a member which account the card runs on, without the rows to switch it", async () => {
    serveMember();
    setViewport(true);
    const user = userEvent.setup();
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/auth/me"));

    await user.click(await screen.findByTestId("card-bar-more"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Model")).toBeInTheDocument();
    expect(within(menu).getByText("Claude account")).toBeInTheDocument();
    const item = within(menu).getByTestId("card-account-readonly-item");
    expect(item).toHaveAttribute("aria-disabled", "true");
  });

  it("opens the browser pane from the overflow menu", async () => {
    setViewport(true);
    const user = userEvent.setup();
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);

    await user.click(await screen.findByTestId("card-bar-more"));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Browser" }));
    expect(await screen.findByTestId("vnc")).toBeInTheDocument();
  });

  it("no longer offers a per-card native chat toggle — the choice is the install flag now", async () => {
    // The "Chat nativo (beta)" opt-in was retired (2026-08-31): with the global flag on, EVERY
    // card's Chat tab is the native chat; the `⋯` menus must not resurrect the per-card knob.
    setViewport(true);
    const user = userEvent.setup();
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);
    await user.click(await screen.findByTestId("card-bar-more"));
    expect(screen.queryByTestId("card-native-chat-toggle")).toBeNull();
    expect(screen.queryByText(/native chat/i)).toBeNull();
  });

  it("leaves the desktop bar as the single row it has always been", async () => {
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);

    const bar = await screen.findByTestId("card-bar");
    expect(screen.queryByTestId("card-bar-identity")).not.toBeInTheDocument();
    expect(screen.queryByTestId("card-bar-actions")).not.toBeInTheDocument();
    expect(bar.className).toContain("items-center");
    expect(bar.className).not.toContain("flex-col");
  });

  it("locks the page while a card is open on a phone, and unlocks it on the way out", async () => {
    setViewport(true);
    const { unmount } = renderApp(
      <CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />,
    );

    await screen.findByTestId("card-bar");
    // The document must not scroll: the scroller is xterm's own viewport, and a scrollable page
    // eats the touch before the terminal ever sees it.
    expect(document.documentElement.classList.contains("card-view-locked")).toBe(true);
    unmount();
    expect(document.documentElement.classList.contains("card-view-locked")).toBe(false);
  });

  it("never locks the page on a desktop, where the board behind still scrolls", async () => {
    renderApp(<CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />);
    await screen.findByTestId("card-bar");
    expect(document.documentElement.classList.contains("card-view-locked")).toBe(false);
  });
});

describe("CardTerminalView — the Terminal | Chat switch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
    localStorage.clear();
  });

  afterEach(() => localStorage.clear());

  /** The phone's viewport, so the second row (where the switch lives on a phone) is rendered. */
  function setViewport(mobile: boolean): void {
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_QUERY ? mobile : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }

  it("opens in CHAT and swaps the pane — the terminal socket only exists while the terminal is up", async () => {
    // The default, and the reason for it: opening a card is usually reading what the agent said.
    // Nothing is written to storage here, so this is the app's own answer.
    const user = userEvent.setup({ delay: null });
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), null);

    expect(await screen.findByTestId("chat")).toBeInTheDocument();
    expect(screen.queryByTestId("xterm")).not.toBeInTheDocument();

    // ONE icon now: pressed = raw terminal on screen; pressing again returns to the chat.
    await user.click(screen.getByTestId("card-view-terminal"));
    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
    expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
    expect(screen.getByTestId("card-view-terminal")).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByTestId("card-view-terminal"));
    expect(await screen.findByTestId("chat")).toBeInTheDocument();
    expect(screen.queryByTestId("xterm")).not.toBeInTheDocument();
    expect(screen.getByTestId("card-view-terminal")).toHaveAttribute("aria-pressed", "false");
  });

  it("remembers the choice for THAT card, on this device", async () => {
    const user = userEvent.setup({ delay: null });
    // Start from the app's own default (chat), press the terminal icon once.
    const { unmount } = renderWithCache([card({ openedAt: 10 })], testQueryClient(), null);
    await screen.findByTestId("chat");
    await user.click(await screen.findByTestId("card-view-terminal"));
    await screen.findByTestId("xterm");
    unmount();

    // Same card: back on the terminal, without being asked again. Nothing is written here — the
    // stored choice IS what is being tested.
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), null);
    expect(await screen.findByTestId("xterm")).toBeInTheDocument();
  });

  it("keeps a half-written message when you swap Chat and Terminal", async () => {
    // The two panes are two different composers. What is typed belongs to the CARD, not to the pane
    // it happened to be typed in — losing a paragraph to a click on a view switch is unforgivable.
    const user = userEvent.setup({ delay: null });
    renderWithCache([card({ openedAt: 10 })], testQueryClient(), "terminal");
    await screen.findByTestId("xterm");

    const field = () => screen.getByTestId("terminal-composer").querySelector("textarea") as HTMLTextAreaElement;
    await user.type(field(), "meia frase que eu ainda vou terminar");

    await user.click(screen.getByTestId("card-view-terminal"));
    await screen.findByTestId("chat");
    expect(field()).toHaveValue("meia frase que eu ainda vou terminar");

    // ...and back, still there.
    await user.click(screen.getByTestId("card-view-terminal"));
    await screen.findByTestId("xterm");
    expect(field()).toHaveValue("meia frase que eu ainda vou terminar");
  }, 20_000);

  it("puts the terminal icon in the bar on BOTH widths — never behind the overflow menu", async () => {
    setViewport(true);
    const { unmount } = renderWithCache([card({ openedAt: 10 })]);
    const phone = await screen.findByTestId("card-view-terminal");
    expect(phone).toBeInTheDocument();
    expect(phone).toHaveTextContent(""); // icon only, no "Terminal" label — the chat is THE view
    unmount();

    setViewport(false);
    renderWithCache([card({ openedAt: 10 })]);
    expect(await screen.findByTestId("card-view-terminal")).toBeInTheDocument();
  });

  it("tells the chat whether the agent is working, from the session poll", async () => {
    serveSession({ situation: "working" });
    // Chat is the default view now — no click needed to land in it.
    renderWithCache([card({ openedAt: 10, status: undefined })], testQueryClient(), null);
    await waitFor(() => expect(screen.getByTestId("chat")).toHaveAttribute("data-working", "true"));
  });
});


/**
 * THE AGENT IS BROWSING — the one thing the card used to hide completely. The agent drives the
 * card's Chromium over CDP, which moves nothing at all on this screen, so the bar has to say so:
 * a lit chip, and the pane opened for you when you are already looking at this card.
 */
describe("CardTerminalView — the card's browser", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({});
    desktop();
  });

  function desktop(): void {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }

  const chip = () => screen.getByRole("button", { name: /browser/i });

  it("stays quiet while no browser is running on the card", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    await waitFor(() => expect(chip()).not.toHaveAttribute("data-live"));
    expect(screen.queryByTestId("vnc")).not.toBeInTheDocument();
  });

  it("lights the chip and opens the pane when a browser comes up on the card you are reading", async () => {
    serveBrowser({ live: true, busy: true });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");

    // The pane opens BY ITSELF: this card is the thing on screen, so showing its browser costs
    // nobody their place — and "the agent went off browsing" is exactly what you cannot follow
    // from the terminal.
    expect(await screen.findByTestId("vnc")).toBeInTheDocument();
    await waitFor(() => expect(chip()).toHaveAttribute("data-live"));
    expect(chip()).toHaveAttribute("data-busy");
  });

  it("never opens the pane on a card that is not the one on screen — it just lights the chip", async () => {
    serveBrowser({ live: true });
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    writeCardMode("c1", "terminal");
    renderApp(
      <CardTerminalView project={project} cardId="c1" onBack={vi.fn()} active={false} />,
      { queryClient: client },
    );
    await screen.findByTestId("xterm");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("vnc")).not.toBeInTheDocument();
  });

  it("does not re-open a pane you closed by hand while that same browser is still up", async () => {
    serveBrowser({ live: true });
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("vnc");

    await userEvent.click(chip());
    expect(screen.queryByTestId("vnc")).not.toBeInTheDocument();
    // The poll keeps answering "live" — an auto-open that argues with the person is worse than none.
    await new Promise((r) => setTimeout(r, 60));
    expect(screen.queryByTestId("vnc")).not.toBeInTheDocument();
  });
});

describe("CardTerminalView — the PR blocks above the composer", () => {
  const PR = { number: 553, url: "https://github.com/acme/billing/pull/553", base: "dev", branch: "card/fix-the-totals", openedAt: 5 };

  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });
  afterEach(() => localStorage.clear());

  it("terminal: the block sits right above the composer, with the way to ask for a review", async () => {
    renderWithCache([card({ openedAt: 10, prs: [PR] })]);

    const block = await screen.findByTestId("pr-review-block");
    expect(within(block).getByText("PR #553")).toBeInTheDocument();
    expect(within(block).getByRole("button", { name: "Request review" })).toBeInTheDocument();
    const composer = screen.getByTestId("terminal-composer");
    expect(block.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("no modo chat o bloco do PR fica logo acima do composer", async () => {
    // The chat's composer lives inside the chat view: the block reaches it through the `footer` slot.
    renderWithCache([card({ openedAt: 10, prs: [PR] })], testQueryClient(), "chat");
    const block = await screen.findByTestId("pr-review-block");
    expect(block.nextElementSibling).toBe(screen.getByTestId("terminal-composer"));
    expect(block.closest("[data-testid=chat]")).not.toBeNull();
  });

  it("no chat NATIVO também: o bloco é o irmão logo acima do composer da view", async () => {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/features" ? Promise.resolve({ sdkChat: true }) : (base as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    renderWithCache([card({ openedAt: 10, prs: [PR] })], testQueryClient(), "chat");
    const block = await screen.findByTestId("pr-review-block");
    expect(block.nextElementSibling).toBe(screen.getByTestId("sdk-composer-stub"));
    expect(block.closest("[data-testid=sdk-chat]")).not.toBeNull();
  });

  it("no card de análise, clicar na linha da PR abre o painel da análise, não o da revisão", async () => {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/cards/c1/analysis" ? Promise.resolve({ analysis: null }) : (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    renderWithCache([card({ openedAt: 10, prs: [PR], pushBranch: PR.branch })]);

    await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));

    expect(await screen.findByTestId("analysis-panel")).toHaveAttribute("data-card", "c1");
    expect(screen.queryByTestId("review-panel")).toBeNull();
  });

  it("o painel da análise recebe o estado do card, para dizer se a IA corrige, espera uma decisão ou parou", async () => {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/cards/c1/analysis" ? Promise.resolve({ analysis: null }) : (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest),
    );
    renderWithCache([card({ openedAt: 10, prs: [PR], pushBranch: PR.branch, status: "working", awaitingDecisionAt: 20 })]);

    await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));

    expect(await screen.findByTestId("analysis-panel")).toHaveAttribute("data-card-state", "needs_me");
  });

  it.each([
    ["card de análise liga", { pushBranch: PR.branch }, "true"],
    ["card comum não liga", {}, "false"],
  ])("no chat nativo, o %s a releitura da análise pelo chat", async (_scenario, analysisFields, expected) => {
    const base = mockGet.getMockImplementation();
    mockGet.mockImplementation((url: string, ...rest: unknown[]) => {
      if (url === "/features") return Promise.resolve({ sdkChat: true });
      if (url === "/cards/c1/analysis") return Promise.resolve({ analysis: null });
      return (base as (url: string, ...rest: unknown[]) => Promise<unknown>)(url, ...rest);
    });
    renderWithCache([card({ openedAt: 10, prs: [PR], ...analysisFields })], testQueryClient(), "chat");

    expect(await screen.findByTestId("sdk-chat")).toHaveAttribute("data-analysis-card", expected);
  });

  it("a card that never opened a PR has no block", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByTestId("pr-review-block")).toBeNull();
  });

  it("clicking the block of a PR under review opens its panel as a column of the work area", async () => {
    renderWithCache([
      card({ openedAt: 10, prs: [PR], review: { id: "r1", prNumber: 553, phase: "fixing", round: 2 } }),
    ]);
    const work = await screen.findByTestId("card-workarea");
    expect(screen.queryByTestId("review-panel")).toBeNull();

    await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));

    const panel = await screen.findByTestId("review-panel");
    expect(panel).toHaveAttribute("data-card", "c1");
    expect(work).toContainElement(panel);
    // The test hook of the stub is gone: the panel itself is the proof now.
    expect(work).not.toHaveAttribute("data-review-open");
  });

  it("the panel's close brings the work area back to the terminal alone", async () => {
    renderWithCache([
      card({ openedAt: 10, prs: [PR], review: { id: "r1", prNumber: 553, phase: "fixing", round: 2 } }),
    ]);
    await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));
    await screen.findByTestId("review-panel");

    await userEvent.click(screen.getByRole("button", { name: "close-review" }));

    expect(screen.queryByTestId("review-panel")).toBeNull();
    expect(screen.getByTestId("xterm")).toBeInTheDocument();
  });

  it("on a phone the panel takes the whole card, and its close brings the chat back as it was", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_QUERY,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      renderWithCache([
        card({ openedAt: 10, prs: [PR], review: { id: "r1", prNumber: 553, phase: "fixing", round: 2 } }),
      ]);
      const main = await screen.findByTestId("card-main-pane");
      const xterm = await screen.findByTestId("xterm");
      expect(main).not.toHaveClass("invisible");

      await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));
      await screen.findByTestId("review-panel");
      // Stacked under the chat, both were a sliver of the screen. Hidden — not unmounted: the same
      // terminal element is still there, socket and all.
      expect(main).toContainElement(xterm);
      // …and hidden with VISIBILITY over the same box, never `display: none`: a zero-sized pane
      // makes the fit addon resize the agent's pty to a sliver (see TerminalDeck's note 1).
      expect(main).toHaveClass("invisible", "absolute", "inset-0", "pointer-events-none");
      expect(main).not.toHaveClass("hidden");
      expect(main).toHaveAttribute("aria-hidden", "true");
      expect(screen.getByTestId("card-workarea")).toHaveClass("relative");

      await userEvent.click(screen.getByRole("button", { name: "close-review" }));
      expect(main).not.toHaveClass("invisible");
      expect(main).not.toHaveClass("absolute");
      expect(main).not.toHaveAttribute("aria-hidden");
      expect(screen.getByTestId("xterm")).toBe(xterm);
    } finally {
      window.matchMedia = original;
    }
  });

  it("on a desktop the panel is a column beside the chat — the chat stays on screen", async () => {
    renderWithCache([
      card({ openedAt: 10, prs: [PR], review: { id: "r1", prNumber: 553, phase: "fixing", round: 2 } }),
    ]);
    await userEvent.click(within(await screen.findByTestId("pr-review-block")).getByRole("button", { name: /PR #553/ }));
    await screen.findByTestId("review-panel");
    expect(screen.getByTestId("card-main-pane")).not.toHaveClass("invisible");
  });
});

describe("CardTerminalView — ?review=1 opens the panel", () => {
  const PR = { number: 553, url: "https://github.com/acme/billing/pull/553", base: "dev", branch: "card/fix-the-totals", openedAt: 5 };
  const withReview = card({ openedAt: 10, prs: [PR], review: { id: "r1", prNumber: 553, phase: "fixing", round: 2 } });

  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });
  afterEach(() => localStorage.clear());

  function renderAt(route: string) {
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [withReview]);
    writeCardMode("c1", "terminal");
    return renderApp(
      <>
        <RouterSearch />
        <CardTerminalView project={project} cardId="c1" onBack={vi.fn()} />
      </>,
      { queryClient: client, route },
    );
  }

  it("opens the panel of the card the URL names, and takes the flag off the URL", async () => {
    renderAt("/?project=p1&card=c1&review=1");

    expect(await screen.findByTestId("review-panel")).toBeInTheDocument();
    // Read ONCE: the flag is consumed, the rest of the location stays.
    await waitFor(() => expect(screen.getByTestId("url")).toHaveTextContent(/^\?project=p1&card=c1$/));
  });

  it("does not bring the panel back after it was closed by hand", async () => {
    renderAt("/?project=p1&card=c1&review=1");
    await screen.findByTestId("review-panel");
    await waitFor(() => expect(screen.getByTestId("url")).not.toHaveTextContent("review=1"));

    await userEvent.click(screen.getByRole("button", { name: "close-review" }));

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("review-panel")).toBeNull();
  });

  it("ignores the flag when the URL is about another card", async () => {
    renderAt("/?project=p1&card=c2&review=1");
    await screen.findByTestId("xterm");
    await new Promise((r) => setTimeout(r, 50));

    expect(screen.queryByTestId("review-panel")).toBeNull();
    // Not ours to consume: the card it is for still has to find it.
    expect(screen.getByTestId("url")).toHaveTextContent("review=1");
  });

  it("without the flag the panel stays closed", async () => {
    renderAt("/?project=p1&card=c1");
    await screen.findByTestId("xterm");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("review-panel")).toBeNull();
  });
});

describe("CardTerminalView — merge guardado esperando a verificação", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
  });

  it("com a ordem de merge guardada, o cabeçalho diz que o merge está na fila e, no tooltip, para qual branch e até quando", async () => {
    renderWithCache([card({
      openedAt: 10,
      mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 },
    })]);
    const queued = await screen.findByText("merge queued");
    expect(queued.closest("[title]")).toHaveAttribute("title", "merge into main queued: goes out once the PR's verification passes");
  });

  it("com o merge da ordem já rodando no card de análise, o cabeçalho deixa de falar em fila, como a barra lateral", async () => {
    renderWithCache([card({
      openedAt: 10,
      analysisMerging: true,
      mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 },
    })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByText("merge queued")).not.toBeInTheDocument();
  });

  it("sem espaço para tudo numa linha, a barra quebra em vez de espremer o título até os avisos ficarem por baixo dos botões", async () => {
    renderWithCache([card({
      openedAt: 10,
      mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 },
      previews: [{ port: 5184, label: "protótipo usuários", createdAt: 1 }],
    })]);
    expect(await screen.findByTestId("card-bar")).toHaveClass("flex-wrap");
    const title = screen.getByRole("button", { name: /fix the totals/ });
    expect(title).toHaveClass("w-32", "max-w-max", "grow");
    expect(title.parentElement).toHaveClass("min-w-min");
    expect(screen.getByTestId("card-bar-settings")).toHaveClass("flex-wrap");
  });

  it("sem ordem de merge guardada, o cabeçalho não fala em fila", async () => {
    renderWithCache([card({ openedAt: 10 })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByText("merge queued")).not.toBeInTheDocument();
  });
});

describe("CardTerminalView — avisos de estado no cabeçalho da conversa", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
  });

  it("com o reinício marcado para o fim do turno, o cabeçalho diz que a conversa atualiza quando terminar", async () => {
    renderWithCache([card({ openedAt: 10, status: "working", restartPendingAt: 20 })]);
    const notice = await screen.findByText("Updating when it finishes…");
    expect(notice.closest("[title]")?.getAttribute("title")).toContain("restart");
  });

  it("com a pausa pendente, o cabeçalho não fala em atualizar, porque a pausa vence", async () => {
    renderWithCache([card({ openedAt: 10, column: "paused", status: "working", restartPendingAt: 20 })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByText("Updating when it finishes…")).not.toBeInTheDocument();
  });

  it("com as dependências removidas pela faxina, o cabeçalho avisa", async () => {
    renderWithCache([card({ openedAt: 10, idleCleanup: "dependencies_removed" })]);
    expect(await screen.findByText("Dependencies removed to free disk space")).toBeInTheDocument();
  });

  it("com a branch presa na base, o cabeçalho mostra a base e explica que a entrega é só por PR", async () => {
    renderWithCache([card({ openedAt: 10, locked: true, base: "release" })]);
    const lock = await screen.findByTestId("card-locked-base");
    expect(lock).toHaveTextContent("release");
    expect(lock).toHaveAttribute("title", "Locked: delivers only as a PR against release");
  });

  it("a conversa sem nenhum desses estados não mostra aviso nenhum no cabeçalho", async () => {
    renderWithCache([card({ openedAt: 10, base: "release" })]);
    await screen.findByTestId("xterm");
    expect(screen.queryByText("Updating when it finishes…")).not.toBeInTheDocument();
    expect(screen.queryByText("Dependencies removed to free disk space")).not.toBeInTheDocument();
    expect(screen.queryByTestId("card-locked-base")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-notices")).not.toBeInTheDocument();
  });

  it.each<[string, Partial<BoardCard>, string]>([
    ["o resumo que o agente deixou", { status: "waiting", declaredState: "blocked", declaredSummary: "falta a chave do gateway" }, "falta a chave do gateway"],
    ["a pausa que espera o agente ficar livre", { column: "paused", status: "working" }, "Pausing when idle…"],
    ["o merge da análise rodando", { analysisMerging: true }, "merging the PR…"],
    [
      "a revisão parada na verificação do merge",
      { review: { id: "r1", prNumber: 227, phase: "ready", round: 1, mergeGateState: "noVerifyScript" } },
      "PR #227 · Repo without verify:changed",
    ],
  ])("a conversa aberta mostra, acima do trabalho, %s, que saiu da linha da lista", async (_label, signals, notice) => {
    renderWithCache([card({ openedAt: 10, ...signals })]);
    await screen.findByTestId("xterm");
    expect(screen.getByTestId("card-main-pane")).toContainElement(screen.getByTestId("conversation-notices"));
    expect(screen.getByTestId("conversation-notices")).toHaveTextContent(notice);
  });

  it("a conversa aberta que espera outra continua mostrando o aviso da espera, com o motivo quando ela falha", async () => {
    renderWithCache([
      card({
        openedAt: 10,
        waitTargetTitle: "migração",
        waitingFor: { cardId: "target", instruction: "abrir o PR", createdAt: 1, createdBy: "u1", readyAt: 2, failure: { at: 3, reason: "runner fora do ar" } },
      }),
    ]);
    expect(await screen.findByTestId("card-wait-notice")).toHaveTextContent(
      'This conversation could not be woken after the conversation "migração" finished: runner fora do ar',
    );
  });

  it("a conversa aberta com merge na fila diz isso no cabeçalho, com a branch de destino na dica", async () => {
    renderWithCache([
      card({
        openedAt: 10,
        mergeOrder: { sha: "b3ca4b2", target: "main", prUrl: "https://github.com/o/r/pull/411", orderedBy: "u1", connectionId: "gh1", orderedAt: 1 },
      }),
    ]);
    expect(await screen.findByText("merge queued")).toHaveAttribute(
      "title",
      "merge into main queued: goes out once the PR's verification passes",
    );
  });

  it("os avisos da conversa aberta acompanham cada atualização da lista de conversas", async () => {
    const client = testQueryClient();
    renderWithCache([card({ openedAt: 10 })], client);
    await screen.findByTestId("xterm");
    expect(screen.queryByTestId("conversation-notices")).not.toBeInTheDocument();
    act(() => {
      client.setQueryData(cardsKey(project.id), [card({ openedAt: 10, review: { id: "r1", prNumber: 227, phase: "fixing", round: 2 } })]);
    });
    expect(await screen.findByTestId("conversation-notices")).toHaveTextContent("PR #227 · round 2/3");
    act(() => {
      client.setQueryData(cardsKey(project.id), [card({ openedAt: 10, review: { id: "r1", prNumber: 227, phase: "impasse", round: 3 } })]);
    });
    await waitFor(() => expect(screen.getByTestId("conversation-notices")).toHaveTextContent("PR #227 · impasse"));
    act(() => {
      client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    });
    await waitFor(() => expect(screen.queryByTestId("conversation-notices")).not.toBeInTheDocument());
  });

  it("o PR com a verificação do merge reprovada diz o estado uma vez só, no bloco do PR, sem repetir nos avisos nem dizer pronto pra merge", async () => {
    renderWithCache([
      card({
        openedAt: 10,
        prs: [{ number: 227, url: "https://github.com/o/r/pull/227", base: "main", branch: "card/c1", openedAt: 5 }],
        review: { id: "r1", prNumber: 227, phase: "ready", round: 1, mergeGateState: "noVerifyScript" },
      }),
    ]);
    await screen.findByTestId("xterm");
    expect(within(await screen.findByTestId("pr-review-block")).getByText("Repo without verify:changed")).toBeInTheDocument();
    expect(screen.getAllByText(/Repo without verify:changed/)).toHaveLength(1);
    expect(screen.queryByText("ready to merge")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-notices")).not.toBeInTheDocument();
  });

  it("o clique na linha da revisão, nos avisos, abre o painel da revisão dentro da conversa", async () => {
    renderWithCache([card({ openedAt: 10, review: { id: "r1", prNumber: 227, phase: "fixing", round: 2 } })]);
    await screen.findByTestId("xterm");
    await userEvent.click(within(screen.getByTestId("conversation-notices")).getByRole("link", { name: "PR #227 · round 2/3" }));
    expect(await screen.findByTestId("review-panel")).toHaveAttribute("data-card", "c1");
  });
});

describe("CardTerminalView — compartilhar o card pelo cabeçalho", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    serve();
    mockPost.mockResolvedValue({ card: card({ openedAt: 10 }) });
  });

  it("o dono da instalação vê Compartilhar ao lado do Preview, e o botão abre o diálogo do card", async () => {
    const user = userEvent.setup();
    renderWithCache([card({ openedAt: 10 })]);
    const shareButtons = await screen.findAllByRole("button", { name: "Share" });
    await user.click(shareButtons[0]);
    expect(await screen.findByTestId("share-dialog")).toBeInTheDocument();
    expect(screen.getByText("Share this card")).toBeInTheDocument();
  });

  it("um membro que não criou o card não vê Compartilhar", async () => {
    serveMember();
    renderWithCache([card({ openedAt: 10, ownerUserId: "9" })]);
    await screen.findByRole("heading", { name: "fix the totals" });
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  });

  it("o membro que criou o card vê Compartilhar", async () => {
    serveMember();
    renderWithCache([card({ openedAt: 10, ownerUserId: "2" })]);
    expect((await screen.findAllByRole("button", { name: "Share" })).length).toBeGreaterThan(0);
  });

  it("a central do projeto não se compartilha por aqui", async () => {
    renderWithCache([card({ openedAt: 10, central: true })]);
    await screen.findByRole("heading", { name: "fix the totals" });
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  });

  it("o convidado não vê Compartilhar, nem o Voltar, nem o menu de previews, nem o Shell do runner", async () => {
    const client = testQueryClient();
    client.setQueryData(cardsKey(project.id), [card({ openedAt: 10 })]);
    writeCardMode("c1", "terminal");
    renderApp(<CardTerminalView project={project} cardId="c1" guest onBack={vi.fn()} />, { queryClient: client });
    await screen.findByRole("heading", { name: "fix the totals" });
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.queryByTestId("card-back")).toBeNull();
    expect(screen.queryByRole("button", { name: /preview/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shell" })).toBeNull();
  });
});
