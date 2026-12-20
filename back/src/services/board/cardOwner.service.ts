import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProvenanceEntry } from "../chat/provenance.js";

export interface OwnerCandidate {
  id: string;
  username: string;
  createdAt: string;
}

export interface OwnerlessCard {
  id: string;
  title: string;
  ownerUserId?: string | null;
  actorUserId?: string;
  participantUserIds?: string[];
}

export type OwnerSource = "first-message" | "participant" | "actor" | "none";

export interface OwnerResolution {
  cardId: string;
  title: string;
  ownerUserId: string | undefined;
  source: OwnerSource;
}

export const cardOwnerService = {
  lacksOwner(card: OwnerlessCard): boolean {
    return typeof card.ownerUserId !== "string";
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
    const describe = (ownerUserId: string | undefined, source: OwnerSource): OwnerResolution => ({
      cardId: card.id, title: card.title, ownerUserId, source,
    });
    const firstSender = personSenders
      .map((entry) => users.find((user) => user.username === entry.origin.name && Date.parse(user.createdAt) <= entry.at))
      .find((user) => user !== undefined);
    if (firstSender) return describe(firstSender.id, "first-message");
    const existingUserIds = new Set(users.map((user) => user.id));
    const firstParticipant = (card.participantUserIds ?? []).find((userId) => existingUserIds.has(userId));
    if (firstParticipant) return describe(firstParticipant, "participant");
    if (card.actorUserId !== undefined && existingUserIds.has(card.actorUserId)) return describe(card.actorUserId, "actor");
    return describe(undefined, "none");
  },

  async resolveOwners(cards: OwnerlessCard[], users: OwnerCandidate[], provenanceDir: string): Promise<OwnerResolution[]> {
    const ownerlessCards = cards.filter((card) => cardOwnerService.lacksOwner(card));
    return await Promise.all(ownerlessCards.map(async (card) =>
      cardOwnerService.resolveOwner(card, users, await cardOwnerService.readPersonSenders(provenanceDir, card.id))));
  },

  async describeDryRunOfFiles(boardFile: string, usersFile: string, provenanceDir: string): Promise<string> {
    const board = JSON.parse(await readFile(boardFile, "utf8")) as { cards: OwnerlessCard[] };
    const { users } = JSON.parse(await readFile(usersFile, "utf8")) as { users: OwnerCandidate[] };
    const resolutions = await cardOwnerService.resolveOwners(board.cards, users, provenanceDir);
    return cardOwnerService.describeDryRun(board.cards, resolutions, users);
  },

  describeDryRun(cards: OwnerlessCard[], resolutions: OwnerResolution[], users: OwnerCandidate[]): string {
    const usernameOf = (userId: string | undefined): string =>
      userId === undefined ? "(no owner)" : `${users.find((user) => user.id === userId)?.username ?? "(unknown user)"} [${userId}]`;
    const cardLines = resolutions.map((resolution) =>
      `${resolution.cardId}\t${resolution.source}\t${usernameOf(resolution.ownerUserId)}\t${resolution.title}`);
    const owners = [...new Set(resolutions.map((resolution) => resolution.ownerUserId))];
    const countLines = owners.map((ownerUserId) =>
      `${resolutions.filter((resolution) => resolution.ownerUserId === ownerUserId).length}\t${usernameOf(ownerUserId)}`);
    return [
      `cards: ${cards.length} · already owned: ${cards.length - resolutions.length} · to resolve: ${resolutions.length}`,
      "", "card\tsource\towner\ttitle", ...cardLines, "", "cards\towner", ...countLines,
    ].join("\n");
  },
};
