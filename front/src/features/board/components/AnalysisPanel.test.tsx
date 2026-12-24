import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";
import { cleanup, configure, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { apiReject, renderApp, setupState } from "@/test/render";
import { AnalysisPanel } from "./AnalysisPanel";
import { LANGUAGE_KEY, setLanguage } from "@/i18n";
import {
  LEGACY_ANALYSIS_DIMENSIONS, type AnalysisConversation, type AnalysisConversationResponse, type AnalysisFinding, type AnalysisReadModel,
  type AnalysisReport, type AnalysisTimelineEntry, type AnalysisTimelineEvent, type CardAnalysisResponse,
} from "@/api/types";
import type { CardState, CardStateKind } from "@/features/board/lib/board";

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

const doneReport = (over: Partial<AnalysisReport> = {}): AnalysisReport => ({
  cardId: "c1", prUrl: "https://github.com/acme/w/pull/312", prNumber: 312, analysedSha: "a1b2c3d".padEnd(40, "0"),
  stage: "done", summary: "Login por SSO no lugar da senha local.", refutedCount: 5, updatedAt: 1,
  dimensions: [
    { key: "correctness", status: "ran" }, { key: "security", status: "ran" }, { key: "performance", status: "ran" },
    { key: "contracts", status: "ran" }, { key: "tests", status: "ran" },
    { key: "repoRules", status: "skipped", reason: "o diff só toca configuração" },
  ],
  findings: [
    {
      id: "f1", severity: "blocking", dimension: "correctness", status: "fixed", commit: "9f3e2c1",
      title: "Sessão SSO não expira com o token", problem: "Quem perde o acesso continua logado.",
      file: "back/src/auth/sso.ts", line: 84, proof: { kind: "failing_test", ref: "sso.test.ts" }, fix: "Gravar expiresAt.",
    },
    {
      id: "f3", severity: "question", dimension: "security", status: "open",
      title: "Conta local continua aceitando senha?", problem: "Pode ser a intenção ou uma brecha.",
    },
  ],
  ...over,
});

const readModel = (
  report: AnalysisReport, verdict: AnalysisReadModel["verdict"], health: Partial<AnalysisReadModel["health"]> = {},
  uncheckedDimensions: AnalysisReadModel["uncheckedDimensions"] = [],
): AnalysisReadModel => ({
  analysis: report,
  health: { correctness: "ok", security: "attention", performance: "ok", contracts: "ok", tests: "ok", repoRules: "skipped", ...health },
  verdict,
  uncheckedDimensions,
  previousRounds: [],
  canRequestRound: false,
  canMerge: false,
  merging: false,
  timeline: [], steps: [],
});

function renderPanel(
  analysisAnswer: CardAnalysisResponse | Promise<CardAnalysisResponse>,
  onClose: () => void = () => {},
  answerConversation: () => AnalysisConversationResponse | Promise<AnalysisConversationResponse> = () => ({ conversation: null }),
  cardState?: CardState,
) {
  get.mockImplementation(async (url: string) => {
    if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
    if (url === "/setup/state") return setupState();
    if (url === "/cards/c1/analysis") return analysisAnswer;
    if (url === "/cards/c1/analysis/conversation") return answerConversation();
    throw new Error(`unexpected ${url}`);
  });
  return renderApp(<AnalysisPanel cardId="c1" cardState={cardState} onClose={onClose} />);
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

const stateOf = (kind: CardStateKind, summary?: string): CardState => ({ kind, label: kind, ...(summary ? { summary } : {}) });

async function renderReportTab(analysisAnswer: CardAnalysisResponse) {
  renderPanel(analysisAnswer);
  await userEvent.click(await screen.findByRole("tab", { name: "Relatório" }));
}

describe("painel da análise de PR", () => {
  it("mostra o veredito, as contagens e o estado de cada dimensão com o motivo de quem não rodou", async () => {
    await renderReportTab(readModel(doneReport(), "not_apt"));
    expect(await screen.findByRole("heading", { name: "Análise do PR #312" })).toBeInTheDocument();
    expect(screen.getByText("Não apto")).toBeInTheDocument();
    expect(screen.getByText("1 corrigido")).toBeInTheDocument();
    expect(screen.getByText("1 dúvida aberta")).toBeInTheDocument();
    expect(screen.getByText("5 derrubados na verificação")).toBeInTheDocument();
    const dimensions = screen.getByRole("list", { name: "Dimensões revisadas" });
    expect(within(dimensions).getByText("Segurança")).toBeInTheDocument();
    expect(within(dimensions).getByText("atenção")).toBeInTheDocument();
    expect(within(dimensions).getByText("fora do diff")).toBeInTheDocument();
    expect(within(dimensions).getByText("o diff só toca configuração")).toBeInTheDocument();
  });

  it("análise pelo /code-review e pelo /simplify mostra as duas fontes que o servidor julgou, sem contagem de derrubados", async () => {
    const { refutedCount: _refutedCount, ...reportWithoutRefutedCount } = doneReport({
      dimensions: [{ key: "codeReview", status: "ran" }, { key: "simplify", status: "not_run", reason: "o /simplify não rodou" }],
      findings: [{ ...doneReport().findings[0]!, dimension: "codeReview" }],
    });
    await renderReportTab({
      ...readModel(reportWithoutRefutedCount, "not_apt", {}, ["simplify"]), health: { codeReview: "ok", simplify: "not_run" },
    });
    const dimensions = await screen.findByRole("list", { name: "Dimensões revisadas" });
    const dimensionNames = within(dimensions).getAllByRole("listitem").map((item) => within(item).getAllByText(/./)[0]!.textContent);
    expect(dimensionNames).toEqual(["Revisão de código", "Simplificação"]);
    expect(within(dimensions).getByText("o /simplify não rodou")).toBeInTheDocument();
    expect(screen.getByText("Revisão de código", { selector: "article span" })).toBeInTheDocument();
    expect(screen.queryByText(/derrubad/)).not.toBeInTheDocument();
  });

  it("o resumo em tópicos aparece como lista, com o código marcado", async () => {
    renderPanel(readModel(doneReport({ summary: "- troca a senha pelo `sso`\n- sessão expira com o token" }), "not_apt"));
    await screen.findByRole("heading", { name: "Análise do PR #312" });
    expect(screen.getByText("troca a senha pelo", { exact: false }).closest("li")).toBeInTheDocument();
    expect(screen.getByText("sessão expira com o token").tagName).toBe("LI");
    expect(screen.getByText("sso").tagName).toBe("CODE");
  });

  it("dimensão que rodou com achado não verificado aparece em atenção, com o motivo, ao lado do não apto que o servidor manda", async () => {
    const dimensions = doneReport().dimensions.map((dimension) => dimension.key === "tests"
      ? { ...dimension, unverifiedCount: 2, reason: "2 achados sem veredito (o verificador não respondeu)" }
      : dimension);
    await renderReportTab(readModel(doneReport({ dimensions }), "not_apt", { tests: "attention" }, ["tests"]));
    expect(await screen.findByText("Não apto")).toBeInTheDocument();
    const testsDimension = within(screen.getByRole("list", { name: "Dimensões revisadas" })).getByText("Testes").closest("li")!;
    expect(within(testsDimension).getByText("atenção")).toBeInTheDocument();
    expect(within(testsDimension).getByText("2 achados sem veredito (o verificador não respondeu)")).toBeInTheDocument();
  });

  it("agrupa os achados por classe, com arquivo:linha, prova e o commit que corrigiu", async () => {
    await renderReportTab(readModel(doneReport(), "not_apt"));
    const blockers = await screen.findByRole("region", { name: "Bloqueantes" });
    expect(within(blockers).getByText("Sessão SSO não expira com o token")).toBeInTheDocument();
    expect(within(blockers).getByText("back/src/auth/sso.ts:84")).toBeInTheDocument();
    expect(within(blockers).getByText("corrigido em 9f3e2c1")).toBeInTheDocument();
    expect(within(blockers).getByText("teste que falha · sso.test.ts")).toBeInTheDocument();
    const questions = screen.getByRole("region", { name: "Dúvidas" });
    expect(within(questions).getByText("esperando decisão")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Sugestões" })).not.toBeInTheDocument();
  });

  it("achado fora do PR mostra a etiqueta, o que está acontecendo, o que a IA fará e a recomendação", async () => {
    const outside: AnalysisFinding = {
      id: "f9", severity: "question", dimension: "security", status: "open",
      title: "Conta local continua aceitando senha?", problem: "Pode ser a intenção ou uma brecha.",
      fix: "Restringir a senha local ao dono.", scope: "outside",
      recommendation: { choice: "leave", reason: "o código já existia antes do PR." },
    };
    await renderReportTab(readModel(doneReport({ findings: [outside] }), "not_apt"));
    const questions = await screen.findByRole("region", { name: "Dúvidas" });
    expect(within(questions).getByText("Fora do que o PR mudou")).toBeInTheDocument();
    expect(within(questions).getByText("O que está acontecendo")).toBeInTheDocument();
    expect(within(questions).getByText("O que a IA vai fazer se você mandar corrigir")).toBeInTheDocument();
    expect(within(questions).getByText("Restringir a senha local ao dono.")).toBeInTheDocument();
    expect(within(questions).getByText("Recomendação: Deixar como está. o código já existia antes do PR.")).toBeInTheDocument();
    expect(within(questions).queryByText("Como resolver")).not.toBeInTheDocument();
  });

  it("achado do PR mostra a etiqueta No que o PR mudou", async () => {
    const inside: AnalysisFinding = {
      id: "f8", severity: "question", dimension: "security", status: "open",
      title: "Conta local continua aceitando senha?", problem: "Pode ser a intenção ou uma brecha.", scope: "pr",
    };
    await renderReportTab(readModel(doneReport({ findings: [inside] }), "not_apt"));
    const questions = await screen.findByRole("region", { name: "Dúvidas" });
    expect(within(questions).getByText("No que o PR mudou")).toBeInTheDocument();
  });

  it("o rótulo do que a IA faz acompanha o estado do achado: aberto, corrigido e decidido", async () => {
    const open: AnalysisFinding = {
      id: "f7", severity: "blocking", dimension: "correctness", status: "open",
      title: "Aberto", problem: "Problema.", fix: "Gravar expiresAt.",
    };
    const fixed: AnalysisFinding = { ...open, id: "f6", status: "fixed", commit: "9f3e2c1", title: "Corrigido" };
    const decided: AnalysisFinding = { ...open, id: "f5", severity: "question", status: "decided", decision: "manter", title: "Decidido" };
    await renderReportTab(readModel(doneReport({ findings: [open, fixed, decided] }), "not_apt"));
    const openCard = (await screen.findByText("Aberto")).closest("article")!;
    const fixedCard = screen.getByText("Corrigido").closest("article")!;
    const decidedCard = screen.getByText("Decidido").closest("article")!;
    expect(within(openCard).getByText("O que a IA vai fazer se você mandar corrigir")).toBeInTheDocument();
    expect(within(fixedCard).getByText("O que a IA corrigiu")).toBeInTheDocument();
    expect(within(fixedCard).queryByText(/mandar corrigir/)).not.toBeInTheDocument();
    expect(within(decidedCard).getByText("Correção proposta")).toBeInTheDocument();
    expect(within(decidedCard).queryByText(/mandar corrigir/)).not.toBeInTheDocument();
  });

  it("achado antigo, sem escopo nem recomendação, não mostra etiqueta nem linha de recomendação", async () => {
    await renderReportTab(readModel(doneReport(), "not_apt"));
    const questions = await screen.findByRole("region", { name: "Dúvidas" });
    expect(within(questions).queryByText("Fora do que o PR mudou")).not.toBeInTheDocument();
    expect(within(questions).queryByText(/^Recomendação:/)).not.toBeInTheDocument();
  });

  it("bloqueante corrigido só na descrição do PR diz o que mudou no texto, no lugar do commit", async () => {
    const descriptionFix: AnalysisFinding = {
      id: "f2", severity: "blocking", dimension: "repoRules", status: "fixed",
      prDescriptionChange: "a seção Testes passou a citar o comando rodado",
      title: "A descrição do PR não diz como foi testado", problem: "Quem revisa não sabe o que foi verificado.",
      proof: { kind: "rule", ref: "AGENTS.md §14" }, fix: "Citar o comando na seção Testes.",
    };
    await renderReportTab(readModel(doneReport({ findings: [descriptionFix] }), "apt"));
    const blockers = await screen.findByRole("region", { name: "Bloqueantes" });
    expect(within(blockers).getByText("corrigido na descrição do PR: a seção Testes passou a citar o comando rodado")).toBeInTheDocument();
  });

  it("dúvida que a pessoa decidiu mostra a decisão dela no lugar de \"esperando decisão\" e sai da contagem de dúvidas abertas", async () => {
    const findings = doneReport().findings.map((finding) => finding.id === "f3"
      ? { ...finding, status: "decided" as const, decision: "fica: a conta local é só do admin" }
      : finding);
    await renderReportTab(readModel(doneReport({ findings }), "apt"));
    const questions = await screen.findByRole("region", { name: "Dúvidas" });
    expect(within(questions).getByText("decidido: fica: a conta local é só do admin")).toBeInTheDocument();
    expect(within(questions).queryByText("esperando decisão")).not.toBeInTheDocument();
    expect(screen.queryByText("1 dúvida aberta")).not.toBeInTheDocument();
  });

  it("a prova mostra o detalhe que o achado traz, junto do tipo e da referência", async () => {
    const [fixedBlocking, openQuestion] = doneReport().findings;
    const withDetail = { ...fixedBlocking!, proof: { kind: "scenario" as const, ref: "sso.ts:84", detail: "token expirado continua entrando" } };
    await renderReportTab(readModel(doneReport({ findings: [withDetail, openQuestion!] }), "not_apt"));
    const blockers = await screen.findByRole("region", { name: "Bloqueantes" });
    expect(within(blockers).getByText("cenário · sso.ts:84")).toBeInTheDocument();
    expect(within(blockers).getByText("token expirado continua entrando")).toBeInTheDocument();
  });

  it("o corpo tem overflow-y-auto, overflow-x-hidden e overflow-wrap:anywhere, para o caminho longo quebrar em vez de rolar de lado", async () => {
    await renderReportTab(readModel(doneReport(), "not_apt"));
    const body = (await screen.findByRole("list", { name: "Dimensões revisadas" })).parentElement;
    expect(body).toHaveClass("overflow-y-auto", "overflow-x-hidden", "[overflow-wrap:anywhere]");
  });

  it("frota indisponível mostra o motivo e o que fazer, sem achado nenhum", async () => {
    renderPanel(readModel(
      doneReport({ stage: "fleet_unavailable", unavailableReason: "the Workflow tool is not available", findings: [], dimensions: [] }),
      "not_apt",
      { correctness: "not_run", security: "not_run", performance: "not_run", contracts: "not_run", tests: "not_run", repoRules: "not_run" },
      [...LEGACY_ANALYSIS_DIMENSIONS],
    ));
    expect(await screen.findByText("A análise não rodou neste card")).toBeInTheDocument();
    expect(screen.getByText("the Workflow tool is not available")).toBeInTheDocument();
    expect(screen.getByText("Nada neste PR foi revisado.")).toBeInTheDocument();
    expect(screen.getByText(
      "Leia o motivo e resolva o que ele aponta; depois, peça a análise de novo na lista de PRs do projeto.",
    )).toBeInTheDocument();
    expect(screen.getByText("Análise não rodou")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Dimensões revisadas" })).not.toBeInTheDocument();
  });

  it("card sem relatório ainda mostra as duas fontes que vão ser julgadas, sem mandar acompanhar frota na Conversa", async () => {
    renderPanel({ analysis: null });
    await userEvent.click(await screen.findByRole("tab", { name: "Relatório" }));
    const pending = await screen.findByRole("status", { name: "O relatório sai quando a revisão terminar" });
    expect(within(pending).getByText("A revisão de código e a simplificação recebem aqui o veredito de cada uma.")).toBeInTheDocument();
    const dimensionNames = within(pending).getAllByRole("listitem").map((item) => item.textContent);
    expect(dimensionNames).toEqual(["Revisão de código", "Simplificação"]);
  });

  it.each<[string, CardStateKind]>([["parado", "paused"], ["concluído", "done"]])(
    "card %s sem relatório não anima o relatório saindo: diz que a análise não rodou",
    async (_case, kind) => {
      renderPanel({ analysis: null }, undefined, undefined, { kind, label: kind });
      await userEvent.click(await screen.findByRole("tab", { name: "Relatório" }));
      expect(await screen.findByText("A análise não rodou neste card")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "O relatório sai quando a revisão terminar" })).not.toBeInTheDocument();
    },
  );

  it("enquanto a leitura não chega, o relatório e a conversa mostram o esqueleto da tela, sem o texto cru de carregando", async () => {
    renderPanel(new Promise<CardAnalysisResponse>(() => {}), undefined, () => new Promise<AnalysisConversationResponse>(() => {}));
    expect(await screen.findByRole("status", { name: "Carregando o relatório" })).toBeInTheDocument();
    expect(screen.queryByText("Carregando")).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "O relatório sai quando a revisão terminar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Dimensões revisadas" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Conversa" }));
    expect(await screen.findByRole("status", { name: "Carregando a conversa" })).toBeInTheDocument();
  });

  it("leitura que falhou mostra o erro do servidor, nunca o esqueleto nem o painel de sem relatório", async () => {
    renderPanel(Promise.reject(apiReject(500, "analysis store unreadable")));
    expect(await screen.findByText("analysis store unreadable")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Carregando o relatório" })).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "O relatório sai quando a revisão terminar" })).not.toBeInTheDocument();
  });

  it("o botão de fechar fecha o painel", async () => {
    const onClose = vi.fn();
    renderPanel(readModel(doneReport(), "not_apt"), onClose);
    await userEvent.click(await screen.findByRole("button", { name: "Fechar a análise" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("andamento da correção no painel da análise", () => {
  const noConversation = () => ({ conversation: null });

  it.each<[CardStateKind, string]>([
    ["working", "A IA está corrigindo os achados."],
    ["needs_me", "A IA está esperando sua decisão no chat do card."],
    ["your_turn", "A IA parou sem fechar a análise. Abra o chat do card e mande continuar."],
    ["hibernated", "A IA parou sem fechar a análise. Abra o chat do card e mande continuar."],
  ])("com o card em %s, a correção ainda aberta diz o que a IA está fazendo", async (kind, text) => {
    renderPanel(readModel(doneReport({ stage: "analysed" }), "pending"), () => {}, noConversation, stateOf(kind));
    expect(await screen.findByRole("status", { name: "Andamento da correção" })).toHaveTextContent(text);
  });

  it("o andamento aparece também na aba Conversa, onde a frota já terminou", async () => {
    renderPanel(readModel(doneReport({ stage: "analysed" }), "pending"), () => {}, noConversation, stateOf("needs_me"));
    await userEvent.click(await screen.findByRole("tab", { name: "Conversa" }));
    expect(screen.getByRole("status", { name: "Andamento da correção" })).toHaveTextContent("A IA está esperando sua decisão no chat do card.");
  });

  it("depois do relatório final, o card parado nas dúvidas diz que a IA espera a decisão", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), () => {}, noConversation, stateOf("needs_me"));
    expect(await screen.findByRole("status", { name: "Andamento da correção" })).toHaveTextContent("A IA está esperando sua decisão no chat do card.");
  });

  it("depois do relatório final, o card trabalhando diz que a IA trabalha no PR, sem prometer correção", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), () => {}, noConversation, stateOf("working"));
    expect(await screen.findByRole("status", { name: "Andamento da correção" })).toHaveTextContent("A IA está trabalhando no PR.");
  });

  it("depois do relatório final, o card parado não mostra andamento", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), () => {}, noConversation, stateOf("your_turn"));
    await screen.findByText("Não apto");
    expect(screen.queryByRole("status", { name: "Andamento da correção" })).not.toBeInTheDocument();
  });

  it("card bloqueado mostra o motivo que o agente declarou junto do aviso", async () => {
    renderPanel(readModel(doneReport({ stage: "analysed" }), "pending"), () => {}, noConversation, stateOf("blocked", "push recusado pelo GitHub"));
    const progress = await screen.findByRole("status", { name: "Andamento da correção" });
    expect(progress).toHaveTextContent("A IA parou sem fechar a análise.");
    expect(progress).toHaveTextContent("push recusado pelo GitHub");
  });

  it("em inglês o andamento sai pelo i18n", async () => {
    setLanguage("en");
    renderPanel(readModel(doneReport({ stage: "analysed" }), "pending"), () => {}, noConversation, stateOf("working"));
    expect(await screen.findByRole("status", { name: "Fix progress" })).toHaveTextContent("The AI is fixing the findings.");
  });
});

describe("merge pelo painel da análise", () => {
  const aptRead = (over: Partial<AnalysisReadModel> = {}): AnalysisReadModel => ({
    ...readModel(doneReport({ findings: [] }), "apt", { security: "ok" }), canMerge: true, ...over,
  });

  it("sem canMerge o botão não aparece", async () => {
    renderPanel(aptRead({ canMerge: false }));
    expect(await screen.findByText("Apto")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mergear o PR #312" })).not.toBeInTheDocument();
  });

  it("PR já mergeado diz que foi mergeado, sem o botão", async () => {
    renderPanel(aptRead({ canMerge: false, mergedAt: 1 }));
    expect(await screen.findByText("PR #312 mergeado")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mergear o PR #312" })).not.toBeInTheDocument();
  });

  it("com canMerge o clique pede o merge do card, trava o botão enquanto envia e, mergeado, relê a análise", async () => {
    const mergeAnswer: { resolve: (body: unknown) => void } = { resolve: () => undefined };
    post.mockReturnValue(new Promise((resolve) => {
      mergeAnswer.resolve = resolve;
    }));
    renderPanel(aptRead());
    await userEvent.click(await screen.findByRole("button", { name: "Mergear o PR #312" }));
    expect(post).toHaveBeenCalledWith("/cards/c1/analysis/merge");
    const sending = screen.getByRole("button", { name: "Mergeando…" });
    expect(sending).toBeDisabled();
    const readsBefore = get.mock.calls.filter(([url]) => url === "/cards/c1/analysis").length;
    mergeAnswer.resolve({ result: { merged: true, reason: "merged", branch: "dev", cardBranch: "feat/sso" } });
    expect(await screen.findByText("PR #312 mergeado; o card foi para Concluído.")).toBeInTheDocument();
    await vi.waitFor(() => expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis").length).toBeGreaterThan(readsBefore));
  });

  it("merge recusado mostra o motivo do servidor e devolve o botão", async () => {
    post.mockRejectedValue(apiReject(409, "CI vermelho no PR"));
    renderPanel(aptRead());
    await userEvent.click(await screen.findByRole("button", { name: "Mergear o PR #312" }));
    expect(await screen.findByText("CI vermelho no PR")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear o PR #312" })).toBeEnabled();
  });

  it("com o servidor dizendo que o merge roda, o painel mostra Mergeando travado e o aviso do merge, mesmo sem ter clicado", async () => {
    renderPanel(aptRead({ merging: true }));
    expect(await screen.findByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.getByText("Mergeando no GitHub, preso ao commit que a análise conferiu.")).toBeInTheDocument();
  });

  const SHA = doneReport().analysedSha;

  it("caso real (PR #649): testes do merge rodando no commit da análise travam o botão com o aviso, e o painel relê sozinho até o veredito", async () => {
    const reads = { count: 0 };
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
      if (url === "/setup/state") return setupState();
      if (url === "/cards/c1/analysis/conversation") return { conversation: null };
      reads.count += 1;
      return aptRead({
        mergeGate: reads.count > 1
          ? { cardId: "c1", analysedSha: SHA, sha: "c0ffee1".padEnd(40, "0"), state: "passed", at: 2 }
          : { cardId: "c1", analysedSha: SHA, state: "running", at: 1 },
      });
    });
    renderApp(<AnalysisPanel cardId="c1" onClose={() => {}} />);
    expect(await screen.findByRole("button", { name: "Testes do merge rodando…" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Testes do merge rodando no commit que a análise conferiu: o botão libera quando ficarem verdes.");
    expect(await screen.findByRole("button", { name: "Mergear o PR #312" }, { timeout: 8_000 })).toBeEnabled();
    expect(screen.getByText("Testes do merge verdes no commit que a análise conferiu (c0ffee1).")).toBeInTheDocument();
  });

  it("testes do merge vermelhos no commit da análise: mostram a saída, não oferecem o merge, e 'Rodar os testes de novo' pede o gate e relê", async () => {
    post.mockResolvedValue({ mergeGate: { cardId: "c1", analysedSha: SHA, state: "running", at: 2 } });
    renderPanel(aptRead({ mergeGate: { cardId: "c1", analysedSha: SHA, state: "failed", output: "FAIL src/pix.test.ts", at: 1 } }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Os testes do merge falharam: o merge fica barrado até eles passarem.");
    expect(within(alert).getByText("FAIL src/pix.test.ts")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mergear o PR #312" })).not.toBeInTheDocument();
    const readsBefore = get.mock.calls.filter(([url]) => url === "/cards/c1/analysis").length;
    await userEvent.click(screen.getByRole("button", { name: "Rodar os testes de novo" }));
    expect(post).toHaveBeenCalledWith("/cards/c1/analysis/merge-gate");
    await vi.waitFor(() => expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis").length).toBeGreaterThan(readsBefore));
  });

  it("PR analisado em repo sem verify:changed: o painel diz que falta o script, não que os testes falharam", async () => {
    renderPanel(aptRead({ mergeGate: { cardId: "c1", analysedSha: SHA, state: "failed", output: "o repositório não tem o script verify:changed", at: 1, noVerifyScript: true } }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("O merge fica barrado: o repositório não tem o script verify:changed");
    expect(alert).not.toHaveTextContent("Os testes do merge falharam");
  });

  it("em inglês o estado dos testes do merge sai pelo i18n", async () => {
    setLanguage("en");
    renderPanel(aptRead({ mergeGate: { cardId: "c1", analysedSha: SHA, state: "failed", output: "x", at: 1 } }));
    expect(await screen.findByRole("button", { name: "Run the checks again" })).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("The merge checks failed: the merge stays blocked until they pass.");
  });

  it.each<[string, Error]>([
    ["409 merging (o clique anterior ainda roda)", Object.assign(new Error("409"), { response: { status: 409, data: { error: "merge já em andamento", reason: "merging" } } })],
    ["proxy que desistiu da requisição longa", apiReject(524, "")],
  ])("clique com resposta %s não vira erro: relê e segue em Mergeando enquanto o servidor diz merging", async (_case, failure) => {
    post.mockRejectedValue(failure);
    const reads = { count: 0 };
    get.mockImplementation(async (url: string) => {
      if (url === "/auth/me") return { user: { id: "u1", username: "mussa", role: "member" } };
      if (url === "/setup/state") return setupState();
      if (url === "/cards/c1/analysis/conversation") return { conversation: null };
      reads.count += 1;
      return aptRead({ merging: reads.count > 1 });
    });
    renderApp(<AnalysisPanel cardId="c1" onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Mergear o PR #312" }));
    expect(await screen.findByRole("button", { name: "Mergeando…" })).toBeDisabled();
    expect(screen.queryByText("merge já em andamento")).not.toBeInTheDocument();
  });

  it("último merge barrado no commit analisado: o painel diz o motivo e a saída antes do clique e oferece tentar de novo", async () => {
    renderPanel(aptRead({ lastMergeRefusal: {
      cardId: "c1", analysedSha: doneReport().analysedSha, reason: "gate", output: "FAIL back/x.test.ts", by: "mussa", at: 1,
    } }));
    expect(await screen.findByText("O último merge não saiu: a verificação (o CI do GitHub, ou o verify:changed quando o repositório não tem CI) ficou vermelha ou não chegou a rodar.")).toBeInTheDocument();
    expect(screen.getByText("FAIL back/x.test.ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar o merge do PR #312 de novo" })).toBeEnabled();
  });

  it("último merge barrado porque o repo não tem verify:changed: o painel manda adicionar o script", async () => {
    renderPanel(aptRead({ lastMergeRefusal: {
      cardId: "c1", analysedSha: doneReport().analysedSha, reason: "no_verify_script", output: "o repositório não tem o script verify:changed", by: "mussa", at: 1,
    } }));
    expect(await screen.findByText(
      "O último merge não saiu: o repositório não tem o script verify:changed. Adicione o script verify:changed ao package.json; o vibehub roda ele no commit que vai entrar e só mergeia com ele verde.",
    )).toBeInTheDocument();
  });

  it("último merge barrado por conflito com a base: o painel diz o conflito e o que fazer, sem a saída do gh", async () => {
    renderPanel(aptRead({ lastMergeRefusal: {
      cardId: "c1", analysedSha: doneReport().analysedSha, reason: "conflict", output: "o PR tem conflito com dev", by: "mussa", at: 1,
    } }));
    expect(await screen.findByText(
      "O último merge não saiu: o PR está em conflito com a base. Peça ao card do PR para trazer a base (git merge), testar e subir; depois tente de novo.",
    )).toBeInTheDocument();
  });

  it("resposta perdida e servidor sem merge rodando, sem recusa e sem merge: avisa que o resultado não foi confirmado", async () => {
    post.mockRejectedValue(apiReject(502, ""));
    renderPanel(aptRead());
    await userEvent.click(await screen.findByRole("button", { name: "Mergear o PR #312" }));
    expect(await screen.findByText("Não deu para confirmar o merge: a conexão caiu e o servidor não tem merge rodando nem recusa registrada. Confira o PR no GitHub antes de tentar de novo.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mergear o PR #312" })).toBeEnabled();
  });

  it("recusa por outro motivo que não o gate mostra o texto genérico e a saída, nunca o código interno do motivo", async () => {
    renderPanel(aptRead({
      lastMergeRefusal: { cardId: "c1", analysedSha: doneReport().analysedSha, reason: "push_failed", output: "rejected: non-fast-forward", by: "mussa", at: 1 },
    }));
    expect(await screen.findByText("O último merge não saiu. Saída do vibehub:")).toBeInTheDocument();
    expect(screen.getByText("rejected: non-fast-forward")).toBeInTheDocument();
    expect(screen.queryByText(/push_failed/)).not.toBeInTheDocument();
  });

  it("em inglês o botão e o resultado saem pelo i18n", async () => {
    setLanguage("en");
    post.mockResolvedValue({ result: { merged: true, reason: "merged", branch: "dev", cardBranch: "feat/sso" } });
    renderPanel(aptRead());
    await userEvent.click(await screen.findByRole("button", { name: "Merge PR #312" }));
    expect(await screen.findByText("PR #312 merged; the card moved to Done.")).toBeInTheDocument();
  });
});

describe("aba Conversa: a correção depois da frota", () => {
  const ANALYSED = "a1b2c3d".padEnd(40, "0");
  const at = (minute: number) => Date.UTC(2026, 10, 24, 13, minute);
  const entry = (event: AnalysisTimelineEvent, minute: number): AnalysisTimelineEntry => ({ ...event, cardId: "c1", analysedSha: ANALYSED, at: at(minute) });
  const fixingTimeline: AnalysisTimelineEntry[] = [
    entry({ kind: "report", stage: "analysed", fixed: 0, decided: 0, open: 2 }, 0),
    entry({ kind: "fixing", findingId: "f1" }, 1),
    entry({ kind: "fixed", findingId: "f1", commit: "9f3e2c1".padEnd(40, "0") }, 2),
    entry({ kind: "recheck", outcome: "clean" }, 3),
    entry({ kind: "delivered", reason: "gate", stopped: true, output: "lint: 12 erros em FormasPagamento.page.tsx" }, 4),
    entry({ kind: "report", stage: "done", fixed: 1, decided: 0, open: 1 }, 5),
  ];
  const openConversation = async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "Conversa" }));
  };

  it("mostra em ordem o achado corrigido com o commit, a reconferência, a entrega com o motivo do gate e o relatório final", async () => {
    renderPanel({ ...readModel(doneReport(), "not_apt"), timeline: fixingTimeline }, () => {}, () => ({ conversation: null }), stateOf("working"));
    await openConversation();
    const steps = within(await screen.findByRole("list", { name: "Correção" })).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual([
      expect.stringContaining("Relatório gravado: 2 achados para tratar"),
      expect.stringContaining("Corrigindo f1 · Sessão SSO não expira com o token"),
      expect.stringContaining("f1 corrigido no commit 9f3e2c1 · Sessão SSO não expira com o token"),
      expect.stringContaining("Reconferência das correções: nada novo"),
      expect.stringContaining("Entrega parada: a verificação do PR não passou"),
      expect.stringContaining("Relatório final · corrigidos: 1 · decididos: 0 · abertos: 1"),
    ]);
    expect(steps[4]).toHaveTextContent("lint: 12 erros em FormasPagamento.page.tsx");
    expect(steps[1]).toHaveTextContent("10:01");
  });

  it("o achado que a IA está corrigindo agora fica marcado como em andamento", async () => {
    const timeline = [entry({ kind: "fixing", findingId: "f1" }, 1)];
    renderPanel({ ...readModel(doneReport({ stage: "analysed" }), "pending"), timeline }, () => {}, () => ({ conversation: null }), stateOf("working"));
    await openConversation();
    const [step] = within(await screen.findByRole("list", { name: "Correção" })).getAllByRole("listitem");
    expect(step).toHaveAttribute("aria-current", "step");
  });

  it("depois do done, as dúvidas abertas aparecem como esperando a pessoa", async () => {
    renderPanel({ ...readModel(doneReport(), "not_apt"), timeline: fixingTimeline }, () => {}, () => ({ conversation: null }), stateOf("needs_me"));
    await openConversation();
    const waiting = await screen.findByRole("list", { name: "Esperando você no chat do card" });
    expect(within(waiting).getByRole("listitem")).toHaveTextContent("f3 · Conta local continua aceitando senha?");
  });

  it("análise concluída antes da linha do tempo existir não diz que a IA não começou", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), () => {}, () => ({ conversation: null }), stateOf("done"));
    await openConversation();
    await screen.findByRole("list", { name: "Correção" });
    expect(screen.queryByText("A IA ainda não começou a corrigir os achados.")).toBeNull();
    expect(screen.queryByRole("list", { name: "Esperando você no chat do card" })).toBeNull();
  });

  it("sem passo de correção ainda, a Conversa diz que a IA não começou", async () => {
    renderPanel(readModel(doneReport({ stage: "analysed" }), "pending"), () => {}, () => ({ conversation: null }), stateOf("working"));
    await openConversation();
    expect(await screen.findByText("A IA ainda não começou a corrigir os achados.")).toBeInTheDocument();
  });
});

describe("aba Conversa: a frota conversando como um chat em grupo", () => {
  const fleetTalk: AnalysisConversationResponse = {
    conversation: {
      runId: "wf_a1", finished: false,
      agents: [
        { id: "a1", label: "revisão:security", phase: "Revisão", status: "done", modelLabel: "Sonnet 5.5" },
        { id: "a2", label: "verificação:security · token vaza", phase: "Verificação", status: "running", modelLabel: "Opus 5.5" },
      ],
      items: [
        { agentId: "a1", at: 1, kind: "thinking" },
        { agentId: "a1", at: 2, kind: "tool", tool: "Read", target: "back/src/auth.ts" },
        { agentId: "a1", at: 3, kind: "result", text: "export function login() {}" },
        { agentId: "a1", at: 4, kind: "text", text: "O token vaza no log." },
        { agentId: "a2", at: 5, kind: "text", text: "Refutado: o log mascara o token." },
      ],
    },
  };

  const openConversation = async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "Conversa" }));
  };

  it("com a conversa de uma frota gravada, o painel abre nela, e o relatório fica na outra aba", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => fleetTalk);
    expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Conversa" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "Relatório" }));
    expect(await screen.findByRole("list", { name: "Dimensões revisadas" })).toBeInTheDocument();
  });

  it.each<[string, CardStateKind]>([["trabalhando", "working"], ["parado", "your_turn"]])(
    "análise sem frota gravada, com o card %s, abre no Relatório e a Conversa diz que o revisor roda o /code-review, sem esperar frota nem reler",
    async (_case, kind) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => { vi.useRealTimers(); });
      renderPanel({ analysis: null }, undefined, () => ({ conversation: null }), stateOf(kind));
      expect(await screen.findByRole("tab", { name: "Relatório" })).toHaveAttribute("aria-selected", "true");
      await openConversation();
      expect(await screen.findByText("O revisor roda o /code-review da Anthropic; os achados aparecem no Relatório.")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Reunindo a frota de agentes" })).not.toBeInTheDocument();
      const readsBefore = get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation").length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation")).toHaveLength(readsBefore);
    },
  );

  it("análise com etapas e sem relatório ainda abre na Conversa com as etapas, sem rótulo de lado e no lugar da frase", async () => {
    const codeReview = { id: "s1", flow: { kind: "analysis" as const }, round: 1, kind: "codeReview" as const, startedAt: 1_000, status: "running" as const, actions: 4 };
    renderPanel({ analysis: null, steps: [codeReview] }, undefined, () => ({ conversation: null }), stateOf("working"));
    const row = await screen.findByTestId("work-step");
    expect(screen.getByRole("tab", { name: "Conversa" })).toHaveAttribute("aria-selected", "true");
    expect(row).toHaveAttribute("data-status", "running");
    expect(row).toHaveTextContent("Code review");
    expect(screen.queryByText(/^Revisor \(/)).toBeNull();
    expect(screen.queryByText("O revisor roda o /code-review da Anthropic; os achados aparecem no Relatório.")).toBeNull();
  });

  it("análise com etapas não busca a conversa da frota, que a aba não mostra", async () => {
    const codeReview = { id: "s1", flow: { kind: "analysis" as const }, round: 1, kind: "codeReview" as const, startedAt: 1_000, status: "running" as const, actions: 4 };
    renderPanel({ ...readModel(doneReport(), "not_apt"), steps: [codeReview] }, undefined, () => fleetTalk, stateOf("working"));
    await screen.findByTestId("work-step");
    await screen.findByRole("tab", { name: "Conversa" });
    expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation")).toEqual([]);
  });

  it("conversa de frota gravada que ainda não terminou continua sendo relida até terminar", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    const answers = [fleetTalk];
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => answers[answers.length - 1]!, stateOf("working"));
    expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
    answers.push({ conversation: { ...fleetTalk.conversation!, finished: true } });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await screen.findByText("Frota terminou · 1 de 2 agentes responderam")).toBeInTheDocument();
  });

  it("um agente que termina enquanto outro ainda digita faz a conversa descer até a fala nova", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
    });
    onTestFinished(() => { vi.useRealTimers(); });
    const bothTyping: AnalysisConversationResponse = {
      conversation: {
        runId: "wf_a1", finished: false,
        agents: [
          { id: "a1", label: "revisão:security", phase: "Revisão", status: "running" },
          { id: "a2", label: "revisão:correctness", phase: "Revisão", status: "running" },
        ],
        items: [],
      },
    };
    const securityAnswered: AnalysisConversationResponse = {
      conversation: {
        ...bothTyping.conversation!,
        agents: [{ ...bothTyping.conversation!.agents[0]!, status: "done" }, bothTyping.conversation!.agents[1]!],
        items: [{ agentId: "a1", at: 1, kind: "text", text: "O token vaza no log." }],
      },
    };
    const answers = [bothTyping];
    renderPanel({ analysis: null }, undefined, () => answers[answers.length - 1]!, stateOf("working"));
    expect(await screen.findAllByTestId("fleet-chat-typing")).toHaveLength(2);
    const scroller = screen.getByTestId("analysis-conversation-scroller");
    const layout = { scrollHeight: 1_000, scrollTop: 600 };
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => layout.scrollHeight });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true, get: () => layout.scrollTop, set: (top: number) => { layout.scrollTop = top; },
    });
    answers.push(securityAnswered);
    layout.scrollHeight = 1_300;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(700);
    expect(layout.scrollTop).toBe(900);
  });

  it("rodada 2 pedida numa análise antiga com a conversa da rodada 1 terminada: a conversa fica, sem esperar frota nova nem reler", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    const roundOneTalk: AnalysisConversationResponse = {
      conversation: {
        runId: "wf_a054e500-7e6", finished: true,
        agents: [{ id: "a1", label: "juiz", phase: "Juiz", status: "done" }],
        items: [{ agentId: "a1", at: Date.UTC(2026, 11, 3, 19, 54), kind: "text", text: "4 achados da rodada 1." }],
      },
    };
    const roundTwoAsked = doneReport({ nextRound: { round: 2, requestedBy: "albert", at: Date.UTC(2026, 11, 3, 23, 43) } });
    renderPanel(readModel(roundTwoAsked, "pending"), undefined, () => roundOneTalk, stateOf("working"));
    expect(await screen.findByText("4 achados da rodada 1.")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Reunindo a frota de agentes" })).not.toBeInTheDocument();
    const readsBefore = get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation").length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation")).toHaveLength(readsBefore);
  });

  describe("rodada 2 pedida com o card trabalhando", () => {
    const roundTwoAskedAt = 1_000;
    const roundTwoAsked = doneReport({ nextRound: { round: 2, requestedBy: "albert", at: roundTwoAskedAt } });
    const roundOneFix: AnalysisTimelineEntry = {
      kind: "fixed", findingId: "f1", commit: "9f3e2c1".padEnd(40, "0"), cardId: "c1", analysedSha: roundTwoAsked.analysedSha, at: 500,
    };
    const roundOneTalk = (over: Partial<AnalysisConversation> = {}): AnalysisConversationResponse => ({
      conversation: { ...fleetTalk.conversation!, finished: true, ...over },
    });
    const precedes = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

    it("a correção da rodada 1 fica acima da divisória da rodada 2 quando a conversa gravada é a da rodada 2", async () => {
      const roundTwoTalk: AnalysisConversationResponse = {
        conversation: {
          runId: "wf_2", finished: false,
          agents: [{ id: "b1", label: "revisão:correctness", phase: "Revisão", status: "running" }],
          items: [{ agentId: "b1", at: roundTwoAskedAt + 1, kind: "text", text: "Lendo o que mudou." }],
        },
      };
      renderPanel({ ...readModel(roundTwoAsked, "pending"), timeline: [roundOneFix] }, undefined, () => roundTwoTalk, stateOf("working"));
      expect(await screen.findByText("Lendo o que mudou.")).toBeInTheDocument();
      expect(precedes(screen.getByRole("heading", { name: "Correção" }), screen.getByRole("separator", { name: "Rodada 2" }))).toBe(true);
    });

    it("com etapas, elas ficam acima da linha do tempo mesmo quando a conversa gravada é a da rodada 2", async () => {
      const roundTwoTalk: AnalysisConversationResponse = {
        conversation: {
          runId: "wf_2", finished: false,
          agents: [{ id: "b1", label: "revisão:correctness", phase: "Revisão", status: "running" }],
          items: [{ agentId: "b1", at: roundTwoAskedAt + 1, kind: "text", text: "Lendo o que mudou." }],
        },
      };
      const codeReview = { id: "s1", flow: { kind: "analysis" as const }, round: 2, kind: "codeReview" as const, startedAt: roundTwoAskedAt, status: "running" as const };
      renderPanel({ ...readModel(roundTwoAsked, "pending"), timeline: [roundOneFix], steps: [codeReview] }, undefined, () => roundTwoTalk, stateOf("working"));
      const row = await screen.findByTestId("work-step");
      expect(precedes(row, screen.getByRole("heading", { name: "Correção" }))).toBe(true);
    });

    it("frota da rodada 1 com agente que nunca respondeu continua sendo da rodada 1, sem divisória da rodada 2 nem frota se reunindo", async () => {
      const stuckAgents = [fleetTalk.conversation!.agents[0]!, { ...fleetTalk.conversation!.agents[1]!, status: "running" as const }];
      renderPanel(readModel(roundTwoAsked, "pending"), undefined, () => roundOneTalk({ finished: false, agents: stuckAgents }), stateOf("working"));
      expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
      expect(screen.queryByRole("separator", { name: "Rodada 2" })).not.toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Reunindo a frota de agentes" })).not.toBeInTheDocument();
    });

    it("abrir o painel com a rodada 2 pedida não faz as falas da rodada 1 chegarem de novo", async () => {
      renderPanel(readModel(roundTwoAsked, "pending"), undefined, () => roundOneTalk(), stateOf("working"));
      const roundOneSpeech = await screen.findByText("O token vaza no log.");
      expect(roundOneSpeech.closest("li")).toHaveAttribute("data-arrived", "false");
    });
  });

  it("rodada 2 pedida com o card parado antes de a frota nova começar: a conversa da rodada 1 não ganha a divisória da rodada 2", async () => {
    const roundOneTalk: AnalysisConversationResponse = { conversation: { ...fleetTalk.conversation!, finished: true } };
    const roundTwoAsked = doneReport({ nextRound: { round: 2, requestedBy: "albert", at: 1_000 } });
    renderPanel(readModel(roundTwoAsked, "pending"), undefined, () => roundOneTalk, stateOf("your_turn"));
    expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Rodada 2" })).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Reunindo a frota de agentes" })).not.toBeInTheDocument();
  });

  it("sem rodada pedida, a conversa da frota terminada não ganha divisória de rodada nem fica relendo", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => ({ conversation: { ...fleetTalk.conversation!, finished: true } }), stateOf("working"));
    expect(await screen.findByText("O token vaza no log.")).toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    const readsBefore = get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation").length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis/conversation")).toHaveLength(readsBefore);
  });

  it("a aba Conversa vem antes da aba Relatório", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => fleetTalk);
    await screen.findByRole("tab", { name: "Relatório" });
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Conversa", "Relatório"]);
  });

  it("cada fala é um balão com quem falou e o modelo; ferramenta não vira balão e quem ainda trabalha está digitando, no grupo da própria fala", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => fleetTalk);
    await openConversation();
    const messages = await screen.findAllByTestId("fleet-chat-message");
    expect(messages).toHaveLength(2);
    expect(messages[0]).toHaveTextContent("Revisão de Segurança");
    expect(messages[0]).toHaveTextContent("Sonnet 5.5");
    expect(messages[0]).toHaveTextContent("O token vaza no log.");
    expect(messages[1]).toHaveTextContent("Verificação de Segurança");
    expect(messages[1]).toHaveTextContent("Opus 5.5");
    expect(screen.queryByText(/Read · back\/src\/auth.ts/)).toBeNull();
    expect(screen.queryByText("export function login() {}")).toBeNull();
    const typing = screen.getByTestId("fleet-chat-typing");
    expect(typing).toHaveTextContent("digitando");
    expect(typing).not.toHaveTextContent("Verificação de Segurança");
    expect(screen.getByText("Frota conversando · 1 de 2 agentes responderam")).toBeInTheDocument();
  });

  it("quem trabalha com uma ferramenta na mão diz qual, no digitando", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => ({
      conversation: { ...fleetTalk.conversation!, items: [{ agentId: "a2", at: 1, kind: "tool", tool: "Read", target: "back/src/log.ts" }] },
    }));
    await openConversation();
    expect(await screen.findByTestId("fleet-chat-typing")).toHaveTextContent("Read · back/src/log.ts");
  });

  it("fala em JSON (achados ou veredito) vira a lista de achados e o veredito com a evidência, citando o achado", async () => {
    const structured: AnalysisConversationResponse = {
      conversation: {
        ...fleetTalk.conversation!,
        items: [
          { agentId: "a1", at: 1, kind: "text", text: JSON.stringify({ findings: [{ title: "token vaza no log" }] }) },
          { agentId: "a2", at: 2, kind: "text", text: JSON.stringify({ confirmed: false, evidence: "o log mascara o token" }) },
        ],
      },
    };
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => structured);
    await openConversation();
    const messages = await screen.findAllByTestId("fleet-chat-message");
    expect(messages[0]).toHaveTextContent("1 achado");
    expect(within(messages[0]!).getByRole("listitem")).toHaveTextContent("token vaza no log");
    expect(within(messages[1]!).getByText("Derrubado")).toBeInTheDocument();
    expect(messages[1]).toHaveTextContent("o log mascara o token");
    expect(within(messages[1]!).getByRole("button", { name: "Ver a fala respondida: token vaza" })).toBeInTheDocument();
  });

  it("fala em markdown sai renderizada e a longa vem recolhida, com ver mais e ver menos", async () => {
    const longSpeech = `Achei **2 problemas**:\n\n${Array.from({ length: 12 }, (_, line) => `- item ${line + 1}`).join("\n")}`;
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => ({
      conversation: { ...fleetTalk.conversation!, items: [{ agentId: "a1", at: 1, kind: "text", text: longSpeech }] },
    }));
    await openConversation();
    const [message] = await screen.findAllByTestId("fleet-chat-message");
    expect(within(message!).getByText("2 problemas").tagName).toBe("STRONG");
    expect(within(message!).getAllByRole("listitem")).toHaveLength(12);
    expect(within(message!).getByTestId("fleet-chat-speech")).toHaveAttribute("data-collapsed", "true");
    await userEvent.click(within(message!).getByRole("button", { name: "ver mais" }));
    expect(within(message!).getByTestId("fleet-chat-speech")).toHaveAttribute("data-collapsed", "false");
    expect(within(message!).getByRole("button", { name: "ver menos" })).toBeInTheDocument();
  });

  it("leitura que falhou mostra o erro do servidor", async () => {
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => Promise.reject(apiReject(502, "runner parado")));
    await openConversation();
    expect(await screen.findByText("runner parado")).toBeInTheDocument();
  });

  it("em inglês a aba e o estado da frota saem pelo i18n", async () => {
    setLanguage("en");
    renderPanel(readModel(doneReport(), "not_apt"), undefined, () => ({
      conversation: { ...fleetTalk.conversation!, finished: true, agents: fleetTalk.conversation!.agents.map((agent) => ({ ...agent, status: "done" as const })) },
    }));
    await userEvent.click(await screen.findByRole("tab", { name: "Conversation" }));
    expect(await screen.findByText("Fleet finished · 2 of 2 agents answered")).toBeInTheDocument();
    expect(screen.getAllByTestId("fleet-chat-message")).toHaveLength(2);
    expect(screen.queryByTestId("fleet-chat-typing")).toBeNull();
  });
});

describe("painel da análise com rodadas", () => {
  const ROUND_2_SHA = "b2c3d4e".padEnd(40, "0");
  const round1 = doneReport();
  const round2 = doneReport({
    round: 2, analysedSha: ROUND_2_SHA, summary: "Rodada 2: o fluxo novo de convite.",
    findings: [{
      id: "r1-f3", fromRound: 1, severity: "question", dimension: "security", status: "open",
      title: "Conta local continua aceitando senha?", problem: "Pode ser a intenção ou uma brecha.",
    }],
  });

  it("mostra a rodada atual no cabeçalho", async () => {
    renderPanel({ ...readModel(round2, "not_apt"), previousRounds: [{ ...round1, verdict: "not_apt" as const }] });
    expect(await screen.findByRole("heading", { name: "Análise do PR #312 · rodada 2" })).toBeInTheDocument();
  });

  it("achado herdado diz de qual rodada veio", async () => {
    await renderReportTab({ ...readModel(round2, "not_apt"), previousRounds: [{ ...round1, verdict: "not_apt" as const }] });
    const questions = await screen.findByRole("region", { name: "Dúvidas" });
    expect(within(questions).getByText("da rodada 1")).toBeInTheDocument();
  });

  it("a aba Relatório lista as rodadas anteriores", async () => {
    await renderReportTab({ ...readModel(round2, "not_apt"), previousRounds: [{ ...round1, verdict: "not_apt" as const }] });
    const previous = await screen.findByRole("region", { name: "Rodadas anteriores" });
    expect(within(previous).getByText("Rodada 1")).toBeInTheDocument();
  });

  it("o botão Analisar o que mudou aparece no painel quando o servidor libera", async () => {
    renderPanel({ ...readModel(round1, "apt"), canRequestRound: true });
    expect(await screen.findByRole("button", { name: "Analisar o que mudou" })).toBeInTheDocument();
  });

  it("clicar em Analisar o que mudou relê a análise", async () => {
    post.mockResolvedValue({ round: 2, delivered: true });
    renderPanel({ ...readModel(round1, "apt"), canRequestRound: true });
    await userEvent.click(await screen.findByRole("button", { name: "Analisar o que mudou" }));
    await vi.waitFor(() => expect(get.mock.calls.filter(([url]) => url === "/cards/c1/analysis").length).toBeGreaterThan(1));
  });

  it("a linha do tempo mostra só os passos da rodada atual", async () => {
    const step = (analysedSha: string, event: AnalysisTimelineEvent, at: number): AnalysisTimelineEntry => ({ ...event, cardId: "c1", analysedSha, at });
    const timeline = [
      step(round1.analysedSha, { kind: "fixing", findingId: "f1" }, 1),
      step(ROUND_2_SHA, { kind: "report", stage: "analysed", fixed: 0, decided: 0, open: 1 }, 2),
    ];
    renderPanel({ ...readModel(round2, "not_apt"), previousRounds: [{ ...round1, verdict: "not_apt" as const }], timeline });
    await userEvent.click(await screen.findByRole("tab", { name: "Conversa" }));
    const steps = within(await screen.findByRole("list", { name: "Correção" })).getAllByRole("listitem");
    expect(steps.map((listed) => listed.textContent)).toEqual([expect.stringContaining("Relatório gravado")]);
  });
});
