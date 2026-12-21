import { describe, expect, it } from "vitest";
import type { CentralPendency, CentralTask, CentralTaskState } from "@/api/types";
import { centralPanelRule } from "@/features/central/rules/centralPanel.rule";

function pendency(id: string, fields: Partial<CentralPendency> = {}): CentralPendency {
  return { id, centralId: "central-1", question: `Question ${id}`, blocks: "A task", state: "open", createdAt: 1, ...fields };
}

function task(id: string, state: CentralTaskState, updatedAt: number): CentralTask {
  return { id, centralId: "central-1", title: `Task ${id}`, state, createdAt: 1, updatedAt };
}

describe("centralPanelRule.listOpenPendencies", () => {
  it("traz só as abertas, a mais antiga primeiro", () => {
    const pendencies = [
      pendency("newer", { createdAt: 30 }),
      pendency("answered", { state: "answered", createdAt: 5 }),
      pendency("older", { createdAt: 10 }),
      pendency("cancelled", { state: "cancelled", createdAt: 1 }),
    ];
    expect(centralPanelRule.listOpenPendencies(pendencies).map((open) => open.id)).toEqual(["older", "newer"]);
  });
});

describe("centralPanelRule.groupTasks", () => {
  it("ordena as abertas pelo estado (o que espera a pessoa primeiro) e, no mesmo estado, pela mudança mais recente", () => {
    const tasks = [
      task("queued", "queued", 90),
      task("working-old", "working", 10),
      task("review", "ready_for_review", 20),
      task("working-new", "working", 50),
      task("waiting", "waiting_owner", 5),
    ];
    expect(centralPanelRule.groupTasks(tasks).open.map((open) => open.id)).toEqual(["waiting", "review", "working-new", "working-old", "queued"]);
  });

  it("separa as entregues e as canceladas, a que fechou por último primeiro", () => {
    const tasks = [task("delivered", "delivered", 10), task("open", "working", 99), task("cancelled", "cancelled", 40)];
    const groups = centralPanelRule.groupTasks(tasks);
    expect(groups.open.map((open) => open.id)).toEqual(["open"]);
    expect(groups.closed.map((closed) => closed.id)).toEqual(["cancelled", "delivered"]);
  });
});

describe("centralPanelRule.readTaskTone", () => {
  it.each([
    ["waiting_owner", "awaiting_owner"],
    ["ready_for_review", "awaiting_owner"],
    ["working", "working"],
    ["queued", "queued"],
    ["delivered", "closed"],
    ["cancelled", "closed"],
  ] as const)("a tarefa %s tem o tom %s", (state, tone) => {
    expect(centralPanelRule.readTaskTone(state)).toBe(tone);
  });
});

describe("centralPanelRule.countAwaitingAnswers", () => {
  it("soma os pedidos e as pendências de todos os projetos", () => {
    const items = (count: number) => Array.from({ length: count }, () => ({}) as never);

    expect(centralPanelRule.countAwaitingAnswers([{ pendencies: items(2), requests: items(1) }, { pendencies: [], requests: items(3) }])).toBe(6);
    expect(centralPanelRule.countAwaitingAnswers([])).toBe(0);
  });
});
