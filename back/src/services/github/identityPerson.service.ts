import { getUserGit, type UserGitIdentity } from "../../auth/userGit.js";
import { findUser, type PublicUser } from "../../auth/users.js";
import type { Card } from "../board/registry.js";

export interface CardIdentityPerson {
  user: PublicUser | null;
  git: UserGitIdentity | null;
}

export const identityPersonService = {
  async readCardIdentityPerson(card: Pick<Card, "actorUserId" | "ownerUserId">): Promise<CardIdentityPerson> {
    const actor = card.actorUserId ? await findUser(card.actorUserId) : null;
    if (actor) return { user: actor, git: await getUserGit(actor.id) };
    const cardOwner = typeof card.ownerUserId === "string" ? await findUser(card.ownerUserId) : null;
    if (cardOwner?.role === "member") return { user: cardOwner, git: await getUserGit(cardOwner.id) };
    return { user: null, git: card.actorUserId ? await getUserGit(card.actorUserId) : null };
  },
};
