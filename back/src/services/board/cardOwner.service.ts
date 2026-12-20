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
  memberCandidateUserIds: string[];
}

export interface LegacyBoardMigration {
  resolutions: OwnerResolution[];
  workGrants: CardWorkGrant[];
}

export const cardOwnerService = {
  awaitsOwnerResolution(card: Pick<OwnerlessCard, "ownerUserId">): boolean {
    return card.ownerUserId === undefined;
  },

  isOwnerless(card: Pick<OwnerlessCard, "ownerUserId">): boolean {
    return card.ownerUserId === null;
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

  resolveOwner(card: OwnerlessCard, users: OwnerCandidate[], personSenders: ProvenanceEntry[]): OwnerResolution {
    const usersById = new Map(users.map((user) => [user.id, user]));
    const messageSenders = personSenders.map((entry) =>
      users.find((user) => user.username === entry.origin.name && Date.parse(user.createdAt) <= entry.at));
    const candidates = [
      ...messageSenders.map((user) => ({ user, source: "first-message" as const })),
      ...(card.participantUserIds ?? []).map((userId) => ({ user: usersById.get(userId), source: "participant" as const })),
      { user: card.actorUserId === undefined ? undefined : usersById.get(card.actorUserId), source: "actor" as const },
    ].flatMap(({ user, source }) => (user === undefined ? [] : [{ user, source }]));
    const firstInstallOwner = candidates.find(({ user }) => user.role === "owner");
    const memberCandidates = candidates.filter(({ user }) => user.role === "member");
    return {
      cardId: card.id,
      title: card.title,
      ownerUserId: firstInstallOwner?.user.id ?? null,
      source: firstInstallOwner?.source ?? "none",
      memberCandidateUserIds: [...new Set(memberCandidates.map(({ user }) => user.id))],
    };
  },

  async resolveOwners(cards: OwnerlessCard[], users: OwnerCandidate[], provenanceDir: string): Promise<OwnerResolution[]> {
    const cardsAwaitingOwner = cards.filter((card) => cardOwnerService.awaitsOwnerResolution(card));
    return await Promise.all(cardsAwaitingOwner.map(async (card) =>
      cardOwnerService.resolveOwner(card, users, await cardOwnerService.readPersonSenders(provenanceDir, card.id))));
  },

  workGrantsKeepingProjectAccess(
    wantedGrants: { cardId: string; userId: string | undefined }[],
    cards: Pick<OwnerlessCard, "id" | "projectId">[], users: OwnerCandidate[], shares: CardAccessShare[],
  ): CardWorkGrant[] {
    const cardsById = new Map(cards.map((card) => [card.id, card]));
    const memberIds = new Set(users.filter((user) => user.role === "member").map((user) => user.id));
    const neededGrants = wantedGrants.flatMap(({ cardId, userId }) => {
      const card = cardsById.get(cardId);
      if (card === undefined || userId === undefined || !memberIds.has(userId)) return [];
      const worksThroughProject = shares.some((share) =>
        share.kind === "project" && share.targetId === card.projectId && share.userId === userId && share.level === "work");
      const hasCardShare = shares.some((share) => share.kind === "card" && share.targetId === cardId && share.userId === userId);
      return worksThroughProject && !hasCardShare ? [{ cardId, userId }] : [];
    });
    return neededGrants.filter((grant, index) =>
      neededGrants.findIndex((other) => other.cardId === grant.cardId && other.userId === grant.userId) === index);
  },

  async planLegacyBoardMigration(
    cards: OwnerlessCard[], users: OwnerCandidate[], shares: CardAccessShare[], reviews: ReviewRoles[], provenanceDir: string,
  ): Promise<LegacyBoardMigration> {
    const resolutions = await cardOwnerService.resolveOwners(cards, users, provenanceDir);
    const memberCandidateGrants = resolutions.flatMap((resolution) =>
      resolution.memberCandidateUserIds.map((userId) => ({ cardId: resolution.cardId, userId })));
    const resolvedCardIds = new Set(resolutions.map((resolution) => resolution.cardId));
    const reviewRoleGrants = reviews.flatMap((review) => [
      { cardId: review.cardId, userId: review.authorUserId },
      { cardId: review.cardId, userId: review.coauthorUserId },
      { cardId: review.cardId, userId: review.mergerUserId },
      { cardId: review.reviewerCardId, userId: review.reviewerUserId },
    ]).filter((grant) => resolvedCardIds.has(grant.cardId));
    return {
      resolutions,
      workGrants: cardOwnerService.workGrantsKeepingProjectAccess([...memberCandidateGrants, ...reviewRoleGrants], cards, users, shares),
    };
  },

  async describeDryRunOfFiles(boardFile: string, usersFile: string, provenanceDir: string): Promise<string> {
    const board = JSON.parse(await readFile(boardFile, "utf8")) as { cards: OwnerlessCard[]; shares?: CardAccessShare[] };
    const { users } = JSON.parse(await readFile(usersFile, "utf8")) as { users: OwnerCandidate[] };
    const migration = await cardOwnerService.planLegacyBoardMigration(board.cards, users, board.shares ?? [], [], provenanceDir);
    return cardOwnerService.describeDryRun(board.cards, migration, users);
  },

  describeDryRun(cards: OwnerlessCard[], migration: LegacyBoardMigration, users: OwnerCandidate[]): string {
    const { resolutions, workGrants } = migration;
    const usernameOf = (userId: string | null): string =>
      userId === null ? "(no owner)" : `${users.find((user) => user.id === userId)?.username ?? "(unknown user)"} [${userId}]`;
    const cardLines = resolutions.map((resolution) => {
      const memberCandidates = resolution.memberCandidateUserIds.map((userId) => usernameOf(userId)).join(", ");
      return [
        resolution.cardId, resolution.source, usernameOf(resolution.ownerUserId), memberCandidates === "" ? "-" : memberCandidates, resolution.title,
      ].join("\t");
    });
    const owners = [...new Set(resolutions.map((resolution) => resolution.ownerUserId))];
    const countLines = owners.map((ownerUserId) =>
      `${resolutions.filter((resolution) => resolution.ownerUserId === ownerUserId).length}\t${usernameOf(ownerUserId)}`);
    const grantLines = workGrants.map((grant) => `${grant.cardId}\t${usernameOf(grant.userId)}`);
    return [
      `cards: ${cards.length} · already resolved: ${cards.length - resolutions.length} · to resolve: ${resolutions.length}`,
      "", "card\tsource\towner\tmember candidates (never made owner)\ttitle", ...cardLines,
      "", "cards\towner", ...countLines,
      "", "card shares to create (member candidates who worked through the project share; open reviews not simulated)",
      "card\tmember", ...grantLines,
    ].join("\n");
  },
};
