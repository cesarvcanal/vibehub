export const DEFINITION_REQUEST_KINDS = ["definition", "validation"] as const;
export type DefinitionRequestKind = (typeof DEFINITION_REQUEST_KINDS)[number];

export const DEFINITION_REQUEST_STATES = ["draft", "sent", "answered"] as const;
export type DefinitionRequestState = (typeof DEFINITION_REQUEST_STATES)[number];

export const MAX_OPEN_DEFINITION_REQUESTS_PER_CARD = 5;
export const MAX_ANSWERED_DEFINITION_REQUESTS_PER_PROJECT = 200;
export const ANSWER_DELIVERY_CLAIM_TTL_MS = 2 * 60_000;
export const ANSWERED_NOTICE_QUESTION_MAX = 120;
export const ANSWERED_NOTICE_TIMEOUT_MS = 5_000;
export const DEFINITION_REQUESTS_CHANGED_FRAME = { type: "definition_requests_changed" } as const;

export interface DefinitionRequest {
  id: string;
  projectId: string;
  cardId: string;
  kind: DefinitionRequestKind;
  question: string;
  options?: string[];
  recommendedOption?: string;
  blocks: string;
  blocksWorkNow: boolean;
  state: DefinitionRequestState;
  createdAt: number;
  sentByUserId?: string;
  sentAt?: number;
  answer?: string;
  instruction?: string;
  deliveryInProgress?: true;
  answeredByUserId?: string;
  answeredAt?: number;
  deliveredAt?: number;
  cardGoneAt?: number;
  deliveryError?: string;
}

export interface DefinitionRequestInput {
  kind: DefinitionRequestKind;
  question: string;
  options?: string[];
  recommendFirstOption?: boolean;
  blocks: string;
  blocksWorkNow: boolean;
}

export interface PersonName {
  id: string;
  username: string;
}

export interface DefinitionRequestView extends DefinitionRequest {
  requestedBy?: PersonName;
  answeredBy?: PersonName;
  cardTitle?: string;
  fromCentral?: true;
}

export interface DeciderRequestView extends Omit<DefinitionRequestView, "deliveryError" | "cardId"> {
  cardId?: string;
  cardReachable: boolean;
  deliveryFailed?: true;
}

export interface ProjectDecider {
  decider: PersonName | null;
  candidates: PersonName[];
}
