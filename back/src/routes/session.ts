import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import type { IPty } from "node-pty";
import pty from "node-pty";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { requestUser, requireOwner, sessionUserId } from "../auth/session.js";
import { recordCardActor, isCardActor } from "../services/board/actor.js";
import { guestLinkService } from "../auth/guestLink.service.js";
import { requireCardAccess, requireCardOwner, requireCardWork, requestCardLevel } from "../auth/access.js";
import * as registry from "../services/board/registry.js";
import * as workspace from "../services/board/workspace.js";
import * as browser from "../services/browser/browser.js";
import * as outbox from "../services/board/outbox.js";
import { purgeCard } from "../services/board/purge.js";
import { readCardAttachment } from "../services/attachments/document.js";
import { observeCardStatus } from "../services/events/cardEvents.js";
import { logger } from "../utils/logger.js";
import { CENTRAL_REFUSED, NOT_FOUND, sendError, type ErrorStatusRule } from "./httpError.js";
import { setTimeout as delay } from "node:timers/promises";

/**
 * SESSION routes — everything that touches a live card: opening it in the runner, the xterm
 * websocket, the extra shell, image upload, pause/restart, the live browser and its VNC bridge.
 *
 * The websocket is the product's hot path. It attaches with `tmux new-session -A`, a COMPLETE
 * attach-or-create carrying the same environment the open would give the session, so a card that
 * has been opened before connects instantly and the /open call becomes background work.
 */

/** A `ws` WebSocket, under which lives the raw TCP socket (`_socket`). */
interface RawSocketHolder {
  _socket?: { setNoDelay?: (on: boolean) => void };
}

/**
 * Turns Nagle's algorithm off (TCP_NODELAY) on the TCP socket under the WebSocket.
 *
 * Echoing ONE keystroke is a tiny packet (a byte plus the WS frame). With Nagle on it can sit in
 * the server for up to ~40ms (Nagle × delayed-ACK) before leaving for the browser — which is
 * exactly the lag you feel while typing in an interactive terminal. Node leaves Nagle ON by default
 * on HTTP server sockets, so the terminal path has to ask for NODELAY explicitly.
 *
 * Idempotent, and safe on a socket with no `_socket` (adapters and tests). Returns true if applied.
 */
export function disableNagle(socket: unknown): boolean {
  const raw = (socket as RawSocketHolder | null)?._socket;
  if (!raw || typeof raw.setNoDelay !== "function") return false;
  try {
    raw.setNoDelay(true);
    return true;
  } catch {
    return false; // the socket is already closing
  }
}

/**
 * How long after a terminal attaches the outbox is flushed. Claude Code has to boot and draw its
 * prompt before a `send-keys` means anything; three seconds is the gap between "the session exists"
 * and "the agent is listening".
 */
export const OUTBOX_ATTACH_DELAY_MS = 3_000;

const UPLOAD_ERROR_STATUS: readonly ErrorStatusRule[] = [
  NOT_FOUND,
  [/file size is required/, 411],
  [/larger than 1 GB/, 413],
  [/upload stalled/, 408],
  [/could not run the command/, 502],
];

/** Terminal geometry the runner will accept: an integer between 10 and 500. */
export function isValidTermSize(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 10 && n <= 500;
}

const lastHumanStamp = new Map<string, number>();

export function shouldStampHumanActive(cardId: string, typistUserId: string | undefined, now: number = Date.now()): boolean {
  const gateKey = `${cardId}:${typistUserId ?? ""}`;
  const last = lastHumanStamp.get(gateKey) ?? 0;
  if (now - last < registry.HUMAN_ACTIVE_THROTTLE_MS) return false;
  lastHumanStamp.set(gateKey, now);
  return true;
}

/** Clears the throttle gate — tests only. */
export function resetHumanStampThrottleForTesting(): void {
  lastHumanStamp.clear();
}

/** Frames from the browser: either raw keystrokes or a resize instruction. */
export function parseTerminalFrame(raw: string): { type: "resize"; cols: number; rows: number } | { type: "data"; data: string } {
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { type?: string; cols?: number; rows?: number };
      if (parsed.type === "resize" && isValidTermSize(parsed.cols) && isValidTermSize(parsed.rows)) {
        return { type: "resize", cols: parsed.cols, rows: parsed.rows };
      }
    } catch {
      // Not JSON after all — the user typed a `{`. Fall through and treat it as input.
    }
  }
  return { type: "data", data: raw };
}

const KEEPALIVE_MS = 25_000;

/**
 * Spawns an interactive terminal (a card's tmux attach, the runner shell, an account login) the way
 * every one of them is born: xterm-256color at 120x30 — the front resizes it on open — in UTF-8.
 */
export function spawnTerminalPty(file: string, args: string[]): IPty {
  return pty.spawn(file, args, {
    name: "xterm-256color",
    cols: 120,
    rows: 30,
    env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TERM: "xterm-256color" },
  });
}

/**
 * Wires a pty to a websocket: output out, keystrokes and resizes in, both sides closing together.
 *
 * `onInput` (when given) is called with each DATA frame the browser sends — a human typing. The card
 * terminal uses it to stamp `humanActiveAt`; resize frames never trigger it (a layout change is not
 * a person typing).
 */
export interface BridgeOptions {
  /** Called with what a person typed (the human-active stamp). Not called on a read-only bridge. */
  onInput?: (data: string) => void;
  /**
   * READ-ONLY attach: the pty's output still streams to the browser, and nothing the browser sends
   * reaches the pty — keystrokes AND resizes, because a resize is not private (tmux sizes a window
   * to its smallest client, so a viewer's window would reshape what the person working sees).
   * This is what a card shared `view` gets.
   */
  readOnly?: boolean;
  /**
   * Frames the browser sent BEFORE the pty existed — the attach's setup can take seconds or minutes
   * and the front sends its real geometry the instant the socket opens. Replayed in order through
   * the same path as live frames, so that first resize is what sizes the pty (instead of 120x30).
   */
  earlyFrames?: Buffer[];
}

/**
 * How much a terminal socket may send before its pty exists (see the terminal route's setup): a few
 * resizes and whatever a person types or pastes while the card is prepared fit with room to spare.
 */
export const EARLY_FRAMES_MAX_BYTES = 64 * 1024;

export function bridgePty(socket: WebSocket, term: IPty, label: string, options: BridgeOptions = {}): void {
  disableNagle(socket);
  const keepalive = setInterval(() => {
    // Proxies drop an idle websocket; a protocol ping keeps the terminal alive while you read.
    try { socket.ping?.(); } catch { /* the close handler cleans up */ }
  }, KEEPALIVE_MS);

  term.onData((data) => {
    try { socket.send(data); } catch { /* the socket is going away; onExit tidies up */ }
  });
  term.onExit(({ exitCode }) => {
    clearInterval(keepalive);
    try { socket.close(); } catch { /* already closed */ }
    logger.debug({ label, exitCode }, "terminal process exited");
  });

  if (!options.readOnly) {
    const onFrame = (raw: Buffer): void => {
      const frame = parseTerminalFrame(raw.toString());
      if (frame.type === "resize") term.resize(frame.cols, frame.rows);
      else {
        term.write(frame.data);
        // A person typed. Best-effort: a bad listener must never take the terminal down.
        if (options.onInput) { try { options.onInput(frame.data); } catch { /* ignore */ } }
      }
    };
    socket.on("message", onFrame);
    // Synchronously, right after subscribing: no live frame can be delivered in between, so the
    // order the browser sent them in is kept.
    for (const raw of options.earlyFrames ?? []) onFrame(raw);
  }

  const teardown = (): void => {
    clearInterval(keepalive);
    try { term.kill(); } catch { /* already gone */ }
  };
  socket.on("close", teardown);
  socket.on("error", teardown);
}

/**
 * true = this card has NO workspace in the runner yet (never opened, and the background prepare
 * fired at its creation has not landed). Attaching a terminal to it would let `tmux new-session -A`
 * create the session anyway — tmux quietly falls back to another directory when `-c` does not
 * exist — and Claude would come up outside the card's worktree, or not at all. PURE.
 */
export function needsProvisioning(card: Pick<registry.Card, "openedAt" | "preparedAt">): boolean {
  return !card.openedAt && !card.preparedAt;
}

/**
 * How long an attach on a PAUSED card waits for the pause to be lifted before giving up.
 *
 * Opening a paused card is `POST /open` and the websocket racing each other: the card has been
 * opened before, so the front attaches INSTANTLY (cardOpensInstantly) while the open call is still
 * clearing `pausedAt` in the runner. The socket may therefore legitimately arrive while the record
 * still says "paused". Waiting a moment tells the two apart without a flag in the protocol: a real
 * open lifts the pause within a second or so, a reconnect never does.
 */
export const PAUSED_ATTACH_GRACE_MS = 3_000;
const PAUSED_ATTACH_POLL_MS = 200;

/**
 * Is this card still paused after the grace period? Answers false as soon as the pause is lifted.
 *
 * THE POINT: a terminal attach must never RESURRECT a paused card. The attach command is
 * `tmux new-session -A` (attach-or-create), so a socket that reconnects into a card whose session
 * was just killed recreates the session — with Claude in it — and the pause silently undoes itself.
 * That is the "I pause it and it goes back to waiting" bug: the deck keeps every pane it has ever
 * opened alive, its socket drops when the pause kills tmux, and `reconnect.ts` (which by design
 * never gives up) attaches again 400ms later. Resuming has to be something the user ASKS for.
 */
export async function stillPausedAfterGrace(
  cardId: string,
  read: (id: string) => Promise<Pick<registry.Card, "pausedAt"> | undefined>,
  sleep: (ms: number) => Promise<void>,
  graceMs: number = PAUSED_ATTACH_GRACE_MS,
): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    const card = await read(cardId);
    if (!card?.pausedAt) return false;
    if (Date.now() >= deadline) return true;
    await sleep(PAUSED_ATTACH_POLL_MS);
  }
}

export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  /* -------------------------------------------------------------- lifecycle */

  app.post<{ Params: { id: string } }>("/api/cards/:id/open", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      // Opening is NOT an order: it never stamps the author (that would take the authorship of the
      // work in flight from whoever asked for it). The open applies the identity of the card's
      // current author; the first message of whoever opened it makes them the author.
      return await reply.send({ card: await workspace.openCard(req.params.id, undefined, await requestUser(req)) });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  app.post<{ Params: { id: string } }>("/api/cards/:id/pause", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      return await reply.send({ card: await workspace.pauseCard(req.params.id) });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  /**
   * HIBERNATE: kill the session, leave the card exactly where it is on the board. A card that has
   * nothing to hibernate (never opened, already cold, or `working`) is not an error — the answer is
   * the card as it stands, so the UI can just re-render it.
   */
  app.post<{ Params: { id: string } }>("/api/cards/:id/hibernate", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      const hibernated = await workspace.hibernateCard(req.params.id);
      const card = hibernated ?? (await registry.getCard(req.params.id));
      if (!card) return await reply.code(404).send({ error: "card not found" });
      return await reply.send({ card });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  app.post<{ Params: { id: string } }>("/api/cards/:id/restart", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      return await reply.send({ card: await workspace.restartCard(req.params.id) });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  app.post("/api/cards/restart-all", { preHandler: requireOwner }, async (_req, reply) => {
    try {
      return await reply.send(await workspace.restartAllCards());
    } catch (err) {
      return await reply.code(502).send({ error: (err as Error).message });
    }
  });

  /**
   * DELETING A CARD IS A PURGE, not a hide: the conversation (native chat history AND the Claude
   * Code transcripts in the runner), the attached images, the worktree and the card's branch, the
   * browser profile, the GitHub token, the preview servers, the queued messages — all of it goes.
   * See services/board/purge.ts for the order and the reason for it.
   *
   * The answer carries the report: `ok` plus the steps that did NOT complete (a runner that was
   * down, a disk that refused). The card is off the board either way — a runner that cannot be
   * reached must never make a card undeletable — and whatever survived is collected by the orphan
   * sweep. The UI says so instead of claiming a clean deletion.
   */
  app.delete<{ Params: { id: string } }>("/api/cards/:id", { preHandler: requireCardOwner }, async (req, reply) => {
    const by = (await sessionUserId(req)) ?? undefined;
    try {
      const report = await purgeCard(req.params.id, by);
      if (!report) return await reply.code(404).send({ error: "card not found" });
      return await reply.send({ ok: true, incomplete: report.incomplete, steps: report.steps });
    } catch (error) {
      return await sendError(reply, error, { rules: [CENTRAL_REFUSED], fallback: 500 });
    }
  });

  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
    done(null, payload);
  });

  app.post<{ Params: { id: string }; Querystring: { name?: string }; Body: unknown }>(
    "/api/cards/:id/upload", { preHandler: requireCardWork },
    async (req, reply) => {
      if (!(req.body instanceof Readable)) {
        return await reply.code(415).send({ error: "upload expects the raw file as application/octet-stream; reload the page" });
      }
      try {
        const by = (await sessionUserId(req)) ?? undefined;
        const declaredBytes = Number(req.headers["content-length"]);
        return await reply.send(await workspace.uploadCardFile(req.params.id, req.query.name, req.body, declaredBytes, by));
      } catch (err) {
        return await sendError(reply, err, { rules: UPLOAD_ERROR_STATUS });
      }
    },
  );

  /**
   * The attachment as text (spreadsheet, Word, PowerPoint): the browser does not open those formats, so the
   * chat shows what the agent also reads. Same access as whoever can see the file.
   */
  app.get<{ Params: { id: string; file: string } }>(
    "/api/cards/:id/uploads/:file/preview", { preHandler: requireCardAccess },
    async (req, reply) => {
      try {
        return await reply.send(await readCardAttachment(req.params.id, req.params.file));
      } catch (err) {
        return await sendError(reply, err, { fallback: 422 });
      }
    },
  );

  /**
   * The other half of the upload: the file (image, PDF, any document), back.
   *
   * What the composer puts in the message is the RUNNER path (`/work/.uploads/<card>/<file>`),
   * because that is the only form Claude can open — the uploads live outside the card's worktree.
   * For the person who attached it that read as a line of text and nothing else, so the chat now
   * shows the picture and this is where it gets the bytes. Follows the card like the rest of the
   * card-scoped routes: whoever may READ the conversation may see what was attached to it.
   *
   * Cached hard and forever on purpose — the name carries the upload's timestamp, so a given URL
   * names one file that never changes.
   */
  app.get<{ Params: { id: string; file: string } }>(
    "/api/cards/:id/uploads/:file", { preHandler: requireCardAccess },
    async (req, reply) => {
      try {
        const { body, contentType, size, range } = await workspace.readCardUpload(
          req.params.id,
          req.params.file,
          workspace.parseUploadRange(req.headers.range),
        );
        // The file name is the upload's own (`[a-z0-9._-]`, checked by the workspace), so it goes
        // into the header as is. `nosniff` holds the browser to the type we chose: a download never
        // gets promoted to a page.
        const disposition = workspace.uploadServedInline(contentType) ? "inline" : "attachment";
        reply
          .header("content-type", contentType)
          .header("content-disposition", `${disposition}; filename="${req.params.file}"`)
          .header("x-content-type-options", "nosniff")
          .header("cache-control", "private, max-age=31536000, immutable")
          .header("accept-ranges", "bytes");
        // Ranges are what lets an attached audio show its duration and play in Safari (see
        // `parseUploadRange`); the runner cuts the slice, so only the bytes asked for travel.
        if (range === "unsatisfiable") return await reply.code(416).header("content-range", `bytes */${size}`).send();
        if (range) {
          return await reply.code(206).header("content-range", `bytes ${range.start}-${range.end}/${size}`).send(body);
        }
        return await reply.send(body);
      } catch {
        // Missing file, missing card, runner down: all one answer. The chat falls back to printing
        // the path, which is still the truth, and nothing here is worth an alarming status.
        return await reply.code(404).send({ error: "upload not found" });
      }
    },
  );

  /* --------------------------------------------------------------- messages */

  /**
   * The composer's Enter. It does NOT type into the websocket any more: the message is handed to
   * the OUTBOX, which delivers it to a RUNNING Claude or keeps it queued until there is one. A
   * card whose agent has exited (the pane fell back to `exec bash`) or whose session does not exist
   * yet used to swallow whatever you sent it — see services/board/outbox.ts.
   */
  app.post<{ Params: { id: string }; Body: { text?: string } }>(
    "/api/cards/:id/messages", { preHandler: requireCardWork },
    async (req, reply) => {
      try {
        const by = (await sessionUserId(req)) ?? undefined;
        await recordCardActor(await requestUser(req), req.params.id);
        return await reply.send(await outbox.queueMessage(req.params.id, String(req.body?.text ?? ""), by));
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  /** What is still waiting for this card, and whether the agent is up to receive it. */
  app.get<{ Params: { id: string } }>(
    "/api/cards/:id/messages", { preHandler: requireCardAccess },
    async (req, reply) => {
      try {
        return await reply.send(await outbox.outboxStatus(req.params.id));
      } catch (err) {
        return await sendError(reply, err, { fallback: 502 });
      }
    },
  );

  /** Gives up on a queued message (the ✕ on a pending chip). */
  app.delete<{ Params: { id: string; messageId: string } }>(
    "/api/cards/:id/messages/:messageId", { preHandler: requireCardWork },
    async (req, reply) => {
      const removed = await outbox.cancelMessage(req.params.id, req.params.messageId);
      if (!removed) return await reply.code(404).send({ error: "message not found" });
      return await reply.send({ ok: true });
    },
  );

  /* ---------------------------------------------------------------- browser */

  /**
   * Is this card's Chromium up, and is something clicking in it right now? Answered from memory (no
   * docker exec), so the card bar can poll it and light the "Navegador" chip while the agent works
   * in there — the whole point being that today a browser session is invisible from the card.
   */
  app.get<{ Params: { id: string } }>("/api/cards/:id/browser", { preHandler: requireCardAccess }, async (req, reply) => {
    return await reply.send(browser.cardBrowserActivity(req.params.id));
  });

  /**
   * TAKE THE WHEEL. Until someone does, the pane is a spectator seat (noVNC view-only) and the agent
   * is the only driver — one Chromium with two pointers clicking over each other is what made
   * co-piloting unusable. Taking control is therefore explicit, visible, and recorded per card so
   * the agent side can ask before driving.
   */
  app.post<{ Params: { id: string } }>(
    "/api/cards/:id/browser/control",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const user = await requestUser(req);
      browser.takeBrowserControl(req.params.id, user?.username ?? "");
      return await reply.send(browser.cardBrowserActivity(req.params.id));
    },
  );

  /** Hand it back to the agent. Releases only your OWN hold (see releaseBrowserControl). */
  app.delete<{ Params: { id: string } }>(
    "/api/cards/:id/browser/control",
    { preHandler: requireCardWork },
    async (req, reply) => {
      const user = await requestUser(req);
      browser.releaseBrowserControl(req.params.id, user?.username ?? "");
      return await reply.send(browser.cardBrowserActivity(req.params.id));
    },
  );

  app.post<{ Params: { id: string } }>("/api/cards/:id/browser", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      return await reply.send({ ports: await browser.openCardBrowser(req.params.id) });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/cards/:id/browser", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      await browser.closeCardBrowser(req.params.id);
      return await reply.send({ ok: true });
    } catch (err) {
      return await sendError(reply, err, { fallback: 502 });
    }
  });

  /* ------------------------------------------------------------- websockets */

  app.get<{ Params: { id: string }; Querystring: { shell?: string } }>(
    "/api/cards/:id/terminal",
    { websocket: true, preHandler: requireCardAccess },
    async (socket: WebSocket, req) => {
      // THE SETUP BELOW IS SLOW (the paused-card grace, provisioning a card never opened) and the
      // socket is live the whole time. Both of its events are taken NOW, before the first await:
      //  - a close in that window must stop the attach — a pty spawned for a socket that is already
      //    gone has nobody to close it, and the `docker exec … tmux attach` lives on for good;
      //  - frames are kept for the bridge — the front sends its real geometry on open, and `ws`
      //    drops a frame nobody listens to, so the pty was born 120x30 whatever the window was.
      //    The buffer is BOUNDED (EARLY_FRAMES_MAX_BYTES): provisioning can run for minutes, and
      //    each frame may be up to maxPayload — unbounded, one socket could grow the server's memory
      //    for the whole clone. A read-only socket keeps nothing: its bridge never replays it.
      let socketClosed = false;
      socket.once("close", () => { socketClosed = true; });
      const earlyFrames: Buffer[] = [];
      let earlyBytes = 0;
      const keepsEarlyFrames = requestCardLevel(req) === "work";
      const bufferFrame = (raw: Buffer): void => {
        if (!keepsEarlyFrames) return;
        earlyBytes += raw.length;
        if (earlyBytes > EARLY_FRAMES_MAX_BYTES) {
          socket.off("message", bufferFrame);
          socket.close(1009, "too much input before the terminal was ready");
          return;
        }
        earlyFrames.push(raw);
      };
      socket.on("message", bufferFrame);

      const card = await registry.getCard(req.params.id);
      const project = card ? await registry.getProject(card.projectId) : undefined;
      if (!card || !project) {
        socket.send("\r\n[vibehub] this card no longer exists\r\n");
        socket.close();
        return;
      }
      const shell = req.query?.shell === "1";
      // Who is on this socket — stamped as the card's author when they TYPE (see onInput below),
      // never for attaching: watching a card is not an order.
      const typist = await requestUser(req);
      if (shell && typist && guestLinkService.isGuestUser(typist)) {
        socket.send("\r\n[vibehub] the runner shell is not available through a guest link\r\n");
        socket.close();
        return;
      }
      // SNAPSHOT: `getCard` hands back the live cached record, which the provisioning below mutates
      // in place. The attach command has to be built from the card as it is NOW — a card that never
      // had a conversation must be born with a plain `claude`, never with `claude -c` (which prints
      // "No conversation found to continue" before falling back).
      const snapshot = { ...card };

      // A card whose workspace was never provisioned (never opened, and the background prepare from
      // its creation has not landed yet) has NO worktree in the runner. Attaching now would let
      // `tmux new-session -A` create the session anyway — tmux quietly falls back to another
      // directory when `-c` does not exist — and Claude would start outside the card's worktree, or
      // land on a bare shell. That is the "terminal with no Claude in it" on a brand-new card. So
      // provision FIRST and attach to a workspace that really exists.
      if (needsProvisioning(snapshot) && requestCardLevel(req) !== "work") {
        // A read-only viewer must not be what STARTS a card: provisioning clones a worktree and
        // brings a Claude process up, which spends the account's plan. Nothing to watch yet.
        socket.send("\r\n[vibehub] this card has not been started yet\r\n");
        socket.close();
        return;
      }
      // A PAUSED card is one whose session was deliberately ended. Attaching would recreate it
      // (`tmux new-session -A`), so the pause would undo itself the moment any pane reconnects —
      // see `stillPausedAfterGrace`. The grace period lets a genuine open (which clears `pausedAt`)
      // win the race; anything else is turned away and the card stays parked.
      if (card.pausedAt && (await stillPausedAfterGrace(card.id, registry.getCard, delay))) {
        logger.info(
          { audit: true, action: "card.attach.refused", card: card.worktreeSlug, session: card.tmuxSession },
          "terminal attach refused — the card is paused and an attach must not resurrect it",
        );
        socket.send("\r\n[vibehub] this card is paused — open it to resume\r\n");
        socket.close();
        return;
      }

      if (needsProvisioning(snapshot)) {
        try {
          socket.send("\r\n[vibehub] preparing this card in the runner…\r\n");
          await workspace.openCard(card.id, undefined, typist);
        } catch (err) {
          logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "could not prepare the card for its terminal");
          socket.send(`\r\n[vibehub] could not prepare this card: ${(err as Error).message}\r\n`);
          socket.close();
          return;
        }
      }

      const mcpDenyRules = await guestLinkService.ownerMcpDenyRules(card.id);
      socket.off("message", bufferFrame);
      // No await from here to the bridge: if the socket is still open now, its close listener is
      // in place before it can fire. The STATE is checked, not only the event: a close this route
      // started (the 1009 above) is a handshake, and its `close` event can be up to 30s away.
      if (socketClosed || socket.readyState !== WebSocket.OPEN) {
        logger.debug({ card: card.worktreeSlug }, "terminal socket closed during setup — not attaching");
        return;
      }
      const { file, args } = workspace.cardTerminalCommand(project, snapshot, { shell, mcpDenyRules });
      const term = spawnTerminalPty(file, args);
      logger.info({ card: card.worktreeSlug, shell }, "terminal attached");
      // A human typing here makes the card "human-active": a maestro must not send into it while a
      // person is at the prompt. Throttled to a write every few seconds, and fire-and-forget — a
      // keystroke must never wait on the board store, and an unknown card is a no-op there.
      // A card shared read-only attaches as a WINDOW on the session, not a seat at it: output
      // streams, nothing typed here reaches tmux (see BridgeOptions.readOnly).
      const readOnly = requestCardLevel(req) !== "work";
      // Writing into a paused or finished card revives it — the same rule a status hook follows,
      // applied here because the websocket is how a human actually shows up. Through `onInput`
      // rather than a `message` listener of its own: the bridge REPLAYS what was typed during the
      // setup straight into the pty, without a `message` event — and the slow setup is the paused
      // card's grace, exactly when a person types first.
      let revives = !shell && !readOnly && (card.column === "paused" || card.column === "done");
      bridgePty(socket, term, card.worktreeSlug, {
        readOnly,
        earlyFrames,
        onInput: () => {
          if (revives) {
            revives = false;
            void registry.applyCardStatus(card.id, "working").catch((err: unknown) => {
              logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "could not revive the card on input");
            });
            // A revived card starts a new turn: what it had open before the pause or the "done" is
            // over, and must not resurface in anyone's inbox now that the card is visible again.
            void observeCardStatus(card.id, null, "working");
          }
          if (shouldStampHumanActive(card.id, typist?.id)) {
            // eslint-disable-next-line no-restricted-syntax -- best effort: the next keystroke stamps it again
            void registry.markCardHumanActive(card.id, typist?.id).catch(() => undefined);
          }
          // Typing IS the order. Cheap when nothing changes (isCardActor is sync); a `view` share
          // never gets here (readOnly) and recordCardActor checks the level anyway.
          if (!readOnly && !isCardActor(typist, card.id)) void recordCardActor(typist, card.id);
        },
      });
      if (readOnly) socket.send("\r\n[vibehub] this card is shared with you read-only\r\n");

      // A terminal attaching is the moment a dead session comes back: `tmux new-session -A`
      // recreates it with Claude inside, so anything queued for this card can go now. Delayed, and
      // fire-and-forget — the agent needs a moment to reach its prompt, and the socket must not
      // wait on a docker exec either way.
      if (!shell && !readOnly) {
        const flush = setTimeout(() => void outbox.flushCard(card.id), OUTBOX_ATTACH_DELAY_MS);
        socket.on("close", () => clearTimeout(flush));
      }
    },
  );

  /**
   * VNC bridge for the card's live browser. Unlike the terminal this is a RAW byte relay (RFB is a
   * binary protocol), so it uses a plain child process and binary frames rather than a pty.
   */
  app.get<{ Params: { id: string } }>(
    "/api/cards/:id/vnc",
    { websocket: true, preHandler: requireCardWork },
    async (socket: WebSocket, req) => {
      // Starting the browser can take a while (up to a minute): a socket that closes meanwhile must
      // not get a bridge spawned for nobody — same reason as the terminal above.
      let socketClosed = false;
      socket.once("close", () => { socketClosed = true; });
      let bridge: Awaited<ReturnType<typeof browser.cardVncBridge>>;
      try {
        bridge = await browser.cardVncBridge(req.params.id);
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "could not start the card browser");
        socket.close();
        return;
      }
      if (socketClosed) return;
      disableNagle(socket);
      const child = spawn(bridge.command.file, bridge.command.args, { stdio: ["pipe", "pipe", "ignore"] });
      const hangUp = (): void => { try { socket.close(); } catch { /* already closed */ } };
      child.stdout.on("data", (chunk: Buffer) => {
        try { socket.send(chunk); } catch { child.kill(); }
      });
      // Either side can fail on its own, and an unhandled 'error' on the child or on its stdin is an
      // uncaught exception that takes the WHOLE server down: a bridge that cannot start (ENOENT),
      // or the browser still sending frames into a bridge that already died (EPIPE). Each costs
      // this one socket, nothing more.
      child.on("error", (err) => {
        logger.warn({ err: err.message }, "the card browser bridge failed");
        hangUp();
      });
      child.stdin.on("error", () => { /* the bridge died first; its close hangs the socket up */ });
      child.on("close", hangUp);
      socket.on("message", (raw: Buffer) => { child.stdin.write(raw); });
      const teardown = (): void => { try { child.kill(); } catch { /* already gone */ } };
      socket.on("close", teardown);
      socket.on("error", teardown);
    },
  );
}
