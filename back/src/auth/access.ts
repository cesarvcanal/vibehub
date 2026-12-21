import type { Duplex } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { currentUser, requestUser, stampSessionUser } from "./session.js";
import { endSocketAt, trackCardSocket } from "./sessionSockets.js";
import { guestLinkService } from "./guestLink.service.js";
import { findUser, type PublicUser } from "./users.js";
import * as registry from "../services/board/registry.js";
import type { Card, Project, Share, ShareLevel } from "../services/board/registry.js";

/**
 * ACCESS — who may see and touch a given piece of WORK (a project, a card), as opposed to
 * {@link requireOwner}, which guards what belongs to the INSTALL.
 *
 *  - `work` — the card is theirs to work in: the terminal takes their keystrokes, they can send a
 *    message, upload an image, pause, restart, rename.
 *  - `view` — they can read it: the chat, the transcript, the terminal's output. Nothing they do
 *    reaches the session.
 */

/** What this user may do on this card: "work", "view", or null when the card is not theirs at all. */
export async function cardLevel(user: PublicUser | null, cardId: string): Promise<ShareLevel | null> {
  if (!user) return null;
  const id = String(cardId ?? "");
  const card = id ? await registry.getCard(id) : undefined;
  if (guestLinkService.isGuestUser(user)) {
    const isGuestCard = card !== undefined && card.id === user.guestLink.cardId && !registry.cardRegistry.isCentralCard(card);
    return isGuestCard ? "work" : null;
  }
  if (card && registry.cardRegistry.isCentralCard(card)) return centralLevel(user, card, await registry.sharesForUser(user.id));
  if (user.role === "owner") return "work";
  if (!card) return null;
  if (card.ownerUserId === user.id) return "work";
  const shares = await registry.sharesForUser(user.id);
  const cardShare = shares.find((share) => share.kind === "card" && share.targetId === id);
  return cardShare ? cardShare.level : null;
}

function hasProjectWorkShare(shares: Share[], projectId: string): boolean {
  return shares.some((share) => share.kind === "project" && share.targetId === projectId && share.level === "work");
}

function centralLevel(user: PublicUser, central: Card, shares: Share[]): ShareLevel | null {
  if (central.ownerUserId !== user.id) return user.role === "owner" ? "view" : null;
  const worksOnProject = user.role === "owner" || hasProjectWorkShare(shares, central.projectId);
  return worksOnProject ? "work" : null;
}

export async function isCentralOutOfReach(central: Card): Promise<boolean> {
  const person = central.ownerUserId ? await findUser(central.ownerUserId) : null;
  return person === null || centralLevel(person, central, await registry.sharesForUser(person.id)) === null;
}

export async function canAccessProject(user: PublicUser | null, projectId: string): Promise<boolean> {
  if (user?.role === "owner") return true;
  const project = await registry.getProject(projectId);
  return project !== undefined && (await visibleProjects(user, [project])).length > 0;
}

/**
 * May this user WORK on this project as a whole (start something new in it, like a PR analysis)? The
 * owner, or a member with a `work` share on the PROJECT. A share on one of its cards reaches that card,
 * not the project: it lets the project be seen ({@link canAccessProject}), never worked on.
 */
export async function canWorkOnProject(user: PublicUser | null, projectId: string): Promise<boolean> {
  if (!user) return false;
  if (user.role === "owner") return true;
  return hasProjectWorkShare(await registry.sharesForUser(user.id), projectId);
}

export async function visibleProjects(user: PublicUser | null, projects: Project[]): Promise<Project[]> {
  if (!user || guestLinkService.isGuestUser(user)) return [];
  if (user.role === "owner") return projects;
  const shares = await registry.sharesForUser(user.id);
  const sharedProjectIds = shares.filter((share) => share.kind === "project").map((share) => share.targetId);
  const reachableCards = await visibleCards(user, await registry.listAllCards());
  const reachableProjectIds = new Set([...sharedProjectIds, ...reachableCards.map((card) => card.projectId)]);
  return projects.filter((project) => reachableProjectIds.has(project.id));
}

export async function visibleCards(user: PublicUser | null, cards: Card[]): Promise<Card[]> {
  if (!user) return [];
  if (guestLinkService.isGuestUser(user)) {
    const guestCardId = user.guestLink.cardId;
    return cards.filter((card) => card.id === guestCardId && !registry.cardRegistry.isCentralCard(card));
  }
  if (user.role === "owner") return cards;
  const shares = await registry.sharesForUser(user.id);
  const sharedCardIds = new Set(shares.filter((share) => share.kind === "card").map((share) => share.targetId));
  return cards.filter((card) =>
    registry.cardRegistry.isCentralCard(card)
      ? centralLevel(user, card, shares) !== null
      : card.ownerUserId === user.id || sharedCardIds.has(card.id),
  );
}

/**
 * Fastify preHandler for a card-scoped route (`/api/cards/:id/...`): 401 without a session, 404
 * when the card is not visible to this user.
 *
 * 404 and not 403, on purpose: to somebody who cannot see a card, that card does not exist, and a
 * 403 would confirm the id names something real.
 */
export async function requireCardAccess(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await cardCaller(req);
  if (!user) {
    await reply.code(401).send({ error: "not authenticated" });
    return;
  }
  const cardId = String((req.params as { id?: string } | undefined)?.id ?? "");
  const level = await cardLevel(user, cardId);
  if (level === null) {
    await reply.code(404).send({ error: "card not found" });
    return;
  }
  stamp(req, user, level);
}

export async function requireProjectAccess(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await currentUser(req);
  if (!user) {
    await reply.code(401).send({ error: "not authenticated" });
    return;
  }
  const projectId = String((req.params as { id?: string } | undefined)?.id ?? "");
  if (!(await canAccessProject(user, projectId))) {
    await reply.code(404).send({ error: "project not found" });
    return;
  }
  stampSessionUser(req, user);
}

/**
 * The same, for a route that CHANGES the card or reaches its session (typing, sending, pausing,
 * uploading, renaming). A read-only share is refused with 403 — here the card is visibly theirs, so
 * hiding it behind a 404 would only be confusing: the honest answer is "you have this one to read".
 */
export async function requireCardWork(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await cardCaller(req);
  if (!user) {
    await reply.code(401).send({ error: "not authenticated" });
    return;
  }
  const cardId = String((req.params as { id?: string } | undefined)?.id ?? "");
  const level = await cardLevel(user, cardId);
  if (level === null) {
    await reply.code(404).send({ error: "card not found" });
    return;
  }
  if (level !== "work") {
    await reply.code(403).send({ error: "this card is shared with you read-only" });
    return;
  }
  stamp(req, user, level);
}

export async function refuseCardGuest(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await requestUser(req);
  if (user && guestLinkService.isGuestUser(user)) {
    await reply.code(403).send({ error: "a guest link cannot do this" });
  }
}

export async function requireCardOwner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await currentUser(req);
  if (!user) {
    await reply.code(401).send({ error: "not authenticated" });
    return;
  }
  if (user.role !== "owner") {
    const cardId = String((req.params as { id?: string } | undefined)?.id ?? "");
    if ((await cardLevel(user, cardId)) === null) {
      await reply.code(404).send({ error: "card not found" });
      return;
    }
    if ((await registry.getCard(cardId))?.ownerUserId !== user.id) {
      await reply.code(403).send({ error: "only whoever created this card can do this" });
      return;
    }
  }
  stampSessionUser(req, user);
}

export async function cardCaller(req: FastifyRequest): Promise<PublicUser | null> {
  return (await currentUser(req)) ?? (await guestLinkService.guestFromRequest(req));
}

export async function requireSessionOrCardGuest(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await cardCaller(req);
  if (!user) {
    await reply.code(401).send({ error: "not authenticated" });
    return;
  }
  stampSessionUser(req, user);
}

export function trackCallerCardSocket(user: PublicUser, cardId: string, socket: Duplex): void {
  trackCardSocket(user.id, cardId, socket);
  if (!guestLinkService.isGuestUser(user)) return;
  if (user.guestLink.expiresAt !== null) endSocketAt(socket, user.guestLink.expiresAt);
  const endSocket = () => socket.destroy();
  void guestLinkService.findActiveLink(user.guestLink.id).then((link) => (link ? undefined : endSocket()), endSocket);
}

/** Carries who the caller is and what they may do into the handler (the websockets read it). */
function stamp(req: FastifyRequest, user: PublicUser, level: ShareLevel): void {
  stampSessionUser(req, user);
  (req as FastifyRequest & { cardLevel?: ShareLevel }).cardLevel = level;
  const cardId = String((req.params as { id?: string } | undefined)?.id ?? "");
  if (req.ws) trackCallerCardSocket(user, cardId, req.raw.socket);
}

/**
 * What the preHandler decided for this request. THROWS when nothing was stamped: only a route behind
 * requireCardAccess/requireCardWork may ask, and presuming `work` there would hand the most
 * permissive level to a route that forgot its gate.
 */
export function requestCardLevel(req: FastifyRequest): ShareLevel {
  const level = (req as FastifyRequest & { cardLevel?: ShareLevel }).cardLevel;
  if (level === undefined) throw new Error("requestCardLevel outside requireCardAccess/requireCardWork: no card level stamped");
  return level;
}
