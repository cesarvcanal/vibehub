export const PENDENCY_STATES = ["open", "answered", "cancelled"] as const;
export type PendencyState = (typeof PENDENCY_STATES)[number];

export const TASK_STATES = ["queued", "working", "waiting_owner", "ready_for_review", "delivered", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const CLOSED_TASK_STATES: readonly TaskState[] = ["delivered", "cancelled"];

export const PENDENCY_OPTIONS_MIN = 2;
export const PENDENCY_OPTIONS_MAX = 4;
export const PENDENCY_QUESTION_MAX = 500;
export const PENDENCY_OPTION_MAX = 80;
export const PENDENCY_BLOCKS_MAX = 120;
export const PENDENCY_ANSWER_MAX = 2000;
export const TASK_TITLE_MAX = 160;
export const TASK_NOTE_MAX = 200;

export interface CentralPendency {
  id: string;
  centralId: string;
  question: string;
  options?: string[];
  recommendedOption?: string;
  blocks: string;
  state: PendencyState;
  createdAt: number;
  answer?: string;
  instruction?: string;
  answeredAt?: number;
  cancelledAt?: number;
}

export interface CentralTask {
  id: string;
  centralId: string;
  title: string;
  state: TaskState;
  note?: string;
  cardId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CentralPanel {
  pendencies: CentralPendency[];
  tasks: CentralTask[];
}

export type PendencyReply = Pick<CentralPendency, "answer" | "instruction">;

export interface PendencyReplyInput {
  answer?: unknown;
  instruction?: unknown;
}

export interface PendencyInput {
  recommendFirstOption?: boolean;
  question: string;
  options?: string[];
  blocks: string;
}

export interface TaskInput {
  title: string;
  state?: TaskState;
  note?: string;
  cardId?: string;
}

export interface TaskChange {
  title?: string;
  state?: TaskState;
  note?: string;
  cardId?: string;
}
