import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import type { AnalysisPreviousRound } from "@/api/types";
import { AnalysisPreviousRounds } from "./AnalysisPreviousRounds";

const round = (n: number, over: Partial<AnalysisPreviousRound> = {}): AnalysisPreviousRound => ({
  verdict: "not_apt",
  cardId: "c1", prUrl: "https://github.com/acme/w/pull/312", prNumber: 312, analysedSha: `${n}`.repeat(40), stage: "done",
  summary: `resumo da rodada ${n}`, refutedCount: 0, updatedAt: n, dimensions: [], ...(n > 1 ? { round: n } : {}),
  findings: [
    { id: "f1", severity: "blocking", dimension: "correctness", status: "fixed", commit: "9f3e2c1", title: `Bloqueante da rodada ${n}` },
    { id: "f2", severity: "question", dimension: "security", status: "open", title: `Dúvida da rodada ${n}` },
  ],
  ...over,
});

beforeEach(() => setLanguage("pt-BR"));
afterEach(() => {
  cleanup();
  localStorage.removeItem(LANGUAGE_KEY);
  setLanguage("en");
});

describe("rodadas anteriores da análise", () => {
  it("sem rodada anterior nada aparece", () => {
    const { container } = render(<AnalysisPreviousRounds rounds={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lista cada rodada recolhida, a mais nova primeiro, com o veredito, os commits e as contagens", () => {
    render(<AnalysisPreviousRounds rounds={[round(1, { verdict: "apt" }), round(2, { sinceSha: "1".repeat(40) })]} />);
    const section = screen.getByRole("region", { name: "Rodadas anteriores" });
    const summaries = within(section).getAllByText(/^Rodada \d/).map((summary) => summary.textContent);
    expect(summaries).toEqual(["Rodada 2", "Rodada 1"]);
    expect(within(section).getByText("commits 1111111..2222222 · 1 corrigido · 1 em aberto")).toBeInTheDocument();
    expect(within(section).getByText("commits 1111111 · 1 corrigido · 1 em aberto")).toBeInTheDocument();
    expect(within(section).getByText("Apto")).toBeInTheDocument();
    expect(within(section).getByText("Não apto")).toBeInTheDocument();
    expect(within(section).queryByText("Bloqueante da rodada 1")).not.toBeVisible();
  });

  it("abrir a rodada mostra o resumo e os achados dela", async () => {
    render(<AnalysisPreviousRounds rounds={[round(1)]} />);
    await userEvent.click(screen.getByText("Rodada 1"));
    expect(screen.getByText("Bloqueante da rodada 1")).toBeVisible();
    expect(screen.getByText("Dúvida da rodada 1")).toBeVisible();
    expect(screen.getByText("resumo da rodada 1")).toBeVisible();
  });
});
