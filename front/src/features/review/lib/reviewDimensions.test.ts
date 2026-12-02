import { describe, expect, it } from "vitest";
import type { ReviewFleetAgent, ReviewFleetRun } from "@/api/types";
import { readDimensionReadings } from "@/features/review/lib/reviewDimensions";

const agent = (label: string, result?: string): ReviewFleetAgent => ({
  id: label, label, phase: "Revisão", status: "done", ...(result === undefined ? {} : { result }),
});

const run = (agents: ReviewFleetAgent[]): ReviewFleetRun => ({
  runId: "wf_1", name: "vibehub-pr-analysis", phases: [], total: agents.length, done: agents.length, agents, at: 1, finished: true,
});

describe("readDimensionReadings", () => {
  it("assunto sem agente de revisão na frota não rodou", () => {
    expect(readDimensionReadings([run([agent("revisão: correctness", '{"findings":[]}')])]).security).toEqual({ health: "not_run", confirmed: 0 });
  });

  it("assunto revisado sem achado confirmado pela verificação fica ok, mesmo com achado derrubado", () => {
    const readings = readDimensionReadings([run([
      agent("revisão: tests", '{"findings":[{"title":"teste sem asserção"}]}'),
      agent("verificação: tests · teste sem asserção", '{"confirmed":false,"evidence":"a asserção está na linha 12"}'),
    ])]);
    expect(readings.tests).toEqual({ health: "ok", confirmed: 0 });
  });

  it("cada achado confirmado pela verificação pede atenção no assunto, não problema: a frota não diz a severidade", () => {
    const readings = readDimensionReadings([run([
      agent("revisão: security", '{"findings":[{"title":"token no log"},{"title":"rota sem dono"}]}'),
      agent("verificação: security · token no log", '{"confirmed":true}'),
      agent("verificação: security · rota sem dono", '{"confirmed":true}'),
    ])]);
    expect(readings.security).toEqual({ health: "attention", confirmed: 2 });
  });

  it("verificação ainda sem resposta não conta como confirmada", () => {
    const readings = readDimensionReadings([run([agent("revisão: contracts", '{"findings":[{"title":"campo renomeado"}]}'), agent("verificação: contracts · campo renomeado")])]);
    expect(readings.contracts).toEqual({ health: "ok", confirmed: 0 });
  });
});
