import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DefinitionRequest } from "@/api/types";
import { CentralDefinitionRequests } from "@/features/central/components/CentralDefinitionRequests.component";
import { setLanguage } from "@/i18n";
import { get, post } from "@/lib/api";
import { renderApp, setupState } from "@/test/render";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const REQUESTS_URL = "/cards/central-1/definition-requests";
const ROBIN = { id: "u2", username: "robin" };

function request(id: string, fields: Partial<DefinitionRequest> = {}): DefinitionRequest {
  return {
    id, projectId: "p1", cardId: "central-1", kind: "definition", question: `Question ${id}?`,
    options: ["Round down", "Round up"], blocks: "The checkout total", blocksWorkNow: false, state: "sent", createdAt: 1, sentAt: 1, ...fields,
  };
}

function serveRequests(requests: DefinitionRequest[]): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "member" } });
    if (url === REQUESTS_URL) return Promise.resolve({ requests });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderSection() {
  return renderApp(<CentralDefinitionRequests centralId="central-1" />);
}

describe("CentralDefinitionRequests", () => {
  beforeEach(() => {
    setLanguage("en");
    vi.mocked(post).mockReset();
  });

  it("mostra a pergunta já respondida marcada como respondida, com o texto de quem decide, a mais nova primeiro", async () => {
    serveRequests([
      request("older", { state: "answered", answer: "Round down", answeredBy: ROBIN, answeredAt: 10, deliveredAt: 11 }),
      request("newer", { state: "answered", answer: "Round up", instruction: "only on the PDV", answeredBy: ROBIN, answeredAt: 20, deliveredAt: 21 }),
    ]);
    renderSection();

    const section = await screen.findByRole("region", { name: "Your questions to who decides" });
    const answered = within(section).getAllByRole("group");
    expect(answered.map((item) => item.getAttribute("aria-label"))).toEqual(["Question newer?", "Question older?"]);
    expect(within(answered[0]!).getByText("Answered")).toBeInTheDocument();
    expect(within(answered[0]!).getByText("robin answered: Round up only on the PDV", { normalizer: (text) => text.replace(/\s+/g, " ") })).toBeInTheDocument();
    expect(within(answered[0]!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("mostra a pergunta enviada como esperando quem decide", async () => {
    serveRequests([request("r1")]);
    renderSection();

    const section = await screen.findByRole("region", { name: "Your questions to who decides" });
    const waiting = within(section).getByRole("group", { name: "Question r1?" });
    expect(within(waiting).getByText("Definition request · waiting on who decides")).toBeInTheDocument();
  });

  it("mostra o rascunho da central e o envia a quem decide pela própria central", async () => {
    serveRequests([request("r1", { state: "draft", sentAt: undefined })]);
    vi.mocked(post).mockResolvedValue({ request: request("r1") });
    renderSection();

    const draft = await screen.findByRole("group", { name: "Question r1?" });
    await userEvent.click(within(draft).getByRole("button", { name: "Send to who decides" }));

    expect(vi.mocked(post).mock.calls).toEqual([[`${REQUESTS_URL}/r1/send`]]);
  });

  it("não ocupa o painel quando a central nunca perguntou nada a quem decide", async () => {
    serveRequests([]);
    renderSection();

    await vi.waitFor(() => expect(vi.mocked(get)).toHaveBeenCalledWith(REQUESTS_URL));
    expect(screen.queryByRole("region", { name: "Your questions to who decides" })).not.toBeInTheDocument();
  });
});
