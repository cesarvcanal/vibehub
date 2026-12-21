import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { cleanup, configure, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { apiReject, renderApp, setupState } from "@/test/render";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import type { AnalysisReadModel, AnalysisReport } from "@/api/types";
import { AnalysisRoundRequest } from "./AnalysisRoundRequest";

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

const report = (over: Partial<AnalysisReport> = {}): AnalysisReport => ({
  cardId: "c1", prUrl: "https://github.com/acme/w/pull/312", prNumber: 312, analysedSha: "a".repeat(40), deliveredSha: "d".repeat(40),
  stage: "done", summary: "s", refutedCount: 0, updatedAt: 1, dimensions: [], findings: [], ...over,
});

const readModel = (over: Partial<AnalysisReadModel> = {}): AnalysisReadModel => ({
  analysis: report(), previousRounds: [], canRequestRound: true, health: {
    correctness: "ok", security: "ok", performance: "ok", contracts: "ok", tests: "ok", repoRules: "ok",
  }, verdict: "apt", uncheckedDimensions: [], canMerge: false, merging: false, timeline: [], steps: [], ...over,
});

function renderRequest(read: AnalysisReadModel, cardWorking = false) {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
    if (url === "/setup/state") return setupState();
    if (url === "/cards/c1/analysis") return read;
    throw new Error(`unexpected ${url}`);
  });
  return renderApp(<AnalysisRoundRequest cardId="c1" read={read} cardWorking={cardWorking} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  setLanguage("pt-BR");
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(LANGUAGE_KEY);
  setLanguage("en");
});

describe("pedir a rodada nova da análise", () => {
  it("botão Analisar o que mudou aparece quando o servidor libera, com o motivo ao lado", async () => {
    renderRequest(readModel());
    expect(await screen.findByRole("button", { name: "Analisar o que mudou" })).toBeInTheDocument();
    expect(screen.getByText("O PR recebeu commits depois desta análise.")).toBeInTheDocument();
  });

  it("sem a liberação do servidor nada aparece", () => {
    renderRequest(readModel({ canRequestRound: false }));
    expect(screen.queryByRole("button", { name: "Analisar o que mudou" })).not.toBeInTheDocument();
    expect(screen.queryByText("O PR recebeu commits depois desta análise.")).not.toBeInTheDocument();
  });

  it("clicar pede a rodada ao servidor, uma vez", async () => {
    post.mockResolvedValue({ round: 2, delivered: true });
    renderRequest(readModel());
    await userEvent.click(await screen.findByRole("button", { name: "Analisar o que mudou" }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![0]).toBe("/cards/c1/analysis/rounds");
  });

  it("recusa do servidor aparece na tela no idioma da pessoa, sem o código interno", async () => {
    post.mockRejectedValue(apiReject(409, "sem_commit_novo: o PR não recebeu commit depois da rodada 1"));
    renderRequest(readModel());
    await userEvent.click(await screen.findByRole("button", { name: "Analisar o que mudou" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("O PR não recebeu commits depois da última rodada.");
    expect(alert).not.toHaveTextContent("sem_commit_novo");
  });

  it("erro sem código conhecido aparece com o texto do servidor", async () => {
    post.mockRejectedValue(apiReject(502, "não deu para ler o estado do PR #312 no GitHub: tente de novo"));
    renderRequest(readModel());
    await userEvent.click(await screen.findByRole("button", { name: "Analisar o que mudou" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("não deu para ler o estado do PR #312 no GitHub");
  });

  const asked = (sinceSha?: string) => readModel({
    canRequestRound: false, analysis: report({ nextRound: { round: 2, ...(sinceSha ? { sinceSha } : {}), requestedBy: "albert", at: 1 } }),
  });

  it("rodada pedida mostra o estado de espera no lugar do botão", async () => {
    renderRequest(asked("d".repeat(40)), true);
    expect(await screen.findByRole("status")).toHaveTextContent("Rodada 2 pedida: a revisão vai ler só o que mudou no PR.");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("rodada pedida que vai ler o PR inteiro diz isso", async () => {
    renderRequest(asked(), true);
    expect(await screen.findByRole("status")).toHaveTextContent("Rodada 2 pedida: a revisão vai ler o PR inteiro.");
  });

  it("rodada pedida com o card parado oferece entregar o pedido de novo", async () => {
    post.mockResolvedValue({ round: 2, delivered: true });
    renderRequest(asked("d".repeat(40)), false);
    await userEvent.click(await screen.findByRole("button", { name: "Entregar o pedido de novo" }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![0]).toBe("/cards/c1/analysis/rounds");
  });
});
