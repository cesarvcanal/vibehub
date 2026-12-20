import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import type { WorkStepTimelineResponse, WorkStepView } from "@/api/types";
import { WorkSteps } from "@/features/review/components/WorkSteps.component";
import { WorkStepTimeline } from "@/features/review/components/WorkStepTimeline.component";
import { api } from "@/lib/api";

const T0 = Date.UTC(2026, 11, 19, 17, 2, 0);
const minute = (n: number) => T0 + n * 60_000;
const UNAVAILABLE_STEP_ID = "fixes-1";

const TIMELINE: WorkStepTimelineResponse = {
  items: [
    { kind: "tool", at: minute(22), endedAt: minute(22) + 2_000, id: "t1", name: "Bash", input: { description: "Diff desde a rodada 1", command: "git diff 6835fb3..HEAD" }, result: { lines: 180 } },
    { kind: "tool", at: minute(23), endedAt: minute(23) + 1_000, id: "t2", name: "Read", input: { file_path: "back/src/services/caixa/caixa.route.ts" }, result: { lines: 96 } },
    { kind: "tool", at: minute(24), endedAt: minute(24) + 3_000, id: "t3", name: "Grep", input: { pattern: "fecharCaixa", path: "back/src" }, result: { lines: 4 } },
    { kind: "tool", at: minute(25), id: "t4", name: "Read", input: { file_path: "back/src/services/caixa/caixa.service.ts" } },
  ],
};

const fakeTimelineAdapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const unavailable = config.url?.includes(`/work-steps/${UNAVAILABLE_STEP_ID}/`) === true;
  const response = { data: unavailable ? { error: "timeline_unavailable" } : TIMELINE, status: unavailable ? 409 : 200, statusText: "", headers: {}, config };
  if (unavailable) throw new AxiosError("Request failed with status code 409", AxiosError.ERR_BAD_REQUEST, config, undefined, response);
  return response;
};

function FakeTimelineServer({ children }: { children: React.ReactNode }) {
  const client = useQueryClient();
  const [ready] = React.useState(() => {
    api.defaults.adapter = fakeTimelineAdapter;
    client.setQueryDefaults(["work-step-timeline"], { enabled: true });
    return true;
  });
  return ready ? <>{children}</> : null;
}

const reviewer = (over: Partial<WorkStepView>): WorkStepView => ({
  id: "review", flow: { kind: "review", side: "reviewer" }, round: 1, kind: "codeReview", startedAt: minute(0), status: "done", ...over,
});
const author = (over: Partial<WorkStepView>): WorkStepView => ({
  id: "fixes", flow: { kind: "review", side: "author" }, round: 1, kind: "fixes", startedAt: minute(7), status: "done", ...over,
});
const analysis = (over: Partial<WorkStepView>): WorkStepView => ({
  id: "a-review", flow: { kind: "analysis" }, round: 1, kind: "codeReview", startedAt: minute(0), status: "done", ...over,
});

const REVIEW_TWO_ROUNDS: WorkStepView[] = [
  reviewer({ id: "review-1", endedAt: minute(6) + 12_000, actions: 41, summary: "3 achados: 2 bloqueiam, 1 sugestão" }),
  author({ id: UNAVAILABLE_STEP_ID, startedAt: minute(7), endedAt: minute(18) + 40_000, actions: 58, summary: "2 commits, testes do recorte verdes" }),
  author({ id: "simplify-1", kind: "simplify", startedAt: minute(19), endedAt: minute(20) + 55_000, actions: 9, summary: "1 trecho simplificado em caixa.service.ts" }),
  reviewer({
    id: "review-2", round: 2, startedAt: Date.now() - 151_000, status: "running", actions: 17,
    currentTool: { name: "Read", input: { file_path: "back/src/services/caixa/caixa.service.ts" } },
  }),
];

const ANALYSIS_ROUND: WorkStepView[] = [
  analysis({ endedAt: minute(9) + 2_000, actions: 63, summary: "5 achados, 3 corrigidos na hora" }),
  analysis({ id: "a-fixes", kind: "fixes", startedAt: minute(10), endedAt: minute(18) + 15_000, actions: 44, summary: "3 commits com teste vermelho antes do verde" }),
  analysis({ id: "a-simplify", kind: "simplify", startedAt: minute(19), endedAt: minute(19) + 48_000, actions: 6 }),
  analysis({ id: "a-recheck", kind: "recheck", startedAt: minute(20), status: "interrupted", actions: 12 }),
];

const LONG_SUMMARY: WorkStepView[] = [
  reviewer({
    id: "long", endedAt: minute(9), actions: 70,
    summary: "4 achados: o fechamento de caixa aceita valor negativo em back/src/services/caixa/caixa.service.ts, a rota não confere a filial, falta teste da corrida entre dois PDVs e o texto do botão não passa pelo i18n",
  }),
];

const meta = {
  title: "Revisão de PR/Etapas da rodada",
  component: WorkSteps,
  args: {
    steps: REVIEW_TWO_ROUNDS,
    sides: { reviewer: "albert", author: "mussa" },
    timeline: (step) => <WorkStepTimeline cardId="c1" step={step} />,
  },
  decorators: [(Story) => <FakeTimelineServer><div className="flex w-full max-w-[40rem] flex-col gap-2"><Story /></div></FakeTimelineServer>],
} satisfies Meta<typeof WorkSteps>;
export default meta;
type Story = StoryObj<typeof meta>;

export const RevisaoDuasRodadas: Story = { name: "Revisão: rodada 2 em andamento (Correções sem linha do tempo)" };
export const Analise: Story = { name: "Análise: reconferência interrompida", args: { steps: ANALYSIS_ROUND, sides: undefined } };
export const FraseLonga: Story = { name: "Frase longa quebra a linha", args: { steps: LONG_SUMMARY } };
