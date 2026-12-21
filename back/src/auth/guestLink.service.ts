import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config, dataPath } from "../config/env.js";
import { JsonStore } from "../store/jsonStore.js";
import { GUEST_COOKIE, SESSION_TTL_MS, sessionTokenFromCookieHeader, signWithSessionKey, tokenMatches } from "./session.js";
import type { PublicUser } from "./users.js";
import * as registry from "../services/board/registry.js";
import { BUILTIN_BROWSER_NAME, BUILTIN_MAESTRO_NAME } from "../services/mcp/mcp.js";

export const GUEST_LINK_DURATIONS = { "1d": 24 * 60 * 60 * 1000, "7d": 7 * 24 * 60 * 60 * 1000, "30d": 30 * 24 * 60 * 60 * 1000, never: null } as const;
export type GuestLinkDuration = keyof typeof GUEST_LINK_DURATIONS;

const TOKEN_BYTES = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LINK_ID_RE = /^[0-9a-f-]{36}$/;
const LABEL_MAX_LENGTH = 60;
const GUEST_COOKIE_RE = /^(?<linkId>[0-9a-f-]{36})\.(?<issuedAt>\d{1,16})\.(?<mac>[0-9a-f]{64})$/;
const GUEST_ID_PREFIX = "guest-";

export interface GuestLink {
  id: string;
  cardId: string;
  tokenHash: string;
  withOwnerMcps: boolean;
  label?: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
}

export type PublicGuestLink = Omit<GuestLink, "tokenHash">;

export interface GuestUser extends PublicUser {
  guestLink: { id: string; cardId: string; expiresAt: number | null; withOwnerMcps: boolean; label?: string };
}

interface GuestLinksDoc { links: GuestLink[] }

const store = new JsonStore<GuestLinksDoc>(
  dataPath("guest-links.json"),
  () => ({ links: [] }),
  (raw) => ({ links: Array.isArray((raw as GuestLinksDoc)?.links) ? (raw as GuestLinksDoc).links : [] }),
);

export const guestLinkService = {
  isGuestUser(user: PublicUser | null | undefined): user is GuestUser {
    return !!user && "guestLink" in user;
  },

  guestUserId(linkId: string): string {
    return `${GUEST_ID_PREFIX}${linkId}`;
  },

  isActive(link: GuestLink, now: number = Date.now()): boolean {
    return link.expiresAt === null || link.expiresAt > now;
  },

  publicLink(link: GuestLink): PublicGuestLink {
    return {
      id: link.id, cardId: link.cardId, withOwnerMcps: link.withOwnerMcps, ...(link.label ? { label: link.label } : {}),
      createdBy: link.createdBy, createdAt: link.createdAt, expiresAt: link.expiresAt,
    };
  },

  hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  },

  assertDuration(duration: unknown): GuestLinkDuration {
    if (typeof duration === "string" && Object.hasOwn(GUEST_LINK_DURATIONS, duration)) return duration as GuestLinkDuration;
    throw new Error(`invalid duration (expected ${Object.keys(GUEST_LINK_DURATIONS).join(", ")})`);
  },

  readLabel(label: unknown): string | undefined {
    if (label === undefined || label === null) return undefined;
    if (typeof label !== "string") throw new Error("label must be text");
    const trimmed = label.trim();
    if (trimmed.length > LABEL_MAX_LENGTH) throw new Error(`label is too long (max ${LABEL_MAX_LENGTH})`);
    return trimmed || undefined;
  },

  async createLink(input: {
    cardId: string; withOwnerMcps: boolean; duration: GuestLinkDuration; label?: string; createdBy: string;
  }, now: number = Date.now()): Promise<{ link: PublicGuestLink; token: string }> {
    const card = await registry.getCard(input.cardId);
    if (!card) throw new Error("card not found");
    registry.cardRegistry.assertNotCentralCard(card, "shared");
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    const lifetime = GUEST_LINK_DURATIONS[input.duration];
    const link: GuestLink = {
      id: randomUUID(),
      cardId: input.cardId,
      tokenHash: guestLinkService.hashToken(token),
      withOwnerMcps: input.withOwnerMcps,
      ...(input.label ? { label: input.label } : {}),
      createdBy: input.createdBy,
      createdAt: now,
      expiresAt: lifetime === null ? null : now + lifetime,
    };
    await store.mutate((doc) => {
      doc.links = doc.links.filter((existing) => guestLinkService.isActive(existing, now));
      doc.links.push(link);
    });
    return { link: guestLinkService.publicLink(link), token };
  },

  async listActiveLinks(cardId: string, now: number = Date.now()): Promise<PublicGuestLink[]> {
    const doc = await store.load();
    return doc.links
      .filter((link) => link.cardId === cardId && guestLinkService.isActive(link, now))
      .map(guestLinkService.publicLink);
  },

  async revokeLink(cardId: string, linkId: string): Promise<boolean> {
    return await store.mutate((doc) => {
      const before = doc.links.length;
      doc.links = doc.links.filter((link) => !(link.cardId === cardId && link.id === linkId));
      return doc.links.length < before;
    });
  },

  async findActiveLink(linkId: string, now: number = Date.now()): Promise<GuestLink | null> {
    const link = (await store.load()).links.find((candidate) => candidate.id === linkId);
    return link && guestLinkService.isActive(link, now) ? link : null;
  },

  async findLinkByToken(token: unknown, now: number = Date.now()): Promise<GuestLink | null> {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const presented = Buffer.from(guestLinkService.hashToken(token), "hex");
    const links = (await store.load()).links;
    const matching = links.filter((link) => timingSafeEqual(Buffer.from(link.tokenHash, "hex"), presented));
    const link = matching[0];
    return link && guestLinkService.isActive(link, now) ? link : null;
  },

  async cookieMac(link: GuestLink, issuedAt: number): Promise<string> {
    return await signWithSessionKey(`guest:${link.id}:${link.cardId}:${issuedAt}`);
  },

  async setGuestCookie(reply: FastifyReply, link: GuestLink, now: number = Date.now()): Promise<void> {
    const value = `${link.id}.${now}.${await guestLinkService.cookieMac(link, now)}`;
    const untilExpiry = link.expiresAt === null ? SESSION_TTL_MS : Math.min(SESSION_TTL_MS, link.expiresAt - now);
    reply.setCookie(GUEST_COOKIE, value, {
      httpOnly: true,
      sameSite: "lax",
      secure: !config.insecureCookies,
      path: "/",
      maxAge: Math.max(1, Math.floor(untilExpiry / 1000)),
    });
  },

  async guestFromCookieValue(raw: string | undefined | null, now: number = Date.now()): Promise<GuestUser | null> {
    const match = GUEST_COOKIE_RE.exec(String(raw ?? ""));
    if (!match?.groups) return null;
    const { linkId = "", issuedAt = "", mac = "" } = match.groups;
    if (!LINK_ID_RE.test(linkId)) return null;
    const issuedAtMs = Number(issuedAt);
    if (issuedAtMs > now || now - issuedAtMs > SESSION_TTL_MS) return null;
    const link = await guestLinkService.findActiveLink(linkId, now);
    if (!link) return null;
    if (!tokenMatches(mac, await guestLinkService.cookieMac(link, issuedAtMs))) return null;
    const card = await registry.getCard(link.cardId);
    if (!card || registry.cardRegistry.isCentralCard(card)) return null;
    return {
      id: guestLinkService.guestUserId(link.id),
      username: link.label ?? "guest",
      role: "member",
      createdAt: new Date(link.createdAt).toISOString(),
      guestLink: {
        id: link.id, cardId: link.cardId, expiresAt: link.expiresAt, withOwnerMcps: link.withOwnerMcps, ...(link.label ? { label: link.label } : {}),
      },
    };
  },

  async guestFromRequest(req: FastifyRequest): Promise<GuestUser | null> {
    return await guestLinkService.guestFromCookieValue(req.cookies?.[GUEST_COOKIE]);
  },

  async guestFromCookieHeader(header: string | undefined): Promise<GuestUser | null> {
    return await guestLinkService.guestFromCookieValue(sessionTokenFromCookieHeader(header, GUEST_COOKIE));
  },

  async cardRunsWithoutOwnerMcps(cardId: string, now: number = Date.now()): Promise<boolean> {
    const doc = await store.load();
    return doc.links.some((link) => link.cardId === cardId && !link.withOwnerMcps && guestLinkService.isActive(link, now));
  },

  async ownerMcpDenyRules(cardId: string): Promise<string[]> {
    if (!(await guestLinkService.cardRunsWithoutOwnerMcps(cardId))) return [];
    const builtinNames: readonly string[] = [BUILTIN_MAESTRO_NAME, BUILTIN_BROWSER_NAME];
    const registered = (await registry.listMcps()).filter((mcp) => !builtinNames.includes(mcp.name));
    return registered.map((mcp) => `mcp__${mcp.name}__*`);
  },
};
