import { centralPanelKey } from "@/features/central/constants/centralQuery.constant";

export const cardDefinitionRequestsKey = (cardId: string) => ["definition-requests", "card", cardId] as const;
export const projectDefinitionRequestsKey = (centralId: string) => [...centralPanelKey(centralId), "definition-requests"] as const;
export const projectDeciderKey = (projectId: string) => ["definition-requests", "decider", projectId] as const;
export const DEFINITION_DRAFT_CARDS_KEY = ["definition-requests", "draft-cards"] as const;
export const DEFINITION_DRAFT_CARDS_REFRESH_MS = 5_000;
