import { centralPanelKey } from "@/features/central/constants/centralQuery.constant";

export const cardDefinitionRequestsKey = (cardId: string) => ["definition-requests", "card", cardId] as const;
export const projectDefinitionRequestsKey = (centralId: string) => [...centralPanelKey(centralId), "definition-requests"] as const;
export const sentDefinitionRequestsKey = (centralId: string) => [...centralPanelKey(centralId), "sent-definition-requests"] as const;
export const projectDeciderKey = (projectId: string) => ["definition-requests", "decider", projectId] as const;