import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderApp } from "@/test/render";
import type { WorkStepView } from "@/api/types";
import { WorkSteps } from "@/features/review/components/WorkSteps.component";
import { WorkStepTimeline } from "@/features/review/components/WorkStepTimeline.component";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";

const get = vi.fn();
vi.mock("@/lib/api", () => ({
  get: (...args: unknown[]) => get(...args),
  post: vi.fn(),
  del: vi.fn(),
  patch: vi.fn(),
}));

const SIDES = { reviewer: "albert", author: "mussa" };

const step = (overrides: Partial<WorkStepView> = {}): WorkStepView => ({
  id: "s1", flow: { kind: "review", side: "author" }, round: 1, kind: "fixes",
  startedAt: 1_000, endedAt: 61_000, actions: 12, status: "done", ...overrides,
});

const stepsOnPanel = (steps: WorkStepView[]) => (
  <WorkSteps steps={steps} sides={SIDES} timeline={(shown) => <WorkStepTimeline cardId="c1" step={shown} />} />
);

const renderSteps = (steps: WorkStepView[]) => renderApp(stepsOnPanel(steps));

const timelineReads = () => get.mock.calls.filter(([url]) => url === "/cards/c1/work-steps/s1/timeline").length;

const stepRow = () => screen.getByTestId("work-step");

beforeEach(() => {
  setLanguage("pt-BR");
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "owner" } };
    return { items: [] };
  });
});

afterEach(() => {
  cleanup();
  get.mockReset();
  setLanguage("en");
  localStorage.removeItem(LANGUAGE_KEY);
});

describe("WorkSteps — as etapas de cada rodada na aba Agentes", () => {
  it("etapa em andamento mostra a ação atual", () => {
    renderSteps([step({
      status: "running", endedAt: undefined, summary: "não vale enquanto roda",
      currentTool: { name: "Read", input: { file_path: "back/src/services/caixa/caixa.service.ts" } },
    })]);
    expect(stepRow()).toHaveAttribute("data-status", "running");
    expect(stepRow()).toHaveTextContent("caixa.service.ts");
    expect(stepRow()).not.toHaveTextContent("não vale enquanto roda");
    expect(screen.getByText("Autor (mussa)")).toBeInTheDocument();
  });

  it("etapa terminada mostra a frase do card", () => {
    renderSteps([step({ summary: "2 commits, testes do recorte verdes" })]);
    expect(stepRow()).toHaveAttribute("data-status", "ok");
    expect(stepRow()).toHaveTextContent("Correções");
    expect(stepRow()).toHaveTextContent("2 commits, testes do recorte verdes");
    expect(stepRow()).toHaveTextContent("12 ações · 1m 00s");
  });

  it("etapa terminada sem frase deixa a coluna vazia", () => {
    renderSteps([step()]);
    expect(screen.getByTestId("work-step-now")).toBeEmptyDOMElement();
  });

  it("etapa cortada aparece interrompida, com o ícone de parado e não o de falha", () => {
    renderSteps([step({ status: "interrupted", endedAt: undefined })]);
    expect(stepRow()).toHaveAttribute("data-status", "stopped");
    expect(screen.getByTestId("work-step-now")).toHaveTextContent("interrompida");
  });

  it("etapa que falhou sem frase diz que falhou", () => {
    renderSteps([step({ status: "failed" })]);
    expect(stepRow()).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("work-step-now")).toHaveTextContent("falhou");
  });

  it.each([
    ["interrupted", "interrompida"],
    ["failed", "falhou"],
  ] as const)("etapa %s com frase diz o status escrito e mostra a frase", (status, statusText) => {
    renderSteps([step({ status, summary: "Corrigi 1 de 2 achados" })]);
    expect(screen.getByTestId("work-step-now")).toHaveTextContent(`${statusText} · Corrigi 1 de 2 achados`);
  });

  it("etapa que termina com o painel aberto continua na tela", () => {
    const running = step({ status: "running", endedAt: undefined });
    const view = renderSteps([running]);
    view.rerender(stepsOnPanel([step({ summary: "2 commits" })]));
    expect(stepRow()).toHaveTextContent("2 commits");
    view.rerender(stepsOnPanel([step({ summary: "2 commits" }), step({ id: "s2", round: 2, status: "running", endedAt: undefined })]));
    expect(screen.getAllByTestId("work-step")).toHaveLength(2);
  });

  it("linha do tempo aberta lê de novo quando a etapa termina", async () => {
    const view = renderSteps([step({ status: "running", endedAt: undefined })]);
    await userEvent.click(stepRow());
    await screen.findByRole("dialog", { name: "Correções · rodada 1" });
    await vi.waitFor(() => expect(timelineReads()).toBe(1));
    view.rerender(stepsOnPanel([step({ summary: "2 commits" })]));
    await vi.waitFor(() => expect(timelineReads()).toBe(2));
  });

  it("clique abre a linha do tempo", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "owner" } };
      return { items: [{ kind: "tool", at: 2_000, id: "t1", name: "Read", input: { file_path: "src/pedidos.route.ts" } }] };
    });
    renderSteps([step()]);
    await userEvent.click(stepRow());
    const dialog = await screen.findByRole("dialog", { name: "Correções · rodada 1" });
    expect(get).toHaveBeenCalledWith("/cards/c1/work-steps/s1/timeline");
    expect(await within(dialog).findByTestId("sdk-timeline-tool")).toHaveTextContent("pedidos.route.ts");
  });

  it("linha do tempo indisponível avisa", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "owner" } };
      throw Object.assign(new Error("Request failed with status code 409"), { response: { status: 409, data: { error: "timeline_unavailable" } } });
    });
    renderSteps([step()]);
    await userEvent.click(stepRow());
    const dialog = await screen.findByRole("dialog", { name: "Correções · rodada 1" });
    expect(await within(dialog).findByText("A linha do tempo desta etapa não está mais disponível.")).toBeInTheDocument();
  });
});
