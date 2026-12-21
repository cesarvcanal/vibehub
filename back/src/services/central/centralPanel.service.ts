import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import { cardRegistry, getCard, type Card } from "../board/registry.js";
import { purgeMarkService } from "../board/purgeMark.service.js";
import { sdkManager } from "../sdk/manager.js";
import {
  CLOSED_TASK_STATES, PENDENCY_ANSWER_MAX,
  type CentralPanel, type CentralPendency, type CentralTask, type PendencyInput, type TaskChange, type TaskInput,
} from "./centralPanel.types.js";

export const ANSWER_CLAIM_TTL_MS = 2 * 60_000;
export const MAX_CLOSED_RECORDS_PER_CENTRAL = 200;
export const PANEL_CHANGED_FRAME = { type: "central_panel_changed" } as const;

interface StoredPendency extends CentralPendency {
  answering?: { claim: string; at: number };
}

interface CentralPanelDoc {
  pendencies: StoredPendency[];
  tasks: CentralTask[];
}

const store = new JsonStore<CentralPanelDoc>(
  dataPath("central-panel.json"),
  () => ({ pendencies: [], tasks: [] }),
  (raw) => {
    const doc = (raw ?? {}) as Partial<CentralPanelDoc>;
    return { pendencies: Array.isArray(doc.pendencies) ? doc.pendencies : [], tasks: Array.isArray(doc.tasks) ? doc.tasks : [] };
  },
);

export const centralPanelService = {
  toPendency({ answering: _answering, ...pendency }: StoredPendency): CentralPendency {
    return pendency;
  },

  isClosedTask(task: Pick<CentralTask, "state">): boolean {
    return CLOSED_TASK_STATES.includes(task.state);
  },

  assertLiveCentral(central: Card): void {
    if (!purgeMarkService.isLiveCard(central)) throw new Error("project central not found");
  },

  findOwnPendency(doc: CentralPanelDoc, centralId: string, pendencyId: string): StoredPendency {
    const pendency = doc.pendencies.find((candidate) => candidate.id === pendencyId && candidate.centralId === centralId);
    if (!pendency) throw new Error("pendency not found");
    return pendency;
  },

  findOwnTask(doc: CentralPanelDoc, centralId: string, taskId: string): CentralTask {
    const task = doc.tasks.find((candidate) => candidate.id === taskId && candidate.centralId === centralId);
    if (!task) throw new Error("task not found");
    return task;
  },

  keepNewestClosed<Row extends { id: string; centralId: string }>(
    rows: Row[], centralId: string, closedAtOf: (row: Row) => number | undefined,
  ): Row[] {
    const closedRows = rows.filter((row) => row.centralId === centralId && closedAtOf(row) !== undefined);
    const excess = closedRows.length - MAX_CLOSED_RECORDS_PER_CENTRAL;
    if (excess <= 0) return rows;
    const oldestFirst = [...closedRows].sort((left, right) => closedAtOf(left)! - closedAtOf(right)!);
    const droppedIds = new Set(oldestFirst.slice(0, excess).map((row) => row.id));
    return rows.filter((row) => !droppedIds.has(row.id));
  },

  dropOldestClosedRecords(doc: CentralPanelDoc, centralId: string): void {
    doc.pendencies = centralPanelService.keepNewestClosed(doc.pendencies, centralId, (pendency) => pendency.answeredAt ?? pendency.cancelledAt);
    doc.tasks = centralPanelService.keepNewestClosed(
      doc.tasks, centralId, (task) => (centralPanelService.isClosedTask(task) ? task.updatedAt : undefined),
    );
  },

  async assertWorkCardOfProject(cardId: string, projectId: string): Promise<void> {
    const card = await getCard(cardId);
    if (!card || card.projectId !== projectId || cardRegistry.isCentralCard(card)) {
      throw new Error("the card that executes a task must be a work card of this project");
    }
  },

  async readPanel(centralId: string): Promise<CentralPanel> {
    const doc = await store.load();
    return {
      pendencies: doc.pendencies.filter((pendency) => pendency.centralId === centralId).map(centralPanelService.toPendency),
      tasks: doc.tasks.filter((task) => task.centralId === centralId),
    };
  },

  async countOpenPendencies(centralId: string): Promise<number> {
    const doc = await store.load();
    return doc.pendencies.filter((pendency) => pendency.centralId === centralId && pendency.state === "open").length;
  },

  async createPendency(central: Card, input: PendencyInput): Promise<CentralPendency> {
    const created = await store.mutate((doc) => {
      centralPanelService.assertLiveCentral(central);
      const pendency: StoredPendency = {
        id: randomUUID(), centralId: central.id, question: input.question,
        ...(input.options ? { options: input.options } : {}),
        blocks: input.blocks, state: "open", createdAt: Date.now(),
      };
      doc.pendencies.push(pendency);
      return centralPanelService.toPendency(pendency);
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return created;
  },

  async cancelPendency(central: Card, pendencyId: string): Promise<CentralPendency> {
    const cancelled = await store.mutate((doc) => {
      const pendency = centralPanelService.findOwnPendency(doc, central.id, pendencyId);
      if (pendency.state !== "open") throw new Error(`this pendency is no longer open (${pendency.state})`);
      pendency.state = "cancelled";
      pendency.cancelledAt = Date.now();
      pendency.answering = undefined;
      centralPanelService.dropOldestClosedRecords(doc, central.id);
      return centralPanelService.toPendency(pendency);
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return cancelled;
  },

  normalizeAnswer(pendency: Pick<CentralPendency, "options">, answer: unknown): string {
    const text = typeof answer === "string" ? answer.trim() : "";
    if (!text) throw new Error("answer is required: one of the options, or the text of an open question");
    if (text.length > PENDENCY_ANSWER_MAX) throw new Error(`answer is too long (at most ${PENDENCY_ANSWER_MAX} characters)`);
    if (pendency.options && !pendency.options.includes(text)) {
      throw new Error(`answer is not one of the options (${pendency.options.join(", ")})`);
    }
    return text;
  },

  async answerPendency(
    central: Card, pendencyId: string, answer: unknown, deliverToConversation: (message: string) => Promise<unknown>,
  ): Promise<CentralPendency> {
    const claim = randomUUID();
    const claimed = await store.mutate((doc) => {
      const pendency = centralPanelService.findOwnPendency(doc, central.id, pendencyId);
      const text = centralPanelService.normalizeAnswer(pendency, answer);
      if (pendency.state === "answered" && pendency.answer === text) return { answered: centralPanelService.toPendency(pendency) };
      if (pendency.state !== "open") throw new Error(`this pendency is no longer open (${pendency.state})`);
      const now = Date.now();
      if (pendency.answering && now - pendency.answering.at < ANSWER_CLAIM_TTL_MS) {
        throw new Error("this pendency is being answered right now");
      }
      pendency.answering = { claim, at: now };
      return { answered: null, text, question: pendency.question };
    });
    if (claimed.answered) return claimed.answered;
    const settleClaim = (delivered: boolean): Promise<CentralPendency | null> => store.mutate((doc) => {
      const pendency = doc.pendencies.find((candidate) => candidate.id === pendencyId);
      if (pendency?.answering?.claim !== claim) return null;
      pendency.answering = undefined;
      if (!delivered) return null;
      pendency.state = "answered";
      pendency.answer = claimed.text;
      pendency.answeredAt = Date.now();
      centralPanelService.dropOldestClosedRecords(doc, central.id);
      return centralPanelService.toPendency(pendency);
    });
    try {
      await deliverToConversation(`[answer to the pendency "${claimed.question}"]\n${claimed.text}`);
    } catch (error) {
      await settleClaim(false);
      throw error;
    }
    const answered = await settleClaim(true);
    if (!answered) throw new Error("this pendency is no longer open (the answer was delivered, but its record changed meanwhile)");
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return answered;
  },

  async createTask(central: Card, input: TaskInput): Promise<CentralTask> {
    if (input.cardId !== undefined) await centralPanelService.assertWorkCardOfProject(input.cardId, central.projectId);
    const created = await store.mutate((doc) => {
      centralPanelService.assertLiveCentral(central);
      const now = Date.now();
      const task: CentralTask = {
        id: randomUUID(), centralId: central.id, title: input.title, state: input.state ?? "queued",
        ...(input.note ? { note: input.note } : {}),
        ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
        createdAt: now, updatedAt: now,
      };
      doc.tasks.push(task);
      centralPanelService.dropOldestClosedRecords(doc, central.id);
      return { ...task };
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return created;
  },

  async updateTask(central: Card, taskId: string, change: TaskChange): Promise<CentralTask> {
    const changedFields = Object.values(change).filter((value) => value !== undefined);
    if (changedFields.length === 0) throw new Error("nothing to change: pass the title, the state, the note or the work card");
    if (change.cardId !== undefined) await centralPanelService.assertWorkCardOfProject(change.cardId, central.projectId);
    const updated = await store.mutate((doc) => {
      const task = centralPanelService.findOwnTask(doc, central.id, taskId);
      if (centralPanelService.isClosedTask(task)) {
        throw new Error(`task "${task.title}" is closed (${task.state}) and no longer changes: register a new task instead`);
      }
      if (change.title !== undefined) task.title = change.title;
      if (change.state !== undefined) task.state = change.state;
      if (change.note !== undefined) task.note = change.note || undefined;
      if (change.cardId !== undefined) task.cardId = change.cardId;
      task.updatedAt = Date.now();
      centralPanelService.dropOldestClosedRecords(doc, central.id);
      return { ...task };
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return updated;
  },

  async deletePanelOfCentral(centralId: string): Promise<number> {
    return await store.mutate((doc) => {
      const recordsBefore = doc.pendencies.length + doc.tasks.length;
      doc.pendencies = doc.pendencies.filter((pendency) => pendency.centralId !== centralId);
      doc.tasks = doc.tasks.filter((task) => task.centralId !== centralId);
      return recordsBefore - doc.pendencies.length - doc.tasks.length;
    });
  },
};
