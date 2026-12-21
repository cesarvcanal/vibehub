import type { Card, User } from "@/api/types";

export const shareRule = {
  canShareCard: (card: Pick<Card, "central" | "ownerUserId">, user: Pick<User, "id"> | null, isOwner: boolean): boolean =>
    !card.central && (isOwner || (user !== null && card.ownerUserId === user.id)),
};
