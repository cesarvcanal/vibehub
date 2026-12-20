import { getUserGit, type UserGitIdentity } from "../../auth/userGit.js";
import { findUser, type PublicUser } from "../../auth/users.js";
import type { Card } from "../board/registry.js";

export interface CardIdentityPerson {
  user: PublicUser | null;
  git: UserGitIdentity | null;
}

export const identityPersonService = {
  async readCardIdentityPerson(card: Pick<Card, "actorUserId" | "ownerUserId">): Promise<CardIdentityPerson> {
    if (card.actorUserId) {
      const [user, git] = await Promise.all([findUser(card.actorUserId), getUserGit(card.actorUserId)]);
      return { user, git };
    }
    const cardOwner = typeof card.ownerUserId === "string" ? await findUser(card.ownerUserId) : null;
    if (cardOwner?.role !== "member") return { user: null, git: null };
    return { user: cardOwner, git: await getUserGit(cardOwner.id) };
  },
};
