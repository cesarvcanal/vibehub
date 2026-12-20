import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { act, cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { renderApp, setupState } from "@/test/render";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { ReviewPanel } from "./ReviewPanel";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import type { Finding, Review, WorkStepView } from "@/api/types";

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 8_000 });

const get = vi.fn();
const post = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...a: unknown[]) => get(...a),
  post: (...a: unknown[]) => post(...a),
  del: vi.fn(),
  patch: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/** The people of the fixture: a user id per role, so each test signs in as the role it is about. */
const USERS = {
  rev: { id: "u-rev", username: "mussa", role: "member" },
  aut: { id: "u-aut", username: "albert", role: "member" },
  mer: { id: "u-mer", username: "kim", role: "member" },
  co: { id: "u-co", username: "bia", role: "member" },
  own: { id: "u-own", username: "cesar", role: "owner" },
} as const;
type Who = keyof typeof USERS;

function review(overrides: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 553, phase: "fixing", round: 2, cardId: "c1", projectId: "p1",
    prUrl: "https://github.com/acme/erp/pull/553", prBranch: "card/pedidos", base: "dev",
    reviewerUserId: "u-rev", authorUserId: "u-aut", mergerUserId: "u-mer", reviewerCardId: "rc1",
    findings: [], log: [], createdAt: 1, updatedAt: 2, ...overrides,
  };
}
/** Resolved findings stay collapsed under "Resolvidos", in the Achados tab: opens both. */
async function openResolved() {
  await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
  await userEvent.click(screen.getByRole("button", { name: /Resolvidos/ }));
}
function finding(overrides: Partial<Finding> = {}): Finding {
  return { id: "f1", severity: "blocking", title: "Aba volta e busca 2x", status: "open", introducedInRound: 1, ...overrides };
}

/** What the server will answer to `GET /cards/c1/review`; the test can change it between polls. */
let current: Review | null;
/** Who the server says is working right now (the cards' status). */
let working: { author: boolean; reviewer: boolean };
/** Whether the server says a merge of the review is running right now (absent = a server that predates it). */
let merging: boolean | undefined;
let me: Who;
let reviewGets = 0;

function serve() {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: USERS[me] };
    if (url === "/setup/state") return setupState();
    if (url === "/cards/c1/review") {
      reviewGets += 1;
      if (!current) return { steps: [], review: null };
      return merging === undefined ? { steps: [], review: current, working } : { steps: [], review: current, working, merging };
    }
    if (url.startsWith("/cards/c1/review/conversation/")) return { conversation: null };
    if (url === "/cards/c1/people") {
      return { people: Object.values(USERS).map((u) => ({ id: u.id, username: u.username, canReview: true })) };
    }
    throw new Error(`unexpected GET ${url}`);
  });
}

function open(who: Who, r: Review | null, onClose = vi.fn()) {
  me = who;
  current = r;
  const view = renderApp(<ProtectedRoute><ReviewPanel cardId="c1" onClose={onClose} /></ProtectedRoute>);
  return { ...view, onClose };
}

/** Moves the fake clock inside act(): the reads it triggers land as state updates. */
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** The panel is up when the PR header is. */
const loaded = () => screen.findByText("PR #553");

function failure(status: number | undefined, data?: unknown) {
  return Object.assign(new Error("Request failed"), status === undefined ? {} : { response: { status, data } });
}

beforeEach(() => {
  vi.clearAllMocks();
  setLanguage("pt-BR");
  reviewGets = 0;
  working = { author: false, reviewer: false };
  merging = undefined;
  me = "rev";
  current = null;
  serve();
  // An action answers with the review as it stands: tests that need it to change say so.
  post.mockImplementation(async () => ({ review: current }));
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => {
  // Unmount BEFORE the language flips back: a mounted `useT()` would re-render outside act().
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLanguage("en");
  localStorage.removeItem(LANGUAGE_KEY);
});

describe("ReviewPanel de um PR (card com vários)", () => {
  it("lê a revisão do PR pedido (?pr=N), não a do card", async () => {
    me = "rev";
    const urls: string[] = [];
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => {
      urls.push(url);
      if (url === "/cards/c1/review?pr=599") return { steps: [], review: review({ prNumber: 599 }), working };
      return await base(url);
    });
    renderApp(<ReviewPanel cardId="c1" prNumber={599} onClose={vi.fn()} />);
    expect(await screen.findByText("PR #599")).toBeInTheDocument();
    expect(urls).toContain("/cards/c1/review?pr=599");
    expect(reviewGets).toBe(0);
  });
});

describe("ReviewPanel — o que mostra", () => {
  it("cabeçalho com PR, base, pill da rodada e os papéis pelo nome", async () => {
    open("rev", review({ coauthorUserId: "u-co" }));
    await loaded();

    expect(screen.getByText(/→ dev/)).toBeInTheDocument();
    expect(screen.getByText("rodada 2/3")).toBeInTheDocument();
    const roles = screen.getByTestId("review-roles");
    expect(within(roles).getByText("Revisor").parentElement).toHaveTextContent("mussa");
    expect(within(roles).getByText("Responsável").parentElement).toHaveTextContent("albert");
    expect(within(roles).getByText("Co-autor").parentElement).toHaveTextContent("bia");
    expect(within(roles).getByText("Faz o merge").parentElement).toHaveTextContent("kim");
    // Each role carries the name GitHub gives it, and hovering explains what it does.
    expect(within(roles).getByText("Responsável").parentElement).toHaveTextContent("assignee");
    expect(within(roles).getByText("Responsável").parentElement).toHaveAttribute("title", expect.stringMatching(/committer e o pusher/));
    expect(within(roles).getByText("Revisor").parentElement).toHaveTextContent("reviewer");
    expect(within(roles).getByText("Co-autor").parentElement).toHaveAttribute("title", expect.stringMatching(/Co-authored-by/));
  });

  it("dúvida esperando o revisor humano: a pill diz aguardando decisão e a etapa diz de quem é a vez", async () => {
    open("aut", review({
      phase: "reviewing", round: 1, lastSubmitRound: 1,
      findings: [finding({ id: "f1", severity: "question", title: "a sessão expira no checkout?" })],
    }));
    await loaded();
    expect(screen.getByText("aguardando decisão")).toBeInTheDocument();
    expect(screen.queryByText("rodada 1/3")).toBeNull();
    expect(screen.getByText("Dúvida esperando a decisão do revisor humano.")).toBeInTheDocument();
  });

  it("a conversa e a aba de achados têm overflow-y-auto com overflow-x-hidden, sem rolagem lateral", async () => {
    open("rev", review());
    await loaded();
    expect(screen.getByRole("tabpanel")).toHaveClass("overflow-y-auto", "overflow-x-hidden");
    await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
    expect(screen.getByRole("log")).toHaveClass("overflow-y-auto", "overflow-x-hidden");
  });

  it.each([
    { side: "reviewer", phase: "reviewing", text: "A conta Claude do revisor ficou sem limite de uso: a rodada continua sozinha às 17:10." },
    { side: "author", phase: "fixing", text: "A conta Claude do autor ficou sem limite de uso: a correção continua sozinha às 17:10." },
  ] as const)("conta Claude do $side sem limite de uso: a etapa diz de quem é a conta e a que horas continua sozinha", async ({ side, phase, text }) => {
    const until = new Date();
    until.setHours(17, 10, 0, 0);
    open("aut", review({ phase, round: 1, usageLimitWait: { side, until: until.getTime() } }));
    await loaded();
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("espera do limite de um lado não aparece na vez do outro lado", async () => {
    open("aut", review({ phase: "fixing", round: 1, lastSubmitRound: 1, usageLimitWait: { side: "reviewer", until: Date.now() + 60_000 } }));
    await loaded();
    expect(screen.queryByText(/sem limite de uso/)).toBeNull();
  });

  it("revisor rodando a frota: a aba Agentes, aberta de cara, mostra cada agente com o modelo, o achado e a verificação respondendo a ele", async () => {
    const served = get.getMockImplementation()!;
    const fleet = [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Revisão", "Verificação"], total: 3, done: 2, at: 5, finished: false,
      agents: [
        { id: "a01f", label: "revisão: correctness", phase: "Revisão", model: "sonnet", status: "done", endedAt: 1, toolCount: 3,
          result: '{"findings":[{"title":"token vaza no log"}]}' },
        { id: "a02f", label: "verificação: correctness · token vaza no log", phase: "Verificação", model: "sonnet", status: "done", endedAt: 2,
          toolCount: 1, result: '{"confirmed":false,"evidence":"a linha 72 já barra"}' },
        { id: "a03f", label: "juiz", phase: "Julgamento", model: "opus", status: "running", toolCount: 0 },
      ],
    }];
    get.mockImplementation(async (url: string) => (url === "/cards/c1/review" ? { steps: [], review: current, working, fleet } : served(url)));
    open("aut", review({ phase: "reviewing", round: 1 }));
    await loaded();
    const messages = await screen.findAllByTestId("fleet-chat-message");
    expect(screen.getByRole("tab", { name: /Agentes/ })).toHaveAttribute("aria-selected", "true");
    expect(messages).toHaveLength(2);
    expect(messages[0]).toHaveTextContent("Revisão de Correção");
    expect(messages[0]).toHaveTextContent("sonnet");
    expect(within(messages[0]!).getByRole("listitem")).toHaveTextContent("token vaza no log");
    expect(messages[1]).toHaveTextContent("Derrubado");
    expect(messages[1]).toHaveTextContent("a linha 72 já barra");
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    onTestFinished(() => scrolled.mockRestore());
    await userEvent.click(within(messages[1]!).getByRole("button", { name: "Ver a fala respondida: token vaza no log" }));
    expect(scrolled.mock.contexts[0]).toContainElement(messages[0]!);
    const typing = screen.getByTestId("fleet-chat-typing");
    expect(typing).toHaveTextContent("Juiz");
    expect(typing).toHaveTextContent("opus");
    expect(typing).toHaveTextContent("digitando");
  });

  it("na aba Agentes, cada fala de um agente da frota chega como bolha, lida da conversa daquela rodada, e quem trabalha segue digitando", async () => {
    const served = get.getMockImplementation()!;
    const fleet = [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Revisão"], total: 1, done: 0, at: 5, finished: false,
      agents: [{ id: "a01f", label: "revisão: security", phase: "Revisão", model: "claude-opus-5-5", modelLabel: "Opus 5.5", status: "running" as const }],
    }];
    const conversation = {
      runId: "wf_abc12", finished: false,
      agents: [{ id: "a01f", label: "revisão: security", phase: "Revisão", status: "running", modelLabel: "Opus 5.5" }],
      items: [
        { agentId: "a01f", at: 1, kind: "tool", tool: "Read", target: "back/src/routes/reviews.ts" },
        { agentId: "a01f", at: 2, kind: "text", text: "Vou conferir se o runId é validado." },
        { agentId: "a01f", at: 3, kind: "text", text: "Validado: passa por assertWorkflowId." },
      ],
    };
    get.mockImplementation(async (url: string) => {
      if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet };
      if (url === "/cards/c1/review/conversation/wf_abc12") return { conversation };
      return served(url);
    });
    open("aut", review({ phase: "reviewing", round: 1 }));
    await loaded();
    const messages = await screen.findAllByTestId("fleet-chat-message");
    expect(messages.map((message) => message.textContent)).toEqual([
      expect.stringContaining("Vou conferir se o runId é validado."),
      expect.stringContaining("Validado: passa por assertWorkflowId."),
    ]);
    expect(messages[0]).toHaveTextContent("Revisão de Segurança");
    expect(messages[0]).toHaveTextContent("Opus 5.5");
    expect(screen.getByTestId("fleet-chat-typing")).toHaveTextContent("digitando");
    expect(screen.queryByText(/não deu para ler as falas/i)).toBeNull();
  });

  describe("falas da rodada ao longo do tempo", () => {
    const runningFleet = (finished: boolean) => [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Revisão"], total: 1, done: finished ? 1 : 0, at: 5, finished,
      agents: [{
        id: "a01f", label: "revisão: security", phase: "Revisão", model: "claude-opus-5-5", modelLabel: "Opus 5.5",
        ...(finished ? { status: "done" as const, endedAt: 9, result: '{"findings":[]}' } : { status: "running" as const }),
      }],
    }];
    const speeches = {
      runId: "wf_abc12", finished: false, agents: [],
      items: [{ agentId: "a01f", at: 2, kind: "text", text: "Vou conferir se o runId é validado." }],
    };
    const conversationUrl = "/cards/c1/review/conversation/wf_abc12";
    const conversationReads = () => get.mock.calls.filter(([url]) => url === conversationUrl).length;

    it("quando a rodada termina, as falas já lidas continuam na tela enquanto a última leitura não volta", async () => {
      const served = get.getMockImplementation()!;
      const state = { finished: false };
      get.mockImplementation(async (url: string) => {
        if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet: runningFleet(state.finished) };
        if (url === conversationUrl) return state.finished ? await new Promise(() => undefined) : { conversation: speeches };
        return served(url);
      });
      open("aut", review({ phase: "reviewing", round: 1 }));
      await loaded();
      expect(await screen.findByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
      state.finished = true;
      await screen.findByText(/Agentes concluídos/);
      expect(screen.getByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
    });

    it("quando a rodada termina, as falas são lidas mais uma vez e a última fala aparece", async () => {
      const served = get.getMockImplementation()!;
      const state = { finished: false };
      const lastSpeech = { agentId: "a01f", at: 8, kind: "text", text: "Validado: passa por assertWorkflowId." };
      get.mockImplementation(async (url: string) => {
        if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet: runningFleet(state.finished) };
        if (url === conversationUrl) return { conversation: state.finished ? { ...speeches, items: [...speeches.items, lastSpeech] } : speeches };
        return served(url);
      });
      open("aut", review({ phase: "reviewing", round: 1 }));
      await loaded();
      expect(await screen.findByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
      state.finished = true;
      expect(await screen.findByText("Validado: passa por assertWorkflowId.", {}, { timeout: 10_000 })).toBeInTheDocument();
    });

    it("uma leitura que falha no meio da rodada mantém as falas já lidas, com o aviso de que a última não veio", async () => {
      const served = get.getMockImplementation()!;
      get.mockImplementation(async (url: string) => {
        if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet: runningFleet(false) };
        if (url === conversationUrl) {
          if (conversationReads() > 1) throw new Error("runner parado");
          return { conversation: speeches };
        }
        return served(url);
      });
      open("aut", review({ phase: "reviewing", round: 1 }));
      await loaded();
      expect(await screen.findByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
      expect(await screen.findByText(/não deu para ler as falas/i, {}, { timeout: 10_000 })).toBeInTheDocument();
      expect(screen.getByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
    });

    it("com a aba Achados na tela, as falas param de ser lidas; ao voltar para a aba Agentes, voltam", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const served = get.getMockImplementation()!;
      get.mockImplementation(async (url: string) => {
        if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet: runningFleet(false) };
        if (url === conversationUrl) return { conversation: speeches };
        return served(url);
      });
      open("rev", review({ phase: "reviewing", round: 1, findings: [finding({ id: "q1", severity: "question", title: "dúvida" })] }));
      await loaded();
      expect(await screen.findByText("Vou conferir se o runId é validado.")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
      const readsWhenLeft = conversationReads();
      await tick(20_000);
      expect(conversationReads()).toBe(readsWhenLeft);
      await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
      await waitFor(() => expect(conversationReads()).toBeGreaterThan(readsWhenLeft));
    });
  });

  it("conversa da rodada que o servidor não consegue ler: o resultado de cada agente continua e um aviso diz que as falas não vieram", async () => {
    const served = get.getMockImplementation()!;
    const fleet = [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Contexto"], total: 1, done: 1, at: 5, finished: true,
      agents: [{ id: "a01f", label: "contexto", phase: "Contexto", model: "opus", status: "done" as const, endedAt: 1, result: '{"summary":"O PR mexe em 3 arquivos."}' }],
    }];
    get.mockImplementation(async (url: string) => {
      if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet };
      if (url === "/cards/c1/review/conversation/wf_abc12") throw new Error("runner parado");
      return served(url);
    });
    open("aut", review({ phase: "reviewing", round: 1 }));
    await loaded();
    expect(await screen.findByText(/não deu para ler as falas/i)).toBeInTheDocument();
    expect(screen.getByTestId("fleet-chat-message")).toHaveTextContent("O PR mexe em 3 arquivos.");
  });

  it("na aba Agentes, clicar no nome de um agente abre o passo a passo dele, lido da rota do agente, e outro clique fecha", async () => {
    const served = get.getMockImplementation()!;
    const fleet = [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Contexto"], total: 1, done: 0, at: 5, finished: false,
      agents: [{ id: "a01f", label: "contexto", phase: "Contexto", model: "opus", status: "running" as const, }],
    }];
    const steps = [{ at: 1, kind: "tool", tool: "Read", target: "back/src/auth.ts" }, { at: 2, kind: "text", text: "Lendo o fluxo de login." }];
    get.mockImplementation(async (url: string) => {
      if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet };
      if (url === "/cards/c1/review/agents/wf_abc12/a01f/feed") return { items: steps };
      return served(url);
    });
    open("aut", review({ phase: "reviewing", round: 1 }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
    const agentName = await screen.findByRole("button", { name: /Contexto/ });
    expect(agentName).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(agentName);
    const feed = await screen.findByTestId("review-agent-feed");
    expect(await within(feed).findByText("Lendo o fluxo de login.")).toBeInTheDocument();
    expect(feed).toHaveTextContent("back/src/auth.ts");
    expect(agentName).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(agentName);
    expect(screen.queryByTestId("review-agent-feed")).toBeNull();
  });

  it("passo a passo de um agente que o servidor não consegue ler avisa a falha em vez de ficar vazio", async () => {
    const served = get.getMockImplementation()!;
    const fleet = [{
      runId: "wf_abc12", name: "vibehub-pr-analysis", phases: ["Contexto"], total: 1, done: 1, at: 5, finished: true,
      agents: [{ id: "a01f", label: "contexto", phase: "Contexto", model: "opus", status: "done" as const, endedAt: 1, result: "ok" }],
    }];
    get.mockImplementation(async (url: string) => {
      if (url === "/cards/c1/review") return { steps: [], review: current, working, fleet };
      if (url === "/cards/c1/review/agents/wf_abc12/a01f/feed") throw new Error("the reviewer's session is not open");
      return served(url);
    });
    open("aut", review({ phase: "reviewing", round: 1 }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Contexto/ }));
    expect(await within(await screen.findByTestId("review-agent-feed")).findByText(/não deu para ler/i)).toBeInTheDocument();
  });

  describe("aba Agentes: só os agentes, rodada por rodada", () => {
    const agentRun = (runId: string, title: string) => ({
      runId, name: "vibehub-pr-analysis", phases: ["Revisão"], total: 1, done: 1, at: 5, finished: true,
      agents: [{ id: `${runId}-a`, label: "revisão: correctness", phase: "Revisão", model: "sonnet", status: "done" as const, endedAt: 1, toolCount: 1,
        result: JSON.stringify({ findings: [{ title }] }) }],
    });
    const twoRounds = () => review({
      phase: "reviewing", round: 2, lastSubmitRound: 1, fleet: [{ round: 1, runs: [agentRun("wf_r1", "achado da rodada 1")] }],
      findings: [finding({ id: "f1", title: "Bloqueio que o revisor abriu" })],
      log: [
        { at: 1, round: 1, who: "reviewer", text: "revisor fecha a rodada 1", items: [{ id: "f1", status: "open", isNew: true }] },
        { at: 2, round: 1, who: "author", text: "autor corrigiu", items: [{ id: "f1", status: "fixed", commit: "abc1234" }] },
        { at: 3, round: 2, who: "system", text: "Rodada 2 de 3: o revisor confere só o diff." },
      ],
    });

    it("cada rodada com agentes abre com a sua divisória, na ordem, com os agentes dela", async () => {
      const served = get.getMockImplementation()!;
      get.mockImplementation(async (url: string) => (url === "/cards/c1/review" ? { steps: [], review: current, working, fleet: [agentRun("wf_r2", "achado da rodada 2")] } : served(url)));
      open("aut", twoRounds());
      await loaded();
      const timeline = await screen.findByTestId("review-agents");
      await within(timeline).findByText("achado da rodada 2");
      const dividers = within(timeline).getAllByTestId("review-agents-round");
      expect(dividers.map((divider) => divider.textContent)).toEqual([expect.stringContaining("Rodada 1"), expect.stringContaining("Rodada 2")]);
      const order = ["Rodada 1", "achado da rodada 1", "Rodada 2", "achado da rodada 2"];
      const positions = order.map((text) => timeline.textContent!.indexOf(text));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((left, right) => left - right));
    });

    it("não mostra fala do revisor, do autor, do servidor nem cartão de achado", async () => {
      open("aut", twoRounds());
      await loaded();
      const timeline = await screen.findByTestId("review-agents");
      for (const text of ["revisor fecha a rodada 1", "autor corrigiu", "Rodada 2 de 3", "Bloqueio que o revisor abriu"]) {
        expect(timeline).not.toHaveTextContent(text);
      }
      expect(within(timeline).queryByTestId("finding")).toBeNull();
    });

    it("abre no fim da conversa dos agentes", async () => {
      const layoutHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function scrollHeightOf(this: HTMLElement) {
        return this.closest("[hidden]") ? 0 : 1000;
      });
      onTestFinished(() => layoutHeight.mockRestore());
      open("aut", twoRounds());
      await loaded();
      expect((await screen.findByTestId("review-agents")).scrollTop).toBe(1000);
    });

    it.each([
      ["com o revisor trabalhando", { author: false, reviewer: true }, "reviewing" as const],
      ["com ninguém trabalhando", { author: false, reviewer: false }, "fixing" as const],
    ])("revisão sem frota gravada, %s, diz que o revisor roda o /code-review, sem esperar frota nem ler conversa", async (_case, nowWorking, phase) => {
      working = nowWorking;
      open("aut", review({ phase, round: 1 }));
      await loaded();
      expect(screen.getByText("O revisor roda o /code-review da Anthropic; os achados aparecem na aba Achados.")).toBeInTheDocument();
      expect(screen.queryByText("Reunindo a frota de agentes")).toBeNull();
      expect(screen.queryByRole("status", { name: "Carregando a conversa" })).toBeNull();
      expect(get.mock.calls.filter(([url]) => String(url).includes("/review/conversation/"))).toEqual([]);
    });

    it("revisão com etapas mostra as etapas de cada lado, com o nome de quem revisa e de quem corrige, no lugar da frota, sem ler a conversa da frota", async () => {
      const base = get.getMockImplementation()!;
      const steps: WorkStepView[] = [
        { id: "s1", flow: { kind: "review", side: "reviewer" }, round: 1, kind: "codeReview", startedAt: 1_000, endedAt: 2_000, status: "done", summary: "3 achados" },
        { id: "s2", flow: { kind: "review", side: "author" }, round: 1, kind: "fixes", startedAt: 3_000, status: "running" },
      ];
      get.mockImplementation(async (url: string) => (url === "/cards/c1/review" ? { review: current, working, steps } : await base(url)));
      open("aut", twoRounds());
      await loaded();
      const agents = await screen.findByTestId("review-agents");
      expect(await within(agents).findByText("Revisor (mussa)")).toBeInTheDocument();
      expect(within(agents).getByText("Autor (albert)")).toBeInTheDocument();
      expect(within(agents).getAllByTestId("work-step").map((row) => row.textContent)).toEqual([
        expect.stringContaining("3 achados"), expect.stringContaining("Correções"),
      ]);
      expect(screen.queryByText("O revisor roda o /code-review da Anthropic; os achados aparecem na aba Achados.")).toBeNull();
      expect(within(agents).queryByText("achado da rodada 1")).toBeNull();
      expect(get.mock.calls.filter(([url]) => String(url).includes("/review/conversation/"))).toEqual([]);
    });
  });

  describe("Rodar os agentes de novo", () => {
    const openAgentsTab = async () => {
      await loaded();
      await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
    };

    it("com o PR pronto, quem revisa abre a rodada seguinte pelo botão", async () => {
      open("rev", review({ phase: "ready", round: 1, lastSubmitRound: 1 }));
      await openAgentsTab();
      expect(screen.getByText("Abre a rodada 2: os agentes leem o PR inteiro de novo, sem cancelar a revisão.")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Rodar os agentes de novo" }));
      expect(post).toHaveBeenCalledWith("/reviews/r1/rounds");
    });

    it("num impasse por falha antes de o revisor entregar a rodada, a dica diz que a mesma rodada roda de novo", async () => {
      open("rev", review({ phase: "impasse", impasseReason: "relay_failed", round: 2, lastSubmitRound: 1 }));
      await openAgentsTab();
      expect(screen.getByText("Abre a rodada 2: os agentes leem o PR inteiro de novo, sem cancelar a revisão.")).toBeInTheDocument();
    });

    it("com o autor corrigindo, o botão espera e diz por quê", async () => {
      open("rev", review({ phase: "fixing" }));
      await openAgentsTab();
      expect(screen.getByRole("button", { name: "Rodar os agentes de novo" })).toBeDisabled();
      expect(screen.getByText("O autor está corrigindo: libera quando ele terminar.")).toBeInTheDocument();
    });

    it("com o PR pronto e a IA do autor aplicando sugestões, o botão espera o autor", async () => {
      working = { author: true, reviewer: false };
      open("rev", review({ phase: "ready", round: 1, lastSubmitRound: 1 }));
      await openAgentsTab();
      expect(screen.getByRole("button", { name: "Rodar os agentes de novo" })).toBeDisabled();
      expect(screen.getByText("O autor está corrigindo: libera quando ele terminar.")).toBeInTheDocument();
    });

    it("com os agentes trabalhando, o botão espera e diz por quê", async () => {
      open("rev", review({ phase: "reviewing", round: 2, lastSubmitRound: 1 }));
      await openAgentsTab();
      expect(screen.getByRole("button", { name: "Rodar os agentes de novo" })).toBeDisabled();
      expect(screen.getByText("Os agentes estão trabalhando: libera quando terminarem.")).toBeInTheDocument();
    });

    it("o autor não vê o botão", async () => {
      open("aut", review({ phase: "ready", round: 1, lastSubmitRound: 1 }));
      await loaded();
      expect(screen.queryByRole("button", { name: "Rodar os agentes de novo" })).toBeNull();
    });
  });

  it("o painel tem as abas Agentes, Achados e Relatório", async () => {
    open("aut", review());
    await loaded();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Agentes", "Achados0", "Relatório"]);
  });

  describe("aba Relatório", () => {
    it("antes de o revisor entregar a primeira rodada, diz que o relatório sai quando a revisão terminar", async () => {
      open("aut", review({ phase: "reviewing", round: 1 }));
      await loaded();
      await userEvent.click(screen.getByRole("tab", { name: "Relatório" }));
      expect(screen.getByText("O relatório sai quando a revisão terminar")).toBeInTheDocument();
    });

    it("depois da rodada, mostra o veredito, cada assunto revisado e a história de cada rodada", async () => {
      const fleetRound = {
        runId: "wf_r1", name: "vibehub-pr-analysis", phases: ["Revisão", "Verificação"], total: 2, done: 2, at: 5, finished: true,
        agents: [
          { id: "a1", label: "revisão: security", phase: "Revisão", status: "done" as const, result: '{"findings":[{"title":"token no log"}]}' },
          { id: "a2", label: "verificação: security · token no log", phase: "Verificação", status: "done" as const, result: '{"confirmed":true}' },
        ],
      };
      open("aut", review({
        phase: "fixing", round: 1, lastSubmitRound: 1, fleet: [{ round: 1, runs: [fleetRound] }],
        findings: [finding({ id: "f1", title: "token no log" })],
        log: [
          { at: 1, round: 1, who: "reviewer", text: "Rodada 1:\n- token no log\n- rota sem `dono`", items: [{ id: "f1", status: "open", isNew: true }] },
          { at: 2, round: 1, who: "author", text: "1 corrigido", items: [{ id: "f1", status: "fixed", commit: "abc1234def" }] },
        ],
      }));
      await loaded();
      await userEvent.click(screen.getByRole("tab", { name: "Relatório" }));
      const report = screen.getByTestId("review-report");
      expect(within(report).getByTestId("review-report-verdict")).toHaveTextContent("Ainda não apto: 1 item bloqueia");
      expect(within(report).getByTestId("review-report-dimension-security")).toHaveTextContent("atenção · 1 confirmado");
      expect(within(report).getByTestId("review-report-dimension-tests")).toHaveTextContent("não rodou");
      const story = within(report).getByTestId("review-report-round-1");
      expect(within(story).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["token no log", "rota sem dono"]);
      expect(within(story).getByText("dono").tagName).toBe("CODE");
      expect(story).toHaveTextContent("1 bloqueia");
      expect(story).toHaveTextContent("albert (autor): corrigiu 1 (commit abc1234)");
    });

    it("revisão feita pelo /code-review, sem frota gravada, não mostra a grade de assuntos que nunca rodaram", async () => {
      open("aut", review({ phase: "fixing", round: 1, lastSubmitRound: 1, findings: [finding({ id: "f1", title: "token no log" })] }));
      await loaded();
      await userEvent.click(screen.getByRole("tab", { name: "Relatório" }));
      const report = screen.getByTestId("review-report");
      expect(within(report).getByTestId("review-report-verdict")).toHaveTextContent("Ainda não apto: 1 item bloqueia");
      expect(within(report).queryByTestId("review-report-dimension-tests")).toBeNull();
      expect(within(report).queryByText("Assuntos revisados na última rodada com agentes")).toBeNull();
    });
  });

  it("sem co-autor o papel não aparece", async () => {
    open("rev", review());
    await loaded();
    expect(within(screen.getByTestId("review-roles")).queryByText("Co-autor")).toBeNull();
  });

  it("a barra tem 3 segmentos, os da rodada e antes preenchidos", async () => {
    open("rev", review({ round: 2 }));
    await loaded();
    const steps = within(screen.getByTestId("review-steps")).getAllByTestId("review-step");
    expect(steps.map((s) => s.getAttribute("data-state"))).toEqual(["done", "current", "todo"]);
  });

  it("na rodada pedida no painel além das 3 automáticas, a barra ganha o segmento dela", async () => {
    open("rev", review({ round: 4 }));
    await loaded();
    const steps = within(screen.getByTestId("review-steps")).getAllByTestId("review-step");
    expect(steps.map((step) => step.getAttribute("data-state"))).toEqual(["done", "done", "done", "current"]);
    expect(screen.getByTestId("review-steps")).toHaveAccessibleName("Rodada 4, além das 3 automáticas");
  });

  it("cada grupo diz em palavras o que aquele tipo é e quantos estão pendentes", async () => {
    open("rev", review({
      phase: "reviewing",
      findings: [
        finding({ id: "a" }),
        finding({ id: "b", status: "fixed" }),
        finding({ id: "c", severity: "suggestion" }),
        finding({ id: "d", severity: "refuted" }),
      ],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    const blocking = screen.getAllByTestId("finding-group").find((g) => g.getAttribute("data-severity") === "blocking")!;
    expect(within(blocking).getByRole("heading")).toHaveTextContent("Bloqueiam o merge (1)");
    expect(within(blocking).getByText(/Impedem o merge até serem corrigidos/)).toBeInTheDocument();
    const suggestions = screen.getAllByTestId("finding-group").find((g) => g.getAttribute("data-severity") === "suggestion")!;
    expect(within(suggestions).getByText(/Melhorias que não impedem o merge/)).toBeInTheDocument();
    // no count line with little dots nor an all-caps label
    expect(screen.queryByText(/ · /)).toBeNull();
  });

  it("caso real (PR #633): o resumo diz que os 49 em pé são 37 com o revisor humano (32 travados e 5 dúvidas) e 12 sem resposta do autor", async () => {
    const stuck = Array.from({ length: 32 }, (_, index) => finding({ id: `b${index}`, title: `Travado ${index}` }));
    const questions = Array.from({ length: 5 }, (_, index) => finding({ id: `q${index}`, severity: "question", title: `Dúvida ${index}` }));
    const withAuthor = Array.from({ length: 12 }, (_, index) => finding({ id: `i${index}`, severity: "improvement", title: `Melhoria ${index}` }));
    const claimed = finding({ id: "c", status: "fixed", title: "Autor diz que corrigiu" });
    const confirmed = finding({ id: "x", status: "fixed", title: "Conferido" });
    open("rev", review({
      phase: "impasse", round: 3, impasseReason: "rodadas",
      findings: [...stuck, ...questions, ...withAuthor, claimed, confirmed],
      log: [
        { at: 1, round: 3, who: "reviewer", text: "r3", items: [{ id: "x", status: "fixed" }, { id: "b0", status: "open", isNew: true }] },
        { at: 2, round: 3, who: "author", text: "a3", items: [{ id: "c", status: "fixed" }] },
      ],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));

    const summary = screen.getByTestId("findings-summary");
    expect(summary).toHaveTextContent("49 em pé");
    expect(summary).toHaveTextContent("37 com o revisor humano");
    expect(summary).toHaveTextContent("32 bloqueantes travados e 5 dúvidas");
    expect(summary).toHaveTextContent("12 sem resposta do autor");
    expect(summary).toHaveTextContent("1 novo nesta conferência");
    expect(summary).toHaveTextContent("Fora da conta: 1 corrigido pelo autor, aguardando o revisor conferir; 1 corrigido e conferido");
  });

  it.each([
    ["com bloqueante travado, as dúvidas aparecem à parte", [finding({ id: "b" }), finding({ id: "q", severity: "question" })], "O impasse precisa da sua decisão em 1 item travado e 1 dúvida"],
    ["só com dúvida, o aviso fala de dúvida, não de item travado", [finding({ id: "q", severity: "question" })], "Precisa da sua decisão: 1 dúvida do revisor"],
  ])("caso real (PR #633): no impasse, dúvida não é contada como item travado — %s", async (_case, findings, text) => {
    open("rev", review({ phase: "impasse", round: 3, impasseReason: "rodadas", findings }));
    await loaded();

    expect(screen.getByTestId("decision-banner")).toHaveTextContent(text);
  });

  it("cada achado diz onde nasceu e de quem é a vez", async () => {
    open("rev", review({
      phase: "fixing", round: 3,
      findings: [
        finding({ id: "f64", title: "Pendente órfão", introducedInRound: 3, introducedAtSha: "7b0cb738b".padEnd(40, "0") }),
        finding({ id: "f21", severity: "improvement", title: "Lookup por coleção", authorReply: "feito" }),
      ],
      log: [
        { at: 1, round: 3, who: "reviewer", text: "r3", items: [{ id: "f21", status: "open", isNew: true }] },
        { at: 2, round: 3, who: "author", text: "a3", items: [{ id: "f21", status: "fixed" }] },
        { at: 3, round: 3, who: "reviewer", text: "r3b", items: [{ id: "f64", status: "open", isNew: true }] },
      ],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    const findingCard = (title: string) =>
      screen.getAllByText(title).map((element) => element.closest("[data-testid=finding]")).find((card) => card !== null) as HTMLElement;

    expect(within(findingCard("Pendente órfão")).getByTestId("finding-origin")).toHaveTextContent(
      "Nasceu na rodada 3, conferência extra 1, no commit 7b0cb73. Sem resposta do autor.",
    );
    expect(within(findingCard("Lookup por coleção")).getByTestId("finding-origin")).toHaveTextContent(
      "Nasceu na rodada 1. Respondido pelo autor, aguardando o revisor.",
    );
  });

  it("melhoria tem grupo próprio, que a IA do autor aplica sozinha, sem escolha de ninguém", async () => {
    open("rev", review({ phase: "reviewing", findings: [finding({ id: "c", severity: "improvement", title: "Extrai o laço" }), finding({ id: "d", severity: "question" })] }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.getAllByTestId("finding-group").map((g) => g.getAttribute("data-severity"))).toEqual(["question", "improvement"]);
    const improvement = screen.getAllByTestId("finding-group").find((g) => g.getAttribute("data-severity") === "improvement")!;
    expect(within(improvement).getByText(/A IA do autor aplica sozinha/)).toBeInTheDocument();
    expect(within(improvement).queryByRole("radio")).toBeNull();
  });

  it("achado derrubado não conta como pendente nem aparece 'aberto': vai para os resolvidos", async () => {
    open("rev", review({ phase: "ready", findings: [finding({ id: "d", severity: "refuted", title: "CONTRIBUTING contradiz" })] }));
    await loaded();
    const tab = screen.getByRole("tab", { name: /Achados/ });
    expect(tab).toHaveTextContent("0");
    await userEvent.click(tab);
    expect(screen.queryAllByTestId("finding-group")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: /Resolvidos \(1\)/ }));
    const card = within(screen.getByTestId("findings-resolved")).getByTestId("finding");
    expect(card).toHaveTextContent("CONTRIBUTING contradiz");
    expect(within(card).queryByText("aberto")).toBeNull();
  });

  it("cada achado mostra severidade, título, arquivo:linha, prova, status e commit curto", async () => {
    open("rev", review({
      findings: [
        finding({
          title: "Aba volta e busca 2x", file: "src/useInvalidacao.ts", line: 96, status: "fixed",
          proof: { kind: "failing_test", ref: "useInvalidacao.test.ts:96" }, commit: "16235d5abcdef0123456789",
        }),
        finding({ id: "f2", severity: "suggestion", title: "Título do teste", proof: { kind: "rule", ref: "simplicidade.md §5" } }),
        finding({ id: "f3", severity: "question", title: "Faz sentido?", proof: { kind: "scenario", ref: "venda sem estoque" } }),
      ],
    }));
    await loaded();
    await openResolved();

    const row = screen.getByText("Aba volta e busca 2x").closest("[data-testid=finding]") as HTMLElement;
    expect(within(row).getByText("bloqueia")).toBeInTheDocument();
    expect(within(row).getByText("src/useInvalidacao.ts:96")).toBeInTheDocument();
    expect(within(row).getByText("teste falha")).toBeInTheDocument();
    expect(within(row).getByText("useInvalidacao.test.ts:96")).toBeInTheDocument();
    expect(within(row).getByText("corrigido")).toBeInTheDocument();
    expect(within(row).getByText("16235d5")).toBeInTheDocument();

    const second = screen.getByText("Título do teste").closest("[data-testid=finding]") as HTMLElement;
    expect(within(second).getByText("sugestão")).toBeInTheDocument();
    expect(within(second).getByText("regra")).toBeInTheDocument();
    expect(within(second).queryByText("aberto")).toBeNull();
    const third = screen.getByText("Faz sentido?").closest("[data-testid=finding]") as HTMLElement;
    expect(within(third).getByText("dúvida")).toBeInTheDocument();
    expect(within(third).getByText("cenário")).toBeInTheDocument();
  });

  it("sugestão que o autor não vai aplicar aparece como tal, e o cabeçalho mostra o commit revisado e o atual quando o PR andou", async () => {
    open("aut", review({
      phase: "ready", reviewedSha: "a".repeat(40), prHeadSha: "b".repeat(40),
      findings: [finding({ id: "s1", severity: "suggestion", status: "wontfix", title: "trocar a lib", authorReply: "fora do escopo" })],
    }));
    await loaded();
    await openResolved();
    expect(within(screen.getByTestId("finding")).getByText("não vai aplicar")).toBeInTheDocument();
    const commits = screen.getByTestId("review-commits");
    expect(commits).toHaveTextContent("commit revisado aaaaaaa");
    expect(commits).toHaveTextContent("o PR andou depois da revisão e está em bbbbbbb");
  });

  it("PR no mesmo commit da revisão: só o commit revisado, sem aviso", async () => {
    open("aut", review({ phase: "ready", reviewedSha: "a".repeat(40), prHeadSha: "a".repeat(40) }));
    await loaded();
    expect(screen.getByTestId("review-commits")).not.toHaveTextContent("andou");
  });

  it.each([
    ["reviewing", undefined, "O revisor ainda está lendo o PR. Os achados aparecem aqui quando ele fechar a rodada."],
    ["ready", 1, "O revisor não apontou nenhum achado neste PR."],
    ["merged", 1, "O revisor não apontou nenhum achado neste PR."],
    ["cancelled", undefined, "A revisão foi cancelada antes de o revisor entregar a rodada."],
    ["impasse", undefined, "O revisor parou antes de entregar a rodada: nenhum achado foi registrado."],
    ["merged", undefined, "O revisor parou antes de entregar a rodada: nenhum achado foi registrado."],
  ] as const)("sem achado na fase %s (rodada entregue: %s), a aba só diz que o PR saiu limpo se o revisor entregou a rodada", async (phase, lastSubmitRound, text) => {
    open("rev", review({ phase, lastSubmitRound, findings: [] }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.getByTestId("findings-empty")).toHaveTextContent(text);
  });

  it("os status que mudaram têm o seu texto; o 'aberto' de todo item pendente não se repete em cada card", async () => {
    const statuses: [Finding["status"], string][] = [
      ["fixed", "corrigido"], ["contested", "contestado"],
      ["accepted_risk", "risco aceito"], ["dropped", "descartado"],
    ];
    open("aut", review({
      findings: [
        ...statuses.map(([status], i) => finding({ id: `s${i}`, title: `item ${status}`, status, severity: "suggestion" })),
        finding({ id: "o", title: "item open", status: "open", severity: "suggestion" }),
      ],
    }));
    await loaded();
    await openResolved();
    for (const [status, label] of statuses) {
      const row = screen.getByText(`item ${status}`).closest("[data-testid=finding]") as HTMLElement;
      expect(within(row).getByText(label)).toBeInTheDocument();
    }
    const openRow = screen.getByText("item open").closest("[data-testid=finding]") as HTMLElement;
    expect(within(openRow).queryByText("aberto")).toBeNull();
  });

  it("achado derrubado aparece riscado", async () => {
    open("rev", review({
      findings: [
        finding({ id: "a", title: "Bloqueio real" }),
        finding({ id: "e", severity: "refuted", status: "dropped", title: "Link abrir entrada" }),
      ],
    }));
    await loaded();
    await openResolved();

    const row = screen.getByText("Link abrir entrada").closest("[data-testid=finding]") as HTMLElement;
    expect(within(row).getByText("derrubado")).toBeInTheDocument();
    expect(screen.getByText("Link abrir entrada")).toHaveClass("line-through");
    // Only the overturned one is struck through.
    expect(screen.getByText("Bloqueio real")).not.toHaveClass("line-through");
  });

  it("o que uma pessoa já decidiu sai de pendente e do contador e espera o autor no grupo 'Com o autor'", async () => {
    open("rev", review({
      findings: [
        finding({ id: "q1", severity: "question", title: "Dúvida respondida", humanDecision: "block", humanAnswer: "Opção 2" }),
        finding({ id: "s1", severity: "suggestion", title: "Sugestão pedida", requested: { by: "mussa", at: 1 } }),
        finding({ id: "b1", title: "Bloqueio sem decisão" }),
      ],
    }));
    await loaded();
    const findingsTab = screen.getByRole("tab", { name: /Achados/ });
    expect(within(findingsTab).getByTitle(/Em pé/)).toHaveTextContent("1");
    await userEvent.click(findingsTab);

    const withAuthor = screen.getAllByTestId("finding-group").find((group) => group.dataset.severity === "withAuthor")!;
    expect(within(withAuthor).getByText("Com o autor")).toBeInTheDocument();
    expect(within(withAuthor).getByText("Dúvida respondida")).toBeInTheDocument();
    expect(within(withAuthor).getByText("Sugestão pedida")).toBeInTheDocument();
    const severityGroups = screen.getAllByTestId("finding-group").filter((group) => group !== withAuthor);
    expect(severityGroups.map((group) => group.dataset.severity)).toEqual(["blocking"]);
    expect(screen.getByText("1 em pé")).toBeInTheDocument();
  });

  it("no impasse, o travado mantido sem ordem ao autor continua em pé: ninguém está aplicando", async () => {
    open("rev", review({ phase: "impasse", lastSubmitRound: 2, findings: [finding({ id: "b1", title: "Travado mantido", humanDecision: "keep" })] }));
    await loaded();
    const findingsTab = screen.getByRole("tab", { name: /Achados/ });
    expect(within(findingsTab).getByTitle(/Em pé/)).toHaveTextContent("1");
    await userEvent.click(findingsTab);

    const groups = screen.getAllByTestId("finding-group").map((group) => group.dataset.severity);
    expect(groups).toEqual(["blocking"]);
  });

  it("as respostas ficam recolhidas sob a linha e abrem ao clicar", async () => {
    open("aut", review({
      findings: [finding({ authorReply: "Contesto: já está no padrão.", reviewerReply: "Conferindo contra o guia." })],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.queryByText("Contesto: já está no padrão.")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /respostas/ }));

    expect(screen.getByText("Contesto: já está no padrão.")).toBeInTheDocument();
    expect(screen.getByText("Conferindo contra o guia.")).toBeInTheDocument();
  });

  it("achado sem resposta não oferece o recolhido", async () => {
    open("aut", review({ findings: [finding()] }));
    await loaded();
    expect(screen.queryByRole("button", { name: /respostas/ })).toBeNull();
  });

  it("sem frota de agentes, abre em Achados com a lista agrupada, e a aba Agentes fica montada", async () => {
    open("aut", review({
      findings: [finding({ id: "f1", title: "Bloqueio A" }), finding({ id: "f2", severity: "suggestion", title: "Sugestão B" })],
      log: [{ at: 1, round: 1, who: "reviewer", text: "achei duas coisas" }],
    }));
    await loaded();
    expect(screen.getByRole("tab", { name: /Achados/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByTestId("finding-group").map((group) => group.getAttribute("data-severity"))).toEqual(["blocking", "suggestion"]);
    expect(screen.getByTestId("review-agents")).toBeInTheDocument();
  });

  it("revisão antiga com frota abre em Agentes mesmo quando quem olha tem uma decisão a tomar, e o Decidir agora leva aos Achados", async () => {
    const persistedRun = {
      runId: "wf_old", name: "vibehub-pr-analysis", phases: ["Revisão"], total: 1, done: 1, at: 5, finished: true,
      agents: [{ id: "wf_old-a", label: "revisão: correctness", phase: "Revisão", model: "sonnet", status: "done" as const, endedAt: 1, toolCount: 1,
        result: JSON.stringify({ findings: [{ title: "dúvida" }] }) }],
    };
    open("rev", review({
      phase: "reviewing", lastSubmitRound: 2, fleet: [{ round: 1, runs: [persistedRun] }],
      findings: [finding({ id: "q1", severity: "question", title: "dúvida" })],
    }));
    await loaded();
    expect(screen.getByRole("tab", { name: /Agentes/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("button", { name: "Decidir agora" }));
    expect(screen.getByRole("tab", { name: /Achados/ })).toHaveAttribute("aria-selected", "true");
  });

  it("Abrir no GitHub leva ao PR e fechar chama onClose", async () => {
    const { onClose } = open("aut", review());
    await loaded();
    expect(screen.getByRole("link", { name: "Abrir no GitHub" })).toHaveAttribute("href", "https://github.com/acme/erp/pull/553");

    await userEvent.click(screen.getByRole("button", { name: "Fechar" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("abre a sessão do revisor (o card escondido) e o diff do PR numa aba nova", async () => {
    open("rev", review({ projectId: "p1", reviewerCardId: "rc1" }));
    await loaded();
    // The reviewer's card is not on the board: this link is the only way to its terminal.
    const session = screen.getByRole("link", { name: "Abrir sessão do revisor" });
    expect(session).toHaveAttribute("href", "/?project=p1&card=rc1");
    const diff = screen.getByRole("link", { name: "Ver diff" });
    expect(diff).toHaveAttribute("href", "https://github.com/acme/erp/pull/553/files");
    expect(diff).toHaveAttribute("target", "_blank");
    expect(diff).toHaveAttribute("rel", "noreferrer");
  });

  it("revisão encerrada não leva mais à sessão do revisor (o card dele vai pra done e some); o diff fica", async () => {
    for (const phase of ["merged", "cancelled"] as const) {
      open("rev", review({ phase }));
      await loaded();
      expect(screen.queryByRole("link", { name: "Abrir sessão do revisor" })).toBeNull();
      expect(screen.getByRole("link", { name: "Ver diff" })).toBeInTheDocument();
      cleanup();
    }
  });

  it("sem revisão no card diz isso, sem botão nenhum de ação", async () => {
    open("rev", null);
    expect(await screen.findByText("Este card ainda não tem revisão de PR.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar revisão" })).toBeNull();
  });

  it("revisão que não carrega mostra o erro", async () => {
    me = "rev";
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: USERS.rev };
      if (url === "/setup/state") return setupState();
      throw new Error("down");
    });
    renderApp(<ReviewPanel cardId="c1" onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não deu pra carregar a revisão");
  });

  it("revisão cancelada ou mergeada mostra o estado e nenhuma ação", async () => {
    open("mer", review({ phase: "cancelled" }));
    await loaded();
    expect(screen.getByText("Revisão cancelada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mergear|Cancelar revisão|Tentar de novo/ })).toBeNull();
    cleanup();

    open("mer", review({ phase: "merged" }));
    await loaded();
    expect(screen.getByText("Mergeado na dev")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mergear na|Cancelar revisão|Tentar de novo/ })).toBeNull();
  });
});

describe("ReviewPanel — merge", () => {
  it("merge aparece pra quem tem papel na revisão e só em ready", async () => {
    open("mer", review({ phase: "ready" }));
    await loaded();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeInTheDocument();
    cleanup();

    // In any other phase, not even the assignee sees it.
    for (const phase of ["reviewing", "fixing", "impasse", "merged"] as const) {
      open("mer", review({ phase }));
      await loaded();
      expect(screen.queryByRole("button", { name: /Mergear na/ })).toBeNull();
      cleanup();
    }

    // In ready, reviewer, author and co-author see it too: the work goes on without the assignee
    // (production, 2026-11-09). The owner with no role in the review does not.
    for (const who of ["rev", "aut", "co"] as const) {
      open(who, review({ phase: "ready", coauthorUserId: "u-co" }));
      await loaded();
      expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeInTheDocument();
      cleanup();
    }
    open("own", review({ phase: "ready", coauthorUserId: "u-co" }));
    await loaded();
    expect(screen.queryByRole("button", { name: /Mergear na/ })).toBeNull();
  });

  it("o botão leva a base na etiqueta e manda o POST do merge", async () => {
    open("mer", review({ phase: "ready", base: "prod" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na prod" }));

    expect(post).toHaveBeenCalledWith("/reviews/r1/merge");
  });

  it("merge pendente mostra Mergeando e trata head_moved", async () => {
    let refuse: (e: unknown) => void = () => {};
    post.mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
    open("mer", review({ phase: "ready" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    // Pending: the button changes its text and does not accept another click.
    const pending = await screen.findByRole("button", { name: "Mergeando…" });
    expect(pending).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Mergear na dev" })).toBeNull();

    // The server sent the review back to check what changed (round 3 of 3 -> here, reviewing).
    refuse(failure(409, {
      error: "o PR andou depois do pronto", reason: "head_moved", review: review({ phase: "reviewing", round: 2 }),
    }));

    expect(await screen.findByText("Houve push depois da revisão — a revisão voltou pra conferir o que mudou.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mergeando…" })).toBeNull();
    // The review went back: there is no merge to do anymore.
    expect(screen.queryByRole("button", { name: /Mergear na/ })).toBeNull();
    expect(screen.getByText("rodada 2/3")).toBeInTheDocument();
  });

  it("enquanto o merge está pendente o painel continua lendo a revisão", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockImplementation(() => new Promise(() => {}));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));
    await screen.findByRole("button", { name: "Mergeando…" });

    const before = reviewGets;
    await tick(3_100);
    await tick(3_100);

    expect(reviewGets).toBeGreaterThanOrEqual(before + 2);
  });

  it("a conexão cai no merge mas a fase vira merged: mostra sucesso, não erro", async () => {
    post.mockRejectedValue(failure(undefined));
    open("mer", review({ phase: "ready" }));
    await loaded();

    // The merge went through on the server while the request got lost along the way.
    current = review({ phase: "merged" });
    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("PR #553 mergeado na dev"));
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /Mergear na|Mergeando/ })).toBeNull();
  });

  it("timeout do proxy (504) com a fase ainda em ready avisa que está conferindo e segue lendo", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(failure(504, "Gateway Time-out"));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByText(/A conexão caiu antes da resposta do merge/)).toBeInTheDocument();
    const before = reviewGets;
    // The merge finished later: the next read brings merged and the warning gives way to success.
    current = review({ phase: "merged" });
    await tick(3_100);

    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    expect(reviewGets).toBeGreaterThan(before);
    expect(screen.queryByText(/A conexão caiu antes da resposta do merge/)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("409 merging continua conferindo e mostra sucesso quando o merge termina", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(failure(409, { error: "merge já em andamento", reason: "merging" }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    // A merge is already running on the server: neither an error nor a free button. It keeps checking.
    expect(await screen.findByText(/O merge já está em andamento/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();

    // It keeps reading: the phase is still ready, and the merge finishes on the server.
    const before = reviewGets;
    await tick(3_100);
    expect(reviewGets).toBeGreaterThan(before);
    current = review({ phase: "merged" });
    await tick(3_100);

    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("PR #553 mergeado na dev");
    expect(screen.queryByText(/O merge já está em andamento/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Mergear na|Mergeando/ })).toBeNull();
  });

  it.each([
    ["conexão perdida (504)", () => failure(504, "Gateway Time-out")],
    ["409 merging", () => failure(409, { error: "merge já em andamento", reason: "merging" })],
  ])("espera sem confirmação (%s): o botão fica desabilitado até a fase mudar", async (_name, error) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(error());
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    const waiting = await screen.findByRole("button", { name: "Mergeando…" });
    expect(waiting).toBeDisabled();
    await tick(3_100);
    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
  });

  it.each([
    ["conexão perdida (504)", () => failure(504, "Gateway Time-out")],
    ["409 merging", () => failure(409, { error: "merge já em andamento", reason: "merging" })],
  ])("depois de 16 min sem merged (%s) a espera acaba: botão volta e o painel manda conferir no GitHub", async (_name, error) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(error());
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));
    await screen.findByRole("button", { name: "Mergeando…" });

    // Antes do limite continua esperando.
    await tick(15 * 60_000);
    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();

    await tick(2 * 60_000);

    expect(await screen.findByRole("alert")).toHaveTextContent("Não deu pra confirmar o merge — confira no GitHub");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
    // No false success if a merged shows up later (nobody is checking anymore).
    current = review({ phase: "merged" });
    await tick(10_100);
    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("deploy no meio do merge: a conexão cai, o servidor novo diz que nenhum merge roda e o botão volta na hora", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    merging = false;
    post.mockRejectedValue(failure(undefined));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    // The process running the merge died in the deploy: the next read says nothing is running and the PR
    // stays in ready. It does not wait the 16 min: it says what happened and gives the button back.
    expect(await screen.findByRole("alert")).toHaveTextContent("O merge parou no servidor antes de terminar");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("504 com o merge ainda rodando no servidor: segue esperando, e solta quando ele para sem mergear", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    merging = true;
    post.mockRejectedValue(failure(504, "Gateway Time-out"));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByText(/A conexão caiu antes da resposta do merge/)).toBeInTheDocument();
    await tick(3_100);
    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();

    // The merge stopped on the server (red gate, deploy) and the PR was not merged.
    merging = false;
    await tick(3_100);
    expect(await screen.findByRole("alert")).toHaveTextContent("O merge parou no servidor antes de terminar");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
  });

  it("merge que saiu no GitHub mas a leitura disse parado: o merged que vem depois é anunciado, sem afirmar que não mergeou", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    merging = false;
    post.mockRejectedValue(failure(undefined));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    const stopped = await screen.findByRole("alert");
    expect(stopped).toHaveTextContent("O merge parou no servidor antes de terminar");
    expect(stopped).not.toHaveTextContent(/não foi mergeado/);
    // The check against GitHub finds the PR merged: that is the success of that click.
    current = review({ phase: "merged" });
    await tick(10_100);

    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("PR #553 mergeado na dev"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("só leitura do servidor decide: uma ação que regrava a revisão no cache não conta como 'nenhum merge rodando'", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    merging = false;
    // An open suggestion: the merger decides while waiting for the merge.
    const withSuggestion = review({
      phase: "ready", findings: [finding({ severity: "suggestion", title: "renomear", recommendation: { choice: "fix", reason: "nome claro" } })],
    });
    post.mockImplementation(async (url: string) => {
      if (url.endsWith("/merge")) throw failure(409, { error: "merge já em andamento", reason: "merging" });
      return { steps: [], review: current };
    });
    open("mer", withSuggestion);
    await loaded();
    // From here on the server no longer answers the review reads (slow, in the middle of the merge).
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => (url === "/cards/c1/review" ? new Promise(() => {}) : await base(url)));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));
    expect(await screen.findByText(/O merge já está em andamento/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /Achados/ }));
    await user.click(screen.getByRole("button", { name: /Seguir as recomendações e enviar/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/reviews/r1/suggestions", expect.anything()));
    await tick(3_100);

    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByText(/O merge parou no servidor/)).toBeNull();
  });

  it("a leitura de antes do clique (sem merge rodando) não solta o botão: só uma leitura nova decide", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    merging = false;
    post.mockRejectedValue(failure(409, { error: "merge já em andamento", reason: "merging" }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    // The server starts saying a merge is running (the other click's) — but the cached read is still the old one.
    merging = true;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByText(/O merge já está em andamento/)).toBeInTheDocument();
    await tick(3_100);
    expect(screen.getByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("repo sem verify:changed: o painel diz que falta o script e o Mergear fica travado, sem falar de testes que rodaram de novo", async () => {
    const sha = "a".repeat(40);
    open("mer", review({
      phase: "ready", reviewedSha: sha,
      mergeGate: { sha, state: "failed", output: "o repositório não tem o script verify:changed", at: 1, failures: 1, exhausted: true, noVerifyScript: true },
    }));
    await loaded();
    expect(screen.getByText("Repo sem verify:changed")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Adicione o script verify:changed ao package.json");
    expect(screen.getByRole("alert")).not.toHaveTextContent("rodarem de novo sozinhos");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
  });

  it("caso real (PR #215): gate vermelho esgotado no commit aprovado — a falha aparece e o Mergear fica travado; Tentar de novo libera", async () => {
    const sha = "a".repeat(40);
    open("mer", review({
      phase: "ready", reviewedSha: sha,
      mergeGate: { sha, state: "failed", output: "dependência faltando na worktree (@vitejs/plugin-react)", at: 1, failures: 4, exhausted: true },
    }));
    await loaded();
    expect(screen.getByText("testes do merge falharam")).toBeInTheDocument();
    expect(screen.queryByText("pronto pra merge")).toBeNull();
    expect(screen.getByText(/mas os testes do merge seguem falhando/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("rodarem de novo sozinhos 3 vezes");
    expect(screen.getByRole("alert")).toHaveTextContent("@vitejs/plugin-react");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeEnabled();
  });

  it("caso real (PR #218): gate vermelho que a IA do autor está corrigindo — aviso calmo, sem alerta vermelho, saída recolhida e Mergear travado", async () => {
    const sha = "a".repeat(40);
    open("mer", review({
      phase: "ready", reviewedSha: sha,
      mergeGate: { sha, state: "failed", output: "FAIL src/services/apps/backup.test.ts", at: 1, failures: 2 },
    }));
    await loaded();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("IA corrigindo os testes")).toBeInTheDocument();
    expect(screen.getByText(/a IA do autor está corrigindo e eles rodam de novo sozinhos \(tentativa 2 de 3\)/)).toBeInTheDocument();
    expect(screen.getByText("Ver saída dos testes")).toBeInTheDocument();
    expect(screen.getByText("FAIL src/services/apps/backup.test.ts")).not.toBeVisible();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
  });

  it("caso real (PR #342): pronta com o PR em conflito com a base — diz o conflito em vez de testes vermelhos, sem alerta, e o Mergear fica travado", async () => {
    const sha = "a".repeat(40);
    open("mer", review({
      phase: "ready", reviewedSha: sha,
      mergeGate: { sha, state: "failed", output: "o PR tem conflito com dev: o merge commit não sai limpo", at: 1, failures: 1, conflict: true },
    }));
    await loaded();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("IA trazendo a base")).toBeInTheDocument();
    expect(screen.queryByText("IA corrigindo os testes")).toBeNull();
    expect(screen.getByText("Revisão aprovada; o PR está em conflito com a base e a IA do autor está trazendo a base para a branch.")).toBeInTheDocument();
    expect(screen.getByText("O PR está em conflito com dev: a IA do autor está trazendo dev para a branch, e a revisão confere o que entrar antes do merge.")).toBeInTheDocument();
    expect(screen.queryByText("Ver saída dos testes")).toBeNull();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
  });

  it("conflito que a IA do autor não resolveu depois das ordens que recebe sozinha: alerta que o merge espera uma pessoa trazer a base, sem prometer a IA trazendo", async () => {
    const sha = "a".repeat(40);
    open("mer", review({
      phase: "ready", reviewedSha: sha,
      mergeGate: { sha, state: "failed", output: "o PR tem conflito com dev: o merge commit não sai limpo", at: 1, failures: 4, conflict: true, exhausted: true },
    }));
    await loaded();
    expect(screen.queryByText("IA trazendo a base")).toBeNull();
    expect(screen.queryByText(/a IA do autor está trazendo/)).toBeNull();
    expect(screen.getByText("conflito com a base")).toBeInTheDocument();
    expect(screen.getByText("Revisão aprovada, mas o PR segue em conflito com a base e a IA do autor não conseguiu trazê-la: o merge espera alguém trazer a base para a branch.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("O PR segue em conflito com dev depois de 3 ordens à IA do autor. Traga dev para a branch e suba, ou use \"Tentar de novo\" para a IA do autor tentar outra vez.");
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
  });

  it("gate rodando no commit aprovado: o Mergear espera; verde, ou de um commit antigo, não segura", async () => {
    const sha = "a".repeat(40);
    open("mer", review({ phase: "ready", reviewedSha: sha, mergeGate: { sha, state: "running", at: 1 } }));
    await loaded();
    expect(screen.getByText(/Rodando os testes do merge no commit aprovado/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
    cleanup();
    open("mer", review({ phase: "ready", reviewedSha: sha, mergeGate: { sha, state: "passed", at: 1 } }));
    await loaded();
    expect(screen.queryByText(/Rodando os testes do merge/)).toBeNull();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
  });

  it("cancelar e tentar de novo ficam desabilitados com o merge pendente e sem confirmação", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The one responsible for the merge: sees Mergear, Tentar de novo (Approve pending) and Cancelar.
    let lose: (e: unknown) => void = () => {};
    post.mockImplementation(() => new Promise((_, reject) => { lose = reject; }));
    open("mer", review({ phase: "ready", approvePending: true }));
    await loaded();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeEnabled();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));

    // Pendente.
    await screen.findByRole("button", { name: "Mergeando…" });
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeDisabled();

    // Lost answer: still unconfirmed, still disabled.
    await act(async () => { lose(failure(undefined)); });
    await screen.findByText(/A conexão caiu antes da resposta do merge/);
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeDisabled();
  });

  it("o aviso de head_moved some quando a fase ou a rodada mudam, e fica enquanto nada muda", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(failure(409, {
      error: "o PR andou", reason: "head_moved", review: review({ phase: "reviewing", round: 2 }),
    }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));
    const notice = "Houve push depois da revisão — a revisão voltou pra conferir o que mudou.";
    expect(await screen.findByText(notice)).toBeInTheDocument();

    // Nothing changed in the next read (reviewing, round 2): the warning stays.
    current = review({ phase: "reviewing", round: 2 });
    await tick(3_100);
    expect(screen.getByText(notice)).toBeInTheDocument();

    // The phase changes (the author fixes): the warning goes away.
    current = review({ phase: "fixing", round: 2 });
    await tick(3_100);
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  it("o aviso de head_moved também sai quando só a rodada muda", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post.mockRejectedValue(failure(409, {
      error: "o PR andou", reason: "head_moved", review: review({ phase: "reviewing", round: 2 }),
    }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Mergear na dev" }));
    const notice = "Houve push depois da revisão — a revisão voltou pra conferir o que mudou.";
    await screen.findByText(notice);

    current = review({ phase: "reviewing", round: 3 });
    await tick(3_100);

    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  it("recusa com o log inteiro do gate fica numa caixa de altura limitada, sem cobrir as abas", async () => {
    const log = Array.from({ length: 200 }, (_, i) => `[TESTE] Índice ${i} recusado pelo Mongo: interrupted at shutdown`).join("\n");
    post.mockRejectedValueOnce(failure(409, { error: `gate vermelho\n${log}`, reason: "gate" }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("gate vermelho");
    expect(alert).toHaveClass("max-h-28", "overflow-y-auto", "whitespace-pre-wrap", "break-words");
  });

  it("a recusa do merge some quando a fase da revisão muda", async () => {
    post.mockRejectedValueOnce(failure(409, { error: "gate vermelho: 2 testes falharam", reason: "gate" }));
    open("mer", review({ phase: "ready" }));
    await loaded();
    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("gate vermelho");

    // Nothing changed yet: it stays. Then the assignee cancels and the phase changes.
    expect(screen.getByRole("alert")).toBeInTheDocument();
    post.mockResolvedValueOnce({ review: review({ phase: "cancelled" }) });
    await userEvent.click(screen.getByRole("button", { name: "Cancelar revisão" }));

    expect(await screen.findByText("Revisão cancelada")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("recusa do servidor aparece como erro e o botão volta", async () => {
    post.mockRejectedValue(failure(400, { error: "merger_sem_github: sem conexão", reason: "merger_sem_github" }));
    open("mer", review({ phase: "ready" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Você não tem uma conexão GitHub própria no vibehub");
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
  });

  it("merge recusado por conflito com a base diz o conflito em palavras, nunca a saída do gh", async () => {
    post.mockRejectedValue(failure(409, { error: "o PR tem conflito com dev: o merge commit não sai limpo", reason: "conflict" }));
    open("mer", review({ phase: "ready" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "O merge não saiu: o PR está em conflito com a base. A IA do autor recebeu a ordem de trazer a base para a branch.",
    );
  });

  it("gate vermelho mostra a mensagem do servidor como veio", async () => {
    post.mockRejectedValue(failure(409, { error: "gate vermelho: 2 testes falharam", reason: "gate" }));
    open("mer", review({ phase: "ready" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("gate vermelho: 2 testes falharam");
  });

  it("o erro some no próximo clique", async () => {
    post.mockRejectedValueOnce(failure(409, { error: "gate vermelho", reason: "gate" }));
    post.mockImplementationOnce(() => new Promise(() => {}));
    open("mer", review({ phase: "ready" }));
    await loaded();
    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));
    await screen.findByRole("alert");

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    await screen.findByRole("button", { name: "Mergeando…" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("merge feito pelo clique atualiza a tela pro mergeado", async () => {
    post.mockResolvedValue({ review: review({ phase: "merged" }) });
    open("mer", review({ phase: "ready" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Mergear na dev" }));

    expect(await screen.findByText("Mergeado na dev")).toBeInTheDocument();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });
});

describe("ReviewPanel — dúvidas e impasse", () => {
  const openFindingsTab = async () => {
    const header = await screen.findByText("PR #553");
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    return header;
  };
  const doubt = (overrides: Partial<Finding> = {}) =>
    finding({ id: "q1", severity: "question", title: "O cálculo está certo?", ...overrides });
  /** The card of a finding, by its title. */
  const cardOf = (title: string) => screen.getByText(title).closest("[data-testid=finding]") as HTMLElement;
  /** Picks a decision in a finding's card and confirms it. */
  async function decide(title: string, choice: RegExp) {
    const card = cardOf(title);
    await userEvent.click(within(card).getByRole("radio", { name: choice }));
    await userEvent.click(within(card).getByRole("button", { name: "Confirmar decisão" }));
  }

  it("dúvida pendente: o aviso no topo diz que precisa da decisão, e as escolhas (a recomendada primeiro, e o comentário) aparecem só pro revisor", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt()] }));
    await openFindingsTab();
    expect(screen.getByTestId("decision-banner")).toHaveTextContent("Precisa da sua decisão: 1 dúvida do revisor");
    const card = cardOf("O cálculo está certo?");
    expect(within(card).getAllByRole("radio").map((radio) => radio.closest("label")?.querySelector("[data-choice-title]")?.textContent)).toEqual([
      "Corrigir", "Deixar como está", "Outra: comente",
    ]);
    // each choice says what it does
    expect(within(card).getByText("A IA do autor corrige e o revisor confere.")).toBeInTheDocument();
    // without a choice, it does not confirm
    expect(within(card).getByRole("button", { name: "Confirmar decisão" })).toBeDisabled();
    cleanup();

    // The owner decides too.
    open("own", review({ phase: "reviewing", findings: [doubt()] }));
    await openFindingsTab();
    expect(within(cardOf("O cálculo está certo?")).getAllByRole("radio")).toHaveLength(3);
    cleanup();

    // Author, merge assignee and co-author see the doubt and whom it waits for, without the choices.
    for (const who of ["aut", "mer", "co"] as const) {
      open(who, review({ phase: "reviewing", findings: [doubt()] }));
      await openFindingsTab();
      expect(screen.getByTestId("decision-banner")).toHaveTextContent("Esperando mussa decidir 1 dúvida");
      expect(screen.queryByRole("button", { name: "Decidir agora" })).toBeNull();
      await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
      expect(screen.getByText("O cálculo está certo?")).toBeInTheDocument();
      expect(screen.queryByRole("radio")).toBeNull();
      cleanup();
    }
  });

  it("escolher e confirmar manda a decisão daquele achado", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt({ id: "q1" }), doubt({ id: "q2", title: "Outra dúvida" })] }));
    await openFindingsTab();
    await decide("Outra dúvida", /^Corrigir/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "q2", decision: "block" });
    await decide("O cálculo está certo?", /Deixar como está/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "drop" });
  });

  it("dúvida com respostas do revisor: elas na ordem dele, a primeira recomendada, depois deixar como está e 'Outra: comente'", async () => {
    const answerOptions = ["Recusar o CPF repetido agora", "Registrar como pendência deliberada"];
    open("rev", review({ phase: "reviewing", findings: [doubt({ answerOptions })] }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    expect(within(card).getAllByRole("radio").map((radio) => radio.closest("label")?.querySelector("[data-choice-title]")?.textContent)).toEqual([
      "Recusar o CPF repetido agora (recomendado)", "Registrar como pendência deliberada", "Deixar como está", "Outra: comente",
    ]);
    expect(within(card).queryByRole("radio", { name: /Aceitar o risco/ })).toBeNull();

    await decide("O cálculo está certo?", /Registrar como pendência deliberada/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "block", answer: "Registrar como pendência deliberada" });
    await decide("O cálculo está certo?", /Deixar como está/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "drop" });
  });

  it("'Outra: comente' só confirma com o texto escrito, e o texto vai como a resposta", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt({ answerOptions: ["a", "b"] })] }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    expect(within(card).queryByRole("textbox")).toBeNull();
    await userEvent.click(within(card).getByRole("radio", { name: /Outra: comente/ }));
    const confirm = within(card).getByRole("button", { name: "Confirmar decisão" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(card).getByRole("textbox", { name: "Seu comentário" }), "   ");
    expect(confirm).toBeDisabled();
    await userEvent.type(within(card).getByRole("textbox", { name: "Seu comentário" }), "Recuse só se o CPF estiver ativo");
    await userEvent.click(confirm);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "q1", decision: "block", answer: "Recuse só se o CPF estiver ativo" });
  });

  it("dúvida decidida mostra a resposta de quem decidiu", async () => {
    open("rev", review({ phase: "fixing", findings: [doubt({ humanDecision: "block", humanAnswer: "Recusar o CPF repetido agora" })] }));
    await openFindingsTab();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(within(cardOf("O cálculo está certo?")).getByText(/^Resposta de quem decidiu:/).parentElement)
      .toHaveTextContent("Resposta de quem decidiu: Recusar o CPF repetido agora");
  });

  it("'Decidir agora' leva à aba Achados", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt()] }));
    await openFindingsTab();
    await userEvent.click(screen.getByRole("tab", { name: /Agentes/ }));
    await userEvent.click(screen.getByRole("button", { name: "Decidir agora" }));
    expect(screen.getByRole("tab", { name: /Achados/ })).toHaveAttribute("aria-selected", "true");
  });

  it("achado resolvido sai da lista de pendentes e vai para 'Resolvidos', recolhido; o contador da aba conta só o pendente", async () => {
    open("rev", review({
      phase: "reviewing",
      findings: [
        finding({ id: "f1", title: "Ainda aberto" }),
        finding({ id: "f2", title: "Já corrigido", status: "fixed" }),
        finding({ id: "f3", severity: "suggestion", title: "Não vai fazer", status: "dropped", humanDecision: "drop" }),
        finding({ id: "f4", severity: "suggestion", title: "Autor recusou", status: "wontfix" }),
        finding({ id: "f5", title: "Contestado", status: "contested" }),
      ],
    }));
    await openFindingsTab();
    const tab = screen.getByRole("tab", { name: /Achados/ });
    expect(tab).toHaveTextContent("2");
    await userEvent.click(tab);

    const pending = screen.getAllByTestId("finding-group");
    expect(pending.map((g) => g.getAttribute("data-severity"))).toEqual(["blocking"]);
    expect(screen.getByText("Ainda aberto")).toBeInTheDocument();
    expect(screen.getByText("Contestado")).toBeInTheDocument();
    expect(screen.queryByText("Já corrigido")).toBeNull();
    expect(screen.queryByText("Não vai fazer")).toBeNull();

    const toggle = screen.getByRole("button", { name: /Resolvidos \(3\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const resolved = screen.getByTestId("findings-resolved");
    expect(within(resolved).getByText("Já corrigido")).toBeInTheDocument();
    expect(within(resolved).getByText("Não vai fazer")).toBeInTheDocument();
    expect(within(resolved).getByText("Autor recusou")).toBeInTheDocument();
  });

  it("tudo resolvido: diz que não há pendência, e o histórico fica em 'Resolvidos'", async () => {
    open("rev", review({ phase: "ready", findings: [finding({ id: "f1", status: "fixed" })] }));
    await openFindingsTab();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.queryAllByTestId("finding-group")).toHaveLength(0);
    expect(screen.getByText("Nada pendente: todos os achados foram resolvidos.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Resolvidos \(1\)/ })).toBeInTheDocument();
  });

  it("dúvida já decidida não pede decisão de novo, e o aviso some", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt({ humanDecision: "block" })] }));
    await openFindingsTab();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByTestId("decision-banner")).toBeNull();
  });

  it("dúvida que o autor resolveu (fixed) não espera ninguém", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt({ status: "fixed", authorReply: "resolvido" })] }));
    await openFindingsTab();
    expect(screen.queryByTestId("decision-banner")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("dúvida fora de fase aberta (mergeado) não mostra escolhas", async () => {
    open("rev", review({ phase: "merged", findings: [doubt()] }));
    await openFindingsTab();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("falha ao decidir avisa e a escolha continua lá pra confirmar de novo", async () => {
    post.mockRejectedValue(failure(409, { error: "a revisão está em ready: não há decisão pendente" }));
    open("rev", review({ phase: "reviewing", findings: [doubt()] }));
    await openFindingsTab();
    await decide("O cálculo está certo?", /^Corrigir/);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("a revisão está em ready: não há decisão pendente"));
    expect(within(cardOf("O cálculo está certo?")).getByRole("button", { name: "Confirmar decisão" })).toBeEnabled();
  });

  it("impasse mostra a decisão por item travado: manter o bloqueio (recomendado), aceitar o risco, descartar ou comentar", async () => {
    open("rev", review({
      phase: "impasse", round: 3, impasseReason: "rodadas",
      findings: [
        finding({ id: "a", title: "Travado aberto" }),
        finding({ id: "b", title: "Travado contestado", status: "contested" }),
        finding({ id: "c", title: "Já corrigido", status: "fixed" }),
        finding({ id: "d", title: "Só sugestão", severity: "suggestion" }),
      ],
    }));
    await openFindingsTab();
    expect(screen.getByTestId("decision-banner")).toHaveTextContent("O impasse precisa da sua decisão em 2 itens travados");
    // One pair of choices per stuck item (open or disputed), none on the others.
    expect(screen.getAllByRole("radio", { name: /Manter o bloqueio/ })).toHaveLength(2);
    expect(screen.getAllByRole("radio", { name: /Aceitar o risco/ })).toHaveLength(2);
    // The fixed one moved to "Resolvidos" and asks for no decision there.
    await openResolved();
    expect(within(cardOf("Já corrigido")).queryByRole("radio")).toBeNull();
    // the suggestion is not a stuck item: it only has its own "fazer / não fazer"
    expect(within(cardOf("Só sugestão")).queryByRole("radio", { name: /Manter o bloqueio|Aceitar o risco/ })).toBeNull();

    await decide("Travado contestado", /Manter o bloqueio/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "b", decision: "keep" });
    await decide("Travado contestado", /Aceitar o risco/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "b", decision: "accept_risk" });
    await decide("Travado contestado", /Não é problema/);
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "b", decision: "drop" });
    expect(screen.getAllByRole("radio", { name: /Manter o bloqueio \(recomendado\)/ })).toHaveLength(2);

    const stuck = cardOf("Travado aberto");
    await userEvent.click(within(stuck).getByRole("radio", { name: /Outra: comente/ }));
    await userEvent.type(within(stuck).getByRole("textbox", { name: "Seu comentário" }), "Corrija com o teto de 500");
    await userEvent.click(within(stuck).getByRole("button", { name: "Confirmar decisão" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/decide", { findingId: "a", decision: "keep", answer: "Corrija com o teto de 500" });
  });

  it("depois de manter o bloqueio, a caixa volta sem nenhuma escolha marcada: o clique seguinte não libera o item sem querer", async () => {
    const stuckFinding = finding({ id: "a", title: "Travado aberto" });
    const otherStuckFinding = finding({ id: "b", title: "Outro travado" });
    const stuckReview = review({ phase: "impasse", round: 3, impasseReason: "rodadas", findings: [stuckFinding, otherStuckFinding] });
    open("rev", stuckReview);
    await openFindingsTab();
    post.mockImplementation(async () => ({ review: { ...stuckReview, findings: [{ ...stuckFinding, humanDecision: "keep" }, otherStuckFinding] } }));
    await decide("Travado aberto", /Manter o bloqueio/);
    await waitFor(() => expect(within(cardOf("Travado aberto")).queryByRole("radio", { name: /Manter o bloqueio/ })).toBeNull());
    const card = cardOf("Travado aberto");
    expect(within(card).getAllByRole("radio").filter((radio) => (radio as HTMLInputElement).checked)).toHaveLength(0);
    expect(within(card).getByRole("button", { name: "Confirmar decisão" })).toBeDisabled();
  });

  it("impasse: quem não é revisor nem owner vê por quem espera, sem as escolhas", async () => {
    for (const who of ["aut", "mer", "co"] as const) {
      open(who, review({ phase: "impasse", round: 3, impasseReason: "rodadas", findings: [finding()] }));
      await openFindingsTab();
      expect(screen.getByTestId("decision-banner")).toHaveTextContent("Impasse: esperando mussa decidir 1 item travado");
      expect(screen.queryByRole("radio")).toBeNull();
      cleanup();
    }
    open("own", review({ phase: "impasse", round: 3, impasseReason: "rodadas", findings: [finding()] }));
    await openFindingsTab();
    expect(screen.getByRole("radio", { name: /Manter o bloqueio/ })).toBeInTheDocument();
  });

  it("dúvida que o humano mandou bloquear e trava o impasse aceita o risco ou sai, nunca 'manter' (keep é recusado nela)", async () => {
    open("rev", review({
      phase: "impasse", round: 3, impasseReason: "rodadas",
      findings: [doubt({ humanDecision: "block", title: "Dúvida bloqueada" })],
    }));
    await openFindingsTab();
    const card = cardOf("Dúvida bloqueada");
    expect(within(card).getByRole("radio", { name: /Aceitar o risco/ })).toBeInTheDocument();
    expect(within(card).getByRole("radio", { name: /Não é problema/ })).toBeInTheDocument();
    expect(within(card).queryByRole("radio", { name: /Manter o bloqueio/ })).toBeNull();
  });

  it("caso real (PR #342, f13): no impasse, o bloqueio já mantido aparece como decidido, sai da contagem e não oferece manter de novo", async () => {
    open("rev", review({
      phase: "impasse", round: 3, impasseReason: "rodadas",
      findings: [
        finding({ id: "f13", title: "Descrição não acompanhou o push", humanDecision: "keep" }),
        finding({ id: "f14", title: "Outro travado" }),
      ],
    }));
    await openFindingsTab();
    expect(screen.getByTestId("decision-banner")).toHaveTextContent("O impasse precisa da sua decisão em 1 item travado");
    const kept = cardOf("Descrição não acompanhou o push");
    expect(kept).toHaveTextContent("Bloqueio mantido: a revisão segue em impasse enquanto este item segurar o merge. Aceitar o risco o libera.");
    expect(within(kept).queryByRole("radio", { name: /Manter o bloqueio/ })).toBeNull();
    expect(within(kept).getByRole("radio", { name: /Aceitar o risco/ })).toBeInTheDocument();
  });

  it("fora do impasse, bloqueante aberto não pede decisão", async () => {
    open("rev", review({ phase: "fixing", findings: [finding()] }));
    await openFindingsTab();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByTestId("decision-banner")).toBeNull();
  });

  it("cada achado mostra o problema, como resolver, onde e por quê", async () => {
    open("rev", review({
      phase: "reviewing", findings: [doubt({
        file: "src/a.ts", line: 9, fix: "trocar por Decimal", problem: "O total do pedido sai com centavos a menos.",
        proof: { kind: "scenario", ref: "src/a.ts:9", detail: "soma de centavos perde precisão" },
      })],
    }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    expect(within(card).getAllByText("src/a.ts:9")).toHaveLength(2);
    expect(within(card).getByText(/^Por quê:/).parentElement).toHaveTextContent("Por quê: cenário src/a.ts:9soma de centavos perde precisão");
    expect(within(card).getByText(/^O que está acontecendo:/).parentElement).toHaveTextContent("O que está acontecendo: O total do pedido sai com centavos a menos.");
    expect(within(card).getByText(/^O que a IA vai fazer se você mandar corrigir:/).parentElement)
      .toHaveTextContent("O que a IA vai fazer se você mandar corrigir: trocar por Decimal");
  });

  it("achado que espera uma pessoa diz o que a IA vai fazer, a recomendação com o motivo e se é fora do que o PR mudou", async () => {
    open("rev", review({
      phase: "reviewing", findings: [doubt({
        fix: "Recusar o segundo cadastro com o mesmo e-mail.", scope: "outside",
        recommendation: { choice: "leave", reason: "Custo limitado: repetição tolerada pela regra." },
      })],
    }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    expect(within(card).getByText(/^O que a IA vai fazer se você mandar corrigir:/).parentElement)
      .toHaveTextContent("O que a IA vai fazer se você mandar corrigir: Recusar o segundo cadastro com o mesmo e-mail.");
    expect(within(card).getByText("Recomendação: Deixar como está. Custo limitado: repetição tolerada pela regra.")).toBeInTheDocument();
    expect(within(card).getByText("Fora do que o PR mudou")).toBeInTheDocument();
    expect(within(card).getAllByRole("radio").map((radio) => radio.closest("label")?.querySelector("[data-choice-title]")?.textContent)).toEqual([
      "Deixar como está (recomendado)", "Corrigir", "Outra: comente",
    ]);
  });

  it("problema longo no card vem recolhido, com ver mais / ver menos", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt({ problem: "o total sai errado. ".repeat(30) })] }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    const more = within(card).getByRole("button", { name: "ver mais" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(more);
    expect(within(card).getByRole("button", { name: "ver menos" })).toHaveAttribute("aria-expanded", "true");
  });

  it("achado antigo, sem problema nem proposta, não mostra os blocos vazios", async () => {
    open("rev", review({ phase: "reviewing", findings: [doubt()] }));
    await openFindingsTab();
    const card = cardOf("O cálculo está certo?");
    expect(within(card).queryByText("O que está acontecendo")).toBeNull();
    expect(within(card).queryByText("O que a IA vai fazer se você mandar corrigir")).toBeNull();
  });
});

describe("ReviewPanel — sugestões: corrigir ou deixar como está", () => {
  const suggestions = [
    finding({ id: "s1", severity: "suggestion", title: "Renomear pump", recommendation: { choice: "fix", reason: "nome diz o que faz" } }),
    finding({ id: "s2", severity: "suggestion", title: "Extrair helper", recommendation: { choice: "fix", reason: "tira a repetição" } }),
    finding({ id: "s3", severity: "suggestion", title: "Já feita", status: "fixed" }),
  ];
  const choices = (title: string) => screen.getByRole("radiogroup", { name: `O que fazer com: ${title}` });

  it("cada sugestão em aberto tem 'Corrigir' e 'Deixar como está', explicados; um confirmar manda as duas listas", async () => {
    open("mer", review({ phase: "ready", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    // only the open ones have a choice
    expect(screen.getAllByRole("radiogroup", { name: /O que fazer com/ })).toHaveLength(2);
    expect(within(choices("Renomear pump")).getByText("A IA do autor corrige e o revisor confere.")).toBeInTheDocument();
    expect(within(choices("Renomear pump")).getByText("Sai da lista; o PR segue sem essa mudança.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Escolha corrigir ou deixar como está" })).toBeDisabled();

    await userEvent.click(within(choices("Renomear pump")).getByRole("radio", { name: /Deixar como está/ }));
    await userEvent.click(within(choices("Extrair helper")).getByRole("radio", { name: /^Corrigir/ }));
    expect(within(choices("Extrair helper")).getByRole("radio", { name: /^Corrigir/ })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar: 1 pra corrigir, 1 deixar como está" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/suggestions", { apply: ["s2"], skip: ["s1"] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Enviado: 1 pro autor corrigir, 1 fora da lista"));
  });

  it("'Seguir as recomendações e enviar' manda num clique a recomendada para corrigir ao autor e tira da lista a recomendada para deixar como está", async () => {
    open("aut", review({
      phase: "ready",
      findings: [
        finding({ id: "s-leave", severity: "suggestion", title: "Validação repetida", recommendation: { choice: "leave", reason: "custo limitado" } }),
        finding({ id: "s-fix", severity: "suggestion", title: "Login sem limite", recommendation: { choice: "fix", reason: "brecha real" } }),
      ],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    await userEvent.click(screen.getByRole("button", { name: "Seguir as recomendações e enviar (2)" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/suggestions", { apply: ["s-fix"], skip: ["s-leave"] });
  });

  it("clicar de novo na mesma escolha desfaz; 'Seguir as recomendações e enviar' manda todas as em aberto num clique", async () => {
    open("aut", review({ phase: "ready", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    const skip = within(choices("Renomear pump")).getByRole("radio", { name: /Deixar como está/ });
    await userEvent.click(skip);
    await userEvent.click(skip);
    expect(skip).toHaveAttribute("aria-checked", "false");
    await userEvent.click(screen.getByRole("button", { name: "Seguir as recomendações e enviar (2)" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/suggestions", { apply: ["s1", "s2"], skip: [] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Enviado: 2 pro autor corrigir, 0 fora da lista"));
  });

  it("'Seguir as recomendações e enviar' respeita a escolha da pessoa no lugar da recomendação", async () => {
    open("aut", review({ phase: "ready", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    await userEvent.click(within(choices("Renomear pump")).getByRole("radio", { name: /Deixar como está/ }));
    await userEvent.click(screen.getByRole("button", { name: "Seguir as recomendações e enviar (2)" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/suggestions", { apply: ["s2"], skip: ["s1"] });
  });

  it("sugestão já pedida ao autor mostra de quem foi o pedido e não oferece escolha de novo", async () => {
    const requested = { by: "mussa", at: 1 };
    open("aut", review({
      phase: "ready",
      findings: [{ ...suggestions[0]!, requested }, suggestions[1]!, suggestions[2]!],
    }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    const card = screen.getByText("Renomear pump").closest("[data-testid=finding]") as HTMLElement;
    expect(within(card).getByTestId("finding-requested")).toHaveTextContent("pedida ao autor por mussa");
    expect(within(card).getByTestId("finding-requested")).toHaveAttribute("title", "Pedida em 31/12/1969 21:00 (horário de Brasília)");
    expect(screen.queryByRole("radiogroup", { name: "O que fazer com: Renomear pump" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Seguir as recomendações e enviar (1)" }));
    expect(post).toHaveBeenLastCalledWith("/reviews/r1/suggestions", { apply: ["s2"], skip: [] });
  });

  it("o resumo do pronto separa as sugestões que esperam escolha das que estão com o autor", async () => {
    const requested = { by: "mussa", at: 1 };
    open("aut", review({ phase: "ready", findings: [{ ...suggestions[0]!, requested }, suggestions[1]!, suggestions[2]!] }));
    await loaded();
    expect(screen.getByText(/Analisado\. Nenhum bloqueante\./)).toHaveTextContent(
      "Analisado. Nenhum bloqueante. 1 sugestão em aberto, que não bloqueia. 1 sugestão com o autor aplicando.",
    );
  });

  it("todas já pedidas: some a barra de enviar", async () => {
    const requested = { by: "mussa", at: 1 };
    open("aut", review({ phase: "ready", findings: suggestions.map((f) => ({ ...f, requested })) }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.queryByTestId("suggestions-request")).toBeNull();
  });

  it("envio recusado mantém as escolhas da pessoa", async () => {
    post.mockRejectedValue(failure(409, { error: "ja_pedida: s1" }));
    open("aut", review({ phase: "ready", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    await userEvent.click(within(choices("Renomear pump")).getByRole("radio", { name: /Deixar como está/ }));
    await userEvent.click(screen.getByRole("button", { name: "Seguir as recomendações e enviar (2)" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(within(choices("Renomear pump")).getByRole("radio", { name: /Deixar como está/ })).toHaveAttribute("aria-checked", "true");
  });

  it("sugestões antigas, sem recomendação nem escolha, deixam 'Seguir as recomendações e enviar' desligado", async () => {
    const oldSuggestions = suggestions.map(({ recommendation: _recommendation, ...rest }) => rest);
    open("aut", review({ phase: "ready", findings: oldSuggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.getByRole("button", { name: "Seguir as recomendações e enviar (0)" })).toBeDisabled();
  });

  it("quem não tem papel na revisão, ou revisão encerrada, não escolhe", async () => {
    open("co", review({ phase: "ready", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.queryByRole("radiogroup", { name: /O que fazer com/ })).toBeNull();
    cleanup();
    open("mer", review({ phase: "merged", findings: suggestions }));
    await loaded();
    await userEvent.click(screen.getByRole("tab", { name: /Achados/ }));
    expect(screen.queryByRole("radiogroup", { name: /O que fazer com/ })).toBeNull();
  });
});


describe("ReviewPanel — avisos", () => {
  it("impasse por rodadas diz em palavras", async () => {
    open("aut", review({ phase: "impasse", round: 3, impasseReason: "rodadas" }));
    await loaded();
    expect(screen.getByText("Bateu 3 rodadas com item travado")).toBeInTheDocument();
  });

  it("impasse com outro motivo mostra o motivo como veio", async () => {
    open("aut", review({ phase: "impasse", impasseReason: "IA não respondeu" }));
    await loaded();
    expect(screen.getByText("IA não respondeu")).toBeInTheDocument();
    cleanup();

    open("aut", review({ phase: "impasse", impasseReason: "envio ao revisor falhou: sessão fechada" }));
    await loaded();
    expect(screen.getByText("envio ao revisor falhou: sessão fechada")).toBeInTheDocument();
  });

  it("Approve pendente avisa que não saiu no GitHub", async () => {
    open("aut", review({ phase: "ready", approvePending: true }));
    await loaded();
    expect(screen.getByText("Approve não publicado no GitHub — tente de novo")).toBeInTheDocument();
  });

  it("ready sem Approve pendente não avisa", async () => {
    open("aut", review({ phase: "ready" }));
    await loaded();
    expect(screen.queryByText(/Approve não publicado/)).toBeNull();
  });
});

describe("ReviewPanel — tentar de novo e cancelar", () => {
  it("tentar de novo aparece em impasse por falha e manda o POST", async () => {
    open("rev", review({ phase: "impasse", impasseReason: "IA não respondeu" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));

    expect(post).toHaveBeenCalledWith("/reviews/r1/retry");
  });

  it("tentar de novo aparece com a vez de uma IA parada (autor corrigindo, revisor sem a rodada) e manda o POST", async () => {
    open("mer", review({ phase: "fixing" }));
    await loaded();
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(post).toHaveBeenCalledWith("/reviews/r1/retry");
    cleanup();

    open("rev", review({ phase: "reviewing", round: 2, lastSubmitRound: 1 }));
    await loaded();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    cleanup();

    // The reviewer's round is already in and only a doubt is left: it is the decider's turn, there is nothing to retry.
    open("rev", review({ phase: "reviewing", round: 2, lastSubmitRound: 2, findings: [finding({ severity: "question" })] }));
    await loaded();
    expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("tentar de novo: não aparece em impasse por rodadas nem por push depois do pronto", async () => {
    for (const impasseReason of ["rodadas", "push depois do pronto"]) {
      open("rev", review({ phase: "impasse", impasseReason }));
      await loaded();
      expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
      cleanup();
    }
  });

  it("tentar de novo aparece em ready com Approve pendente, e só ali", async () => {
    open("mer", review({ phase: "ready", approvePending: true }));
    await loaded();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    cleanup();

    open("mer", review({ phase: "ready" }));
    await loaded();
    expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("tentar de novo: revisor, responsável pelo merge e owner veem; autor e co-autor não", async () => {
    for (const who of ["rev", "mer", "own"] as const) {
      open(who, review({ phase: "impasse", impasseReason: "IA não respondeu" }));
      await loaded();
      expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
      cleanup();
    }
    for (const who of ["aut", "co"] as const) {
      open(who, review({ phase: "impasse", impasseReason: "IA não respondeu" }));
      await loaded();
      expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
      cleanup();
    }
  });

  it("nada a tentar (409) vira aviso e a tela relê a revisão", async () => {
    post.mockRejectedValue(failure(409, { error: "nada_a_tentar: a revisão está em fixing" }));
    open("rev", review({ phase: "impasse", impasseReason: "IA não respondeu" }));
    await loaded();
    const before = reviewGets;

    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nada_a_tentar: a revisão está em fixing"));
    await waitFor(() => expect(reviewGets).toBeGreaterThan(before));
  });

  it("cancelar pede confirmação e manda o POST", async () => {
    open("aut", review({ phase: "fixing" }));
    await loaded();

    // Saying no, nothing goes out.
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await userEvent.click(screen.getByRole("button", { name: "Cancelar revisão" }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(window.confirm).mock.calls[0][0]).toContain("PR #553");
    expect(post).not.toHaveBeenCalled();

    // Confirmando, vai.
    await userEvent.click(screen.getByRole("button", { name: "Cancelar revisão" }));
    expect(window.confirm).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledWith("/reviews/r1/cancel");
  });

  it("cancelar: revisor, autor, co-autor, responsável pelo merge e owner veem", async () => {
    for (const who of ["rev", "aut", "mer", "own"] as const) {
      open(who, review({ phase: "ready" }));
      await loaded();
      expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeInTheDocument();
      cleanup();
    }
    open("co", review({ phase: "ready", coauthorUserId: "u-co" }));
    await loaded();
    expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeInTheDocument();
  });

  it("cancelar vale em qualquer fase ativa", async () => {
    for (const phase of ["reviewing", "fixing", "ready", "impasse"] as const) {
      open("rev", review({ phase }));
      await loaded();
      expect(screen.getByRole("button", { name: "Cancelar revisão" })).toBeInTheDocument();
      cleanup();
    }
  });

  it("cancelar com sucesso põe a revisão cancelada na tela", async () => {
    post.mockResolvedValue({ review: review({ phase: "cancelled" }) });
    open("aut", review({ phase: "fixing" }));
    await loaded();

    await userEvent.click(screen.getByRole("button", { name: "Cancelar revisão" }));

    expect(await screen.findByText("Revisão cancelada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar revisão" })).toBeNull();
  });
});

describe("ReviewPanel — leitura periódica", () => {
  it("relê a cada 3s enquanto o revisor ou o autor trabalham, e a tela acompanha", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open("rev", review({ phase: "fixing", round: 2 }));
    await loaded();
    expect(screen.getByText("rodada 2/3")).toBeInTheDocument();

    current = review({ phase: "ready", round: 2 });
    await tick(3_100);

    expect(await screen.findByText("pronto pra merge")).toBeInTheDocument();
  });

  it("em ready e em impasse, parada, continua relendo, com calma (10s): a revisão anda sozinha (merge no GitHub, push)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    for (const phase of ["ready", "impasse"] as const) {
      reviewGets = 0;
      open("rev", review({ phase }));
      await loaded();
      const seen = reviewGets;
      await tick(3_100);
      expect(reviewGets).toBe(seen);
      await tick(27_000);
      expect(reviewGets).toBeGreaterThanOrEqual(seen + 3);
      cleanup();
    }
  });

  it("com uma IA trabalhando, mesmo em ready, a leitura volta a cada 3s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    working = { author: true, reviewer: false };
    open("rev", review({ phase: "ready" }));
    await loaded();
    const seen = reviewGets;
    await tick(3_100);
    expect(reviewGets).toBeGreaterThan(seen);
  });

  it("mergeada ou cancelada não relê: acabou", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    for (const phase of ["merged", "cancelled"] as const) {
      reviewGets = 0;
      open("rev", review({ phase }));
      await loaded();
      const seen = reviewGets;
      await tick(10_000);
      expect(reviewGets).toBe(seen);
      cleanup();
    }
  });

  it("pronto, e a IA do autor começa a mexer no PR: a pill vira IA trabalhando e o merge espera ela terminar", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open("mer", review({ phase: "ready", round: 1 }));
    await loaded();
    expect(screen.getByText("pronto pra merge")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();

    working = { author: true, reviewer: false };
    await tick(10_100);
    expect(await screen.findByText("IA trabalhando")).toBeInTheDocument();
    expect(screen.queryByText("pronto pra merge")).toBeNull();
    expect(screen.getByText(/A IA do autor está trabalhando no PR/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeDisabled();
    expect(screen.getByText(/Espere a IA do autor terminar/)).toBeInTheDocument();

    // It finished without pushing anything: back to ready and the merge is released.
    working = { author: false, reviewer: false };
    await tick(3_100);
    expect(await screen.findByText("pronto pra merge")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear na dev" })).toBeEnabled();
    expect(screen.queryByText(/Espere a IA do autor terminar/)).toBeNull();
  });

  it("a IA do autor empurrou depois do pronto: o painel mostra a rodada 2 com o revisor conferindo, sem recarregar", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open("rev", review({ phase: "ready", round: 1, lastSubmitRound: 1 }));
    await loaded();
    expect(screen.getByText("pronto pra merge")).toBeInTheDocument();

    current = review({
      phase: "reviewing", round: 2, lastSubmitRound: 1,
      log: [{ at: 3, round: 2, who: "system", text: "O autor empurrou depois do pronto (head bbbbbbb). Rodada 2 de 3: o revisor confere o que entrou." }],
    });
    await tick(10_100);
    expect(await screen.findByText("rodada 2/3")).toBeInTheDocument();
    expect(screen.getByText("O revisor confere só o que mudou desde a rodada 1.")).toBeInTheDocument();
  });

  it("sugestão aplicada e conferida pelo revisor aparece corrigida na próxima leitura", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const suggestion = finding({ id: "f1", severity: "suggestion", title: "nome de variável confuso" });
    open("rev", review({ phase: "reviewing", round: 2, findings: [suggestion] }));
    await loaded();
    const row = () => screen.getAllByTestId("finding").find((li) => li.textContent?.includes("nome de variável confuso"))!;
    expect(row()).toHaveAttribute("data-status", "open");

    current = review({ phase: "ready", round: 2, findings: [{ ...suggestion, status: "fixed", reviewerReply: "renomeado" }] });
    await tick(3_100);
    // Once fixed, it leaves the pending list and goes to "Resolvidos".
    await waitFor(() => expect(screen.queryByText("nome de variável confuso")).toBeNull());
    await openResolved();
    await waitFor(() => expect(row()).toHaveAttribute("data-status", "fixed"));
    expect(within(row()).getByText("corrigido")).toBeInTheDocument();
  });

  it("quando a fase ou a rodada mudam, a lista de cards do board é relida (a linha da barra lateral acompanha)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = open("rev", review({ phase: "ready", round: 1 }));
    await loaded();
    const invalidate = vi.spyOn(view.queryClient, "invalidateQueries");
    await tick(10_100);
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["board", "cards"] });

    current = review({ phase: "reviewing", round: 2 });
    await tick(10_100);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["board", "cards"] }));
  });
});
