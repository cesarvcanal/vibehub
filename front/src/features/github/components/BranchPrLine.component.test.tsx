import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { apiReject, renderApp } from "@/test/render";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import type { BranchPr, CardBranchPr } from "@/api/types";
import { BranchPrLine } from "@/features/github/components/BranchPrLine.component";
import { BRANCH_PR_REREAD_MS } from "@/features/github/hooks/useCardBranchPr.hook";

const get = vi.fn();
vi.mock("@/lib/api", () => ({ get: (...args: unknown[]) => get(...args), post: vi.fn(), del: vi.fn(), patch: vi.fn() }));

const OPEN_PR: BranchPr = {
  number: 46, title: "fix: telefone do cadastro aceita DDD", url: "https://github.com/acme/erp/pull/46",
  state: "open", head: "fix-issue-46", base: "dev", checks: { state: "pending", passed: 1, total: 3 },
};

const countBranchPrReads = () => get.mock.calls.filter(([url]) => url === "/cards/c1/branch-pr").length;

function answerBranchPr(answer: CardBranchPr) {
  get.mockImplementation(async (url: string) => {
    if (url === "/cards/c1/branch-pr") return answer;
    throw new Error(`unexpected GET ${url}`);
  });
}

beforeEach(() => {
  get.mockReset();
  setLanguage("pt-BR");
});
afterEach(() => {
  cleanup();
  setLanguage("en");
  localStorage.removeItem(LANGUAGE_KEY);
});

describe("BranchPrLine", () => {
  it("mostra o PR da branch de origem com título, estado, checks e os links do GitHub", async () => {
    answerBranchPr({ kind: "sourceBranch", pr: OPEN_PR });
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    const line = await screen.findByTestId("branch-pr-line");
    expect(line).toHaveTextContent("PR da branch de origem");
    expect(line).toHaveTextContent("#46");
    expect(line).toHaveTextContent("fix: telefone do cadastro aceita DDD");
    expect(line).toHaveTextContent("Aberto");
    expect(screen.getByRole("link", { name: "Checks rodando (1/3 ok)" })).toHaveAttribute("href", "https://github.com/acme/erp/pull/46/checks");
    expect(screen.getByRole("link", { name: "Abrir o PR #46 no GitHub" })).toHaveAttribute("href", OPEN_PR.url);
  });

  it("card que trabalha dentro da branch chama o PR de PR da branch", async () => {
    answerBranchPr({ kind: "workBranch", pr: OPEN_PR });
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    expect(await screen.findByTestId("branch-pr-line")).toHaveTextContent("PR desta branch");
  });

  it.each([
    { state: "draft", label: "Rascunho" },
    { state: "merged", label: "Mergeado" },
    { state: "closed", label: "Fechado" },
  ] as const)("PR $state aparece como $label", async ({ state, label }) => {
    answerBranchPr({ kind: "sourceBranch", pr: { ...OPEN_PR, state } });
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    expect(await screen.findByTestId("branch-pr-line")).toHaveTextContent(label);
  });

  it.each([
    { checks: { state: "passed", passed: 3, total: 3 }, label: "Checks passaram (3/3 ok)" },
    { checks: { state: "failed", passed: 2, total: 3 }, label: "Checks falharam (2/3 ok)" },
  ] as const)("checks $checks.state têm o rótulo certo", async ({ checks, label }) => {
    answerBranchPr({ kind: "sourceBranch", pr: { ...OPEN_PR, checks } });
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    expect(await screen.findByRole("link", { name: label })).toBeInTheDocument();
  });

  it("PR sem checks não mostra o selo", async () => {
    answerBranchPr({ kind: "sourceBranch", pr: { ...OPEN_PR, checks: undefined } });
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    await screen.findByTestId("branch-pr-line");
    expect(screen.queryByRole("link", { name: /checks/i })).not.toBeInTheDocument();
  });

  it.each([
    { answer: { kind: null } },
    { answer: { kind: "sourceBranch", pr: null } },
  ] as const)("não mostra nada quando não há PR ($answer.kind)", async ({ answer }) => {
    answerBranchPr(answer);
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    await waitFor(() => expect(countBranchPrReads()).toBe(1));
    expect(screen.queryByTestId("branch-pr-line")).not.toBeInTheDocument();
    expect(screen.queryByTestId("branch-pr-error")).not.toBeInTheDocument();
  });

  it.each([
    { answer: { kind: "sourceBranch", pr: OPEN_PR }, readsAfterAMinute: 2 },
    { answer: { kind: null }, readsAfterAMinute: 1 },
  ] as const)("relê a cada minuto só card que segue uma branch ($answer.kind)", async ({ answer, readsAfterAMinute }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    answerBranchPr(answer);
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    await waitFor(() => expect(countBranchPrReads()).toBe(1));
    await vi.advanceTimersByTimeAsync(BRANCH_PR_REREAD_MS - 1_000);
    expect(countBranchPrReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await waitFor(() => expect(countBranchPrReads()).toBe(readsAfterAMinute));
  });

  it("card escondido atrás de outro no deck não consulta o GitHub e lê ao voltar para a tela", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    answerBranchPr({ kind: "workBranch", pr: OPEN_PR });
    const { rerender } = renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active={false} />);
    await vi.advanceTimersByTimeAsync(BRANCH_PR_REREAD_MS + 1_000);
    expect(countBranchPrReads()).toBe(0);
    rerender(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    expect(await screen.findByTestId("branch-pr-line")).toHaveTextContent("#46");
  });

  it("falha do GitHub vira aviso, não some em silêncio", async () => {
    get.mockRejectedValue(apiReject(502, "GitHub returned 502 while looking up the branch's pull request"));
    renderApp(<BranchPrLine cardId="c1" cardPrUrls={[]} active />);
    expect(await screen.findByTestId("branch-pr-error")).toHaveTextContent("Não deu para ler o PR desta branch no GitHub");
  });
});
