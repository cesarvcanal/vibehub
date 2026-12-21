import { randomUUID } from "node:crypto";
import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import { cardRegistry, getCard, type Card } from "../board/registry.js";
import { purgeMarkService } from "../board/purgeMark.service.js";
import { sdkManager } from "../sdk/manager.js";
import {
  CLOSED_TASK_STATES, PENDENCY_ANSWER_MAX,
  type CentralPanel, type CentralPendency, type CentralTask, type PendencyInput, type PendencyReply, type PendencyReplyInput, type TaskChange, type TaskInput,
} from "./centralPanel.types.js";

export const ANSWER_CLAIM_TTL_MS = 2 * 60_000;
export const MAX_CLOSED_RECORDS_PER_CENTRAL = 200;
export const MAX_OPEN_PENDENCIES_PER_CENTRAL = 20;
export const MAX_OPEN_TASKS_PER_CENTRAL = 100;
export const PANEL_CHANGED_FRAME = { type: "central_panel_changed" } as const;
const CONTROL_CHARACTER_IN_REPLY = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

interface StoredPendency extends CentralPendency {
  answering?: { at: number };
}

interface AnswerOnItsWay {
  reply: PendencyReply;
  deliveredAt?: number;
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

const answersOnTheirWay = new Map<string, AnswerOnItsWay>();

export const centralPanelService = {
  toPendency({ answering: _answering, ...pendency }: StoredPendency): CentralPendency {
    const delivered = centralPanelService.readDeliveredAnswer(pendency);
    if (!delivered) return pendency;
    return { ...pendency, state: "answered", ...delivered.reply, answeredAt: delivered.deliveredAt };
  },

  readDeliveredAnswer(pendency: Pick<CentralPendency, "id" | "state">): Required<AnswerOnItsWay> | undefined {
    const onItsWay = answersOnTheirWay.get(pendency.id);
    if (pendency.state !== "open" || onItsWay?.deliveredAt === undefined) return undefined;
    return { reply: onItsWay.reply, deliveredAt: onItsWay.deliveredAt };
  },

  isBeingAnswered(pendency: StoredPendency, now: number): boolean {
    if (answersOnTheirWay.has(pendency.id)) return true;
    return pendency.answering !== undefined && now - pendency.answering.at < ANSWER_CLAIM_TTL_MS;
  },

  toQuotedLine(text: string): string {
    return `> ${text.replace(/\s+/g, " ").trim()}`;
  },

  async saveDeliveredAnswers(): Promise<void> {
    const deliveredIds = [...answersOnTheirWay].filter(([, onItsWay]) => onItsWay.deliveredAt !== undefined).map(([pendencyId]) => pendencyId);
    if (deliveredIds.length === 0) return;
    const answeredCentralIds = await store.mutate((doc) => {
      const answeredPendencies = doc.pendencies.filter((pendency) => deliveredIds.includes(pendency.id) && pendency.state === "open");
      for (const pendency of answeredPendencies) {
        const delivered = centralPanelService.readDeliveredAnswer(pendency)!;
        pendency.state = "answered";
        Object.assign(pendency, delivered.reply);
        pendency.answeredAt = delivered.deliveredAt;
        pendency.answering = undefined;
      }
      const centralIds = new Set(answeredPendencies.map((pendency) => pendency.centralId));
      for (const centralId of centralIds) centralPanelService.dropOldestClosedRecords(doc, centralId);
      return centralIds;
    });
    for (const pendencyId of deliveredIds) answersOnTheirWay.delete(pendencyId);
    for (const centralId of answeredCentralIds) sdkManager.notifyCardSockets(centralId, PANEL_CHANGED_FRAME);
  },

  async mutatePanel<Outcome>(change: (doc: CentralPanelDoc) => Outcome): Promise<Outcome> {
    await centralPanelService.saveDeliveredAnswers();
    return await store.mutate(change);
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

  async readOpenPanel(centralId: string): Promise<CentralPanel> {
    const panel = await centralPanelService.readPanel(centralId);
    return { pendencies: panel.pendencies.filter((pendency) => pendency.state === "open"), tasks: panel.tasks };
  },

  async listOpenPendenciesOfCentrals(centralIds: readonly string[]): Promise<CentralPendency[]> {
    const doc = await store.load();
    return doc.pendencies
      .filter((pendency) => pendency.state === "open" && centralIds.includes(pendency.centralId))
      .map(centralPanelService.toPendency);
  },

  async countOpenPendencies(centralId: string): Promise<number> {
    return (await centralPanelService.readOpenPanel(centralId)).pendencies.length;
  },

  async createPendency(central: Card, input: PendencyInput): Promise<CentralPendency> {
    if (input.recommendFirstOption && !input.options) throw new Error("recommendFirstOption needs options: an open question has nothing to recommend");
    const created = await centralPanelService.mutatePanel((doc) => {
      centralPanelService.assertLiveCentral(central);
      const openPendencies = doc.pendencies.filter((pendency) => pendency.centralId === central.id && pendency.state === "open");
      if (openPendencies.length >= MAX_OPEN_PENDENCIES_PER_CENTRAL) {
        throw new Error(
          `this central already has ${MAX_OPEN_PENDENCIES_PER_CENTRAL} open pendencies: cancel the ones that no longer matter before registering another`,
        );
      }
      const pendency: StoredPendency = {
        id: randomUUID(), centralId: central.id, question: input.question,
        ...(input.options ? { options: input.options } : {}),
        ...(input.options && input.recommendFirstOption ? { recommendedOption: input.options[0] } : {}),
        blocks: input.blocks, state: "open", createdAt: Date.now(),
      };
      doc.pendencies.push(pendency);
      return centralPanelService.toPendency(pendency);
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return created;
  },

  async cancelPendency(central: Card, pendencyId: string): Promise<CentralPendency> {
    const cancelled = await centralPanelService.mutatePanel((doc) => {
      const pendency = centralPanelService.findOwnPendency(doc, central.id, pendencyId);
      if (pendency.state !== "open") throw new Error(`this pendency is no longer open (${pendency.state})`);
      if (centralPanelService.isBeingAnswered(pendency, Date.now())) throw new Error("this pendency is being answered right now");
      pendency.state = "cancelled";
      pendency.cancelledAt = Date.now();
      pendency.answering = undefined;
      centralPanelService.dropOldestClosedRecords(doc, central.id);
      return centralPanelService.toPendency(pendency);
    });
    sdkManager.notifyCardSockets(central.id, PANEL_CHANGED_FRAME);
    return cancelled;
  },

  normalizeReplyText(field: "answer" | "instruction", text: unknown): string | undefined {
    if (text === undefined || text === null) return undefined;
    if (typeof text !== "string") throw new Error(`answer is invalid: ${field} must be text`);
    const trimmed = text.trim();
    if (trimmed.length > PENDENCY_ANSWER_MAX) throw new Error(`answer is too long (${field}: at most ${PENDENCY_ANSWER_MAX} characters)`);
    if (CONTROL_CHARACTER_IN_REPLY.test(trimmed)) throw new Error(`answer is invalid: ${field} must be plain text, without control characters`);
    return trimmed || undefined;
  },

  normalizeReply(pendency: Pick<CentralPendency, "options">, reply: PendencyReplyInput): PendencyReply {
    const answer = centralPanelService.normalizeReplyText("answer", reply.answer);
    const instruction = centralPanelService.normalizeReplyText("instruction", reply.instruction);
    if (!pendency.options) {
      if (answer === undefined) throw new Error("answer is required: the text of an open question");
      if (instruction !== undefined) throw new Error("answer is invalid: an open question takes only the answer, which is already free text");
      return { answer };
    }
    if (answer === undefined && instruction === undefined) throw new Error("answer is required: one of the options, an instruction, or both");
    if (answer !== undefined && !pendency.options.includes(answer)) {
      throw new Error(`answer is not one of the options (${pendency.options.join(", ")})`);
    }
    return { ...(answer === undefined ? {} : { answer }), ...(instruction === undefined ? {} : { instruction }) };
  },

  isSameReply(pendency: PendencyReply, reply: PendencyReply): boolean {
    return pendency.answer === reply.answer && pendency.instruction === reply.instruction;
  },

  async answerPendency(
    central: Card, pendencyId: string, replyInput: PendencyReplyInput, deliverToConversation: (message: string) => Promise<unknown>,
  ): Promise<CentralPendency> {
    const claimed = await centralPanelService.mutatePanel((doc) => {
      const pendency = centralPanelService.findOwnPendency(doc, central.id, pendencyId);
      const reply = centralPanelService.normalizeReply(pendency, replyInput);
      if (pendency.state === "answered" && centralPanelService.isSameReply(pendency, reply)) return { answered: centralPanelService.toPendency(pendency) };
      if (pendency.state !== "open") throw new Error(`this pendency is no longer open (${pendency.state})`);
      const now = Date.now();
      if (centralPanelService.isBeingAnswered(pendency, now)) throw new Error("this pendency is being answered right now");
      pendency.answering = { at: now };
      return { answered: null, reply, question: pendency.question };
    });
    if (claimed.answered) return claimed.answered;
    answersOnTheirWay.set(pendencyId, { reply: claimed.reply });
    try {
      const replyLines = [claimed.reply.answer, claimed.reply.instruction].filter((line) => line !== undefined);
      await deliverToConversation([centralPanelService.toQuotedLine(claimed.question), ...replyLines].join("\n"));
    } catch (error) {
      answersOnTheirWay.delete(pendencyId);
      await store.mutate((doc) => {
        const pendency = doc.pendencies.find((candidate) => candidate.id === pendencyId);
        if (pendency) pendency.answering = undefined;
      });
      throw error;
    }
    answersOnTheirWay.set(pendencyId, { reply: claimed.reply, deliveredAt: Date.now() });
    try {
      await centralPanelService.saveDeliveredAnswers();
    } catch (error) {
      throw new Error(`the answer reached the conversation, but could not be recorded yet: ${(error as Error).message}`, { cause: error });
    }
    const recorded = (await centralPanelService.readPanel(central.id)).pendencies.find((pendency) => pendency.id === pendencyId);
    if (recorded?.state !== "answered" || !centralPanelService.isSameReply(recorded, claimed.reply)) {
      throw new Error("this pendency is no longer open (the answer reached the conversation, but its record changed meanwhile)");
    }
    return recorded;
  },

  async createTask(central: Card, input: TaskInput): Promise<CentralTask> {
    if (input.cardId !== undefined) await centralPanelService.assertWorkCardOfProject(input.cardId, central.projectId);
    const created = await centralPanelService.mutatePanel((doc) => {
      centralPanelService.assertLiveCentral(central);
      const now = Date.now();
      const task: CentralTask = {
        id: randomUUID(), centralId: central.id, title: input.title, state: input.state ?? "queued",
        ...(input.note ? { note: input.note } : {}),
        ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
        createdAt: now, updatedAt: now,
      };
      const openTasks = doc.tasks.filter((existing) => existing.centralId === central.id && !centralPanelService.isClosedTask(existing));
      if (!centralPanelService.isClosedTask(task) && openTasks.length >= MAX_OPEN_TASKS_PER_CENTRAL) {
        throw new Error(
          `this central already has ${MAX_OPEN_TASKS_PER_CENTRAL} open tasks: mark as delivered or cancelled the ones that are over before registering another`,
        );
      }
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
    const updated = await centralPanelService.mutatePanel((doc) => {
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
    return await centralPanelService.mutatePanel((doc) => {
      const recordsBefore = doc.pendencies.length + doc.tasks.length;
      doc.pendencies = doc.pendencies.filter((pendency) => pendency.centralId !== centralId);
      doc.tasks = doc.tasks.filter((task) => task.centralId !== centralId);
      return recordsBefore - doc.pendencies.length - doc.tasks.length;
    });
  },
};
