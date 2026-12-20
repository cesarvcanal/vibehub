import type { FastifyReply, FastifyRequest } from "fastify";
import { currentUser, stampSessionUser } from "./session.js";
import type { PublicUser } from "./users.js";
import * as registry from "../services/board/registry.js";
import type { Card, Project, ShareLevel } from "../services/board/registry.js";

/**
 * ACCESS — who may see and touch a given piece of WORK (a project, a card), as opposed to
 * {@link requireOwner}, which guards what belongs to the INSTALL.
 *
 *  - `work` — the card is theirs to work in: the terminal takes their keystrokes, they can send a
 *    message, upload an image, pause, restart, rename.
 *  - `view` — they can read it: the chat, the transcript, the terminal's output. Nothing they do
 *    reaches the session.
 *
 * Every card-scoped route wears one of the two preHandlers below, so the rules live here instead of
 * in forty handlers: {@link requireCardAccess} to read, {@link requireCardWork} to change anything.
 */

/** What this user may do on this card: "work", "view", or null when the card is not theirs at all. */
export async function cardLevel(user: PublicUser | null, cardId: string): Promise<ShareLevel | null> {
  if (!user) return null;
  if (user.role === "owner") return "work";
  const id = String(cardId ?? "");
  if (!id) return null;
  const card = await registry.getCard(id);
  if (!card) return null;
  if (card.ownerUserId === user.id) return "work";
  const shares = await registry.sharesForUser(user.id);
  const cardShare = shares.find((share) => share.kind === "card" && share.targetId === id);
  return cardShare ? cardShare.level : null;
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
  const shares = await registry.sharesForUser(user.id);
  return shares.some((s) => s.kind === "project" && s.targetId === projectId && s.level === "work");
}

export async function visibleProjects(user: PublicUser | null, projects: Project[]): Promise<Project[]> {
  if (!user) return [];
  if (user.role === "owner") return projects;
  const shares = await registry.sharesForUser(user.id);
  const sharedProjectIds = shares.filter((share) => share.kind === "project").map((share) => share.targetId);
  const reachableCards = await visibleCards(user, await registry.listAllCards());
  const reachableProjectIds = new Set([...sharedProjectIds, ...reachableCards.map((card) => card.projectId)]);
  return projects.filter((project) => reachableProjectIds.has(project.id));
}

export async function visibleCards(user: PublicUser | null, cards: Card[]): Promise<Card[]> {
  if (!user) return [];
  if (user.role === "owner") return cards;
  const shares = await registry.sharesForUser(user.id);
  const sharedCardIds = new Set(shares.filter((share) => share.kind === "card").map((share) => share.targetId));
  return cards.filter((card) => card.ownerUserId === user.id || sharedCardIds.has(card.id));
}

/**
 * Fastify preHandler for a card-scoped route (`/api/cards/:id/...`): 401 without a session, 404
 * when the card is not visible to this user.
 *
 * 404 and not 403, on purpose: to somebody who cannot see a card, that card does not exist, and a
 * 403 would confirm the id names something real.
 */
export async function requireCardAccess(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = await currentUser(req);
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
  const user = await currentUser(req);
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

/** Carries who the caller is and what they may do into the handler (the websockets read it). */
function stamp(req: FastifyRequest, user: PublicUser, level: ShareLevel): void {
  stampSessionUser(req, user);
  (req as FastifyRequest & { cardLevel?: ShareLevel }).cardLevel = level;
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
