import type { Card } from "./registry.js";

const cardIdsBeingPurged = new Set<string>();

export const purgeMarkService = {
  markBeingPurged(cardId: string): () => void {
    cardIdsBeingPurged.add(cardId);
    return () => {
      cardIdsBeingPurged.delete(cardId);
    };
  },

  isLiveCard(card: Card | undefined): card is Card {
    return card !== undefined && !cardIdsBeingPurged.has(card.id);
  },
};
