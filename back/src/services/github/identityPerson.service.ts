import { cardLevel } from "../../auth/access.js";
import { getUserGit, type UserGitIdentity } from "../../auth/userGit.js";
import { findUser, listUsers, type PublicUser } from "../../auth/users.js";
import type { Card } from "../board/registry.js";

export interface CardIdentityPerson {
  user: PublicUser | null;
  git: UserGitIdentity | null;
  projectConnectionWithheld: boolean;
}

export const identityPersonService = {
  async readCardIdentityPerson(
    card: Pick<Card, "id" | "actorUserId" | "ownerUserId">, actingUser?: PublicUser | null,
  ): Promise<CardIdentityPerson> {
    const actor = card.actorUserId ? await findUser(card.actorUserId) : null;
    if (actor) return { user: actor, git: await getUserGit(actor.id), projectConnectionWithheld: false };
    const cardOwner = typeof card.ownerUserId === "string" ? await findUser(card.ownerUserId) : null;
    if (cardOwner?.role === "member") return { user: cardOwner, git: await getUserGit(cardOwner.id), projectConnectionWithheld: false };
    return {
      user: null,
      git: card.actorUserId ? await getUserGit(card.actorUserId) : null,
      projectConnectionWithheld: !cardOwner && (await identityPersonService.isWorkedByMember(card.id, actingUser)),
    };
  },

  async isWorkedByMember(cardId: string, actingUser?: PublicUser | null): Promise<boolean> {
    if (actingUser) return actingUser.role === "member";
    const members = (await listUsers()).filter((user) => user.role === "member");
    const memberLevels = await Promise.all(members.map(async (member) => await cardLevel(member, cardId)));
    return memberLevels.includes("work");
  },
};
