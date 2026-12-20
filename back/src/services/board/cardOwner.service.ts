import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Role } from "../../auth/users.js";
import type { ProvenanceEntry } from "../chat/provenance.js";

export interface OwnerCandidate {
  id: string;
  username: string;
  role: Role;
  createdAt: string;
}

export interface OwnerlessCard {
  id: string;
  projectId: string;
  title: string;
  ownerUserId?: string | null;
  actorUserId?: string;
  participantUserIds?: string[];
}

export interface CardAccessShare {
  kind: "card" | "project";
  targetId: string;
  userId: string;
  level: "work" | "view";
}

export interface ReviewRoles {
  cardId: string;
  reviewerCardId: string;
  reviewerUserId: string;
  authorUserId: string;
  coauthorUserId?: string;
  mergerUserId: string;
}

export interface CardWorkGrant {
  cardId: string;
  userId: string;
}

export type OwnerSource = "first-message" | "participant" | "actor" | "none";

export interface OwnerResolution {
  cardId: string;
  title: string;
  ownerUserId: string | null;
  source: OwnerSource;
  skippedWithoutAccessUserIds: string[];
}

export const cardOwnerService = {
  awaitsOwnerResolution(card: Pick<OwnerlessCard, "ownerUserId">): boolean {
    return card.ownerUserId === undefined;
  },

  lacksOwner(card: Pick<OwnerlessCard, "ownerUserId">): boolean {
    return typeof card.ownerUserId !== "string";
  },

  userIdsWorkingOnCard(card: Pick<OwnerlessCard, "id" | "projectId">, shares: CardAccessShare[]): Set<string> {
    const reachesCard = (share: CardAccessShare): boolean =>
      (share.kind === "card" && share.targetId === card.id) || (share.kind === "project" && share.targetId === card.projectId);
    return new Set(shares.filter((share) => share.level === "work" && reachesCard(share)).map((share) => share.userId));
  },

  workGrantsForReviewRoles(
    reviews: ReviewRoles[], cards: Pick<OwnerlessCard, "id" | "projectId">[], users: OwnerCandidate[], shares: CardAccessShare[],
  ): CardWorkGrant[] {
    const cardsById = new Map(cards.map((card) => [card.id, card]));
    const memberIds = new Set(users.filter((user) => user.role === "member").map((user) => user.id));
    const roleGrants = reviews.flatMap((review) => [
      { cardId: review.cardId, userId: review.authorUserId },
      { cardId: review.cardId, userId: review.coauthorUserId },
      { cardId: review.cardId, userId: review.mergerUserId },
      { cardId: review.reviewerCardId, userId: review.reviewerUserId },
    ]);
    const neededGrants = roleGrants.flatMap(({ cardId, userId }) => {
      const card = cardsById.get(cardId);
      if (card === undefined || userId === undefined || !memberIds.has(userId)) return [];
      const worksThroughProject = shares.some((share) =>
        share.kind === "project" && share.targetId === card.projectId && share.userId === userId && share.level === "work");
      const worksThroughCard = shares.some((share) =>
        share.kind === "card" && share.targetId === cardId && share.userId === userId && share.level === "work");
      return worksThroughProject && !worksThroughCard ? [{ cardId, userId }] : [];
    });
    return neededGrants.filter((grant, index) =>
      neededGrants.findIndex((other) => other.cardId === grant.cardId && other.userId === grant.userId) === index);
  },

  parseMessageSender(line: string): ProvenanceEntry | null {
    try {
      const entry = JSON.parse(line) as Partial<ProvenanceEntry> | null;
      const isSender = typeof entry?.at === "number" && typeof entry.origin?.kind === "string" && typeof entry.origin.name === "string";
      return isSender ? (entry as ProvenanceEntry) : null;
    } catch {
      return null;
    }
  },

  async readPersonSenders(provenanceDir: string, cardId: string): Promise<ProvenanceEntry[]> {
    const lines = await readFile(join(provenanceDir, `${cardId}.ndjson`), "utf8").then(
      (text) => text.split("\n"),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    return lines
      .map((line) => cardOwnerService.parseMessageSender(line))
      .filter((entry): entry is ProvenanceEntry => entry !== null && (entry.origin.kind === "owner" || entry.origin.kind === "user"));
  },

  resolveOwner(
    card: OwnerlessCard, users: OwnerCandidate[], personSenders: ProvenanceEntry[], userIdsWorkingOnCard: ReadonlySet<string>,
  ): OwnerResolution {
    const usersById = new Map(users.map((user) => [user.id, user]));
    const messageSenders = personSenders.map((entry) =>
      users.find((user) => user.username === entry.origin.name && Date.parse(user.createdAt) <= entry.at));
    const candidates = [
      ...messageSenders.map((user) => ({ user, source: "first-message" as const })),
      ...(card.participantUserIds ?? []).map((userId) => ({ user: usersById.get(userId), source: "participant" as const })),
      { user: card.actorUserId === undefined ? undefined : usersById.get(card.actorUserId), source: "actor" as const },
    ].flatMap(({ user, source }) => (user === undefined ? [] : [{ user, source }]));
    const mayOwnCard = (user: OwnerCandidate): boolean => user.role === "owner" || userIdsWorkingOnCard.has(user.id);
    const chosen = candidates.find(({ user }) => mayOwnCard(user));
    const consideredBeforeChosen = chosen === undefined ? candidates : candidates.slice(0, candidates.indexOf(chosen));
    return {
      cardId: card.id,
      title: card.title,
      ownerUserId: chosen?.user.id ?? null,
      source: chosen?.source ?? "none",
      skippedWithoutAccessUserIds: [...new Set(consideredBeforeChosen.map(({ user }) => user.id))],
    };
  },

  async resolveOwners(
    cards: OwnerlessCard[], users: OwnerCandidate[], shares: CardAccessShare[], provenanceDir: string,
  ): Promise<OwnerResolution[]> {
    const cardsAwaitingOwner = cards.filter((card) => cardOwnerService.awaitsOwnerResolution(card));
    return await Promise.all(cardsAwaitingOwner.map(async (card) =>
      cardOwnerService.resolveOwner(
        card, users, await cardOwnerService.readPersonSenders(provenanceDir, card.id), cardOwnerService.userIdsWorkingOnCard(card, shares),
      )));
  },

  async describeDryRunOfFiles(boardFile: string, usersFile: string, provenanceDir: string): Promise<string> {
    const board = JSON.parse(await readFile(boardFile, "utf8")) as { cards: OwnerlessCard[]; shares?: CardAccessShare[] };
    const { users } = JSON.parse(await readFile(usersFile, "utf8")) as { users: OwnerCandidate[] };
    const resolutions = await cardOwnerService.resolveOwners(board.cards, users, board.shares ?? [], provenanceDir);
    return cardOwnerService.describeDryRun(board.cards, resolutions, users);
  },

  describeDryRun(cards: OwnerlessCard[], resolutions: OwnerResolution[], users: OwnerCandidate[]): string {
    const usernameOf = (userId: string | null): string =>
      userId === null ? "(no owner)" : `${users.find((user) => user.id === userId)?.username ?? "(unknown user)"} [${userId}]`;
    const cardLines = resolutions.map((resolution) => {
      const skipped = resolution.skippedWithoutAccessUserIds.map((userId) => usernameOf(userId)).join(", ");
      return `${resolution.cardId}\t${resolution.source}\t${usernameOf(resolution.ownerUserId)}\t${skipped === "" ? "-" : skipped}\t${resolution.title}`;
    });
    const owners = [...new Set(resolutions.map((resolution) => resolution.ownerUserId))];
    const countLines = owners.map((ownerUserId) =>
      `${resolutions.filter((resolution) => resolution.ownerUserId === ownerUserId).length}\t${usernameOf(ownerUserId)}`);
    return [
      `cards: ${cards.length} · already resolved: ${cards.length - resolutions.length} · to resolve: ${resolutions.length}`,
      "", "card\tsource\towner\tskipped (member without work on the card today)\ttitle", ...cardLines, "", "cards\towner", ...countLines,
    ].join("\n");
  },
};
