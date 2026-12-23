import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { requireCardWork } from "../auth/access.js";
import { requestUser } from "../auth/session.js";
import * as registry from "../services/board/registry.js";
import { purgeMarkService } from "../services/board/purgeMark.service.js";
import { recordCardActor, authorsTheTurn, isCardActor } from "../services/board/actor.js";
import { getSettings } from "../services/settings/settings.js";
import { installCardSdkDriver, sdkDriverCommand } from "../services/sdk/driver.js";
import { cardWorkPaths, reapplyCardIdentity, restoreMissingWorkspace } from "../services/board/workspace.js";
import {
  attachSocket,
  ensureDriverSession,
  hasDriverSession,
  missedDuringSetup,
  onPeerTurn,
} from "../services/sdk/manager.js";
import { readCardCatalog } from "../services/sdk/catalog.js";
import { readLastContext } from "../services/sdk/lastContext.js";
import { onExternalMessage, readHistory, type HistoryEvent } from "../services/sdk/history.js";
import { matchOrigin, originOfUser, primeProvenance } from "../services/chat/provenance.js";
import {
  buildLatestTranscriptScript,
  mergeTranscriptReplay,
  parseLatestTranscript,
  resumeTargetFor,
} from "../services/sdk/transcript.js";
import { acquireTranscriptMirror } from "../services/sdk/mirror.js";
import { parseTypingFrame } from "../services/sdk/protocol.js";
import { transcriptDirFor } from "../services/maestro/cardSession.js";
import { config } from "../config/env.js";
import { hostExecutor } from "../runtime/host.js";
import { logger } from "../utils/logger.js";
import { streamCardFailureNotices } from "../services/platformFailures/cardNotice.js";
import { brainService } from "../services/brain/brain.js";

/**
 * SDK DRIVER websocket — `/api/cards/:id/sdk`. EXPERIMENTAL and gated by the `sdkDriver` setting
 * (OFF by default); ADDITIVE and entirely SEPARATE from the terminal/chat routes. With the flag off
 * it refuses to start, so production is byte-for-byte unchanged.
 *
 * The driver is NOT this connection's child: it belongs to the CARD (see services/sdk/manager.ts).
 * This route's job per connect is the per-connection work — the replay, the mirror refcount, who is
 * typing — and then `attachSocket` onto the card's one live driver (spawning it only when there is
 * none). Closing the page detaches the socket and nothing else: a turn in flight keeps running and
 * keeps persisting, and the next connect reattaches to the same process.
 *
 * The wire contract the front consumes (see services/sdk/protocol.ts `DriverEvent`):
 *   { "type": "ready", "resume"?: string }
 *   { "type": "session", "sessionId": string }
 *   { "type": "assistant_delta", "text": string }        // live token stream
 *   { "type": "assistant_text", "text": string }          // consolidated block
 *   { "type": "tool_use", "id": string, "name": string, "input": unknown }
 *   { "type": "permission", "tool": string, "decision": "allow"|"deny", "sensitive": boolean, "reason"?: string, "id"?: string, "timedOut"?: boolean }
 *   { "type": "permission_request", "id": string, "tool": string, "input"?: unknown, "reason"?: string }
 *   { "type": "user_question", "id": string, "questions": [{ "question", "header"?, "options": [{ "label", "description"? }], "multiSelect"? }] }
 *   { "type": "question_result", "id": string, "answers"?: [{ "selected": string[] }], "timedOut"?: boolean }
 *   { "type": "result", "isError": boolean, "sessionId"?: string, "subtype"?: string, "result"?: string, "permissionDenials"?: unknown[] }
 *   { "type": "rewound", "ok": boolean, "uuid"?: string, "reason"?: string, "originalText"?: string } // an edit was applied
 *   { "type": "workflow_progress", "runId": string, "name": string, "total": number, "done": number, "agents": [...], "at": number, "finished": boolean, "outcome"?: "completed"|"killed"|"failed" } // = WorkflowRun (services/sdk/workflow.ts); total/done count the whole journal, agents is capped
 *   { "type": "system_note", "text": string, "at": number }  // the panel's own line (persisted)
 *   { "type": "user_ack" | "user_nack", "cid": string, "reason"?: string } // the receipt of a send
 *   { "type": "error", "message": string }
 *   { "type": "parse_error", "raw": string }              // synthesised by the back for a bad line
 *   { "type": "peer_typing", "name": string, "active": boolean } // another socket of this card is typing (ephemeral)
 *   { "type": "peer_question_draft", "id": string, "name": string, "picked": string[][], "other": string[] } // what another socket has marked/typed on an open question card (ephemeral; empty = cleared)
 *   { "type": "user", "text": string, "at": number, "from"?: MessageOrigin } // a message sent from ANOTHER socket of this card
 *   { "type": "message_edited", "originalText": string, "at": number } // …and an edit made there (the new text follows as `user`)
 *
 * The front sends, per message: either a JSON object { "type": "user", "text": "..." },
 * { "type": "interrupt" }, { "type": "permission_decision", "id": string, "allow": boolean }
 * (the answer to a `permission_request`), or { "type": "question_answer", "id": string,
 * "answers": [{ "selected": string[] }] } (the answer to a `user_question`) — or a bare string,
 * treated as a user message. `{ "type": "typing", "active": boolean }` is the "está digitando"
 * signal: relayed to the card's OTHER sockets as `peer_typing` with this socket's author, and
 * nothing else — never the driver, never the history (see `attachSocket` in services/sdk/manager.ts);
 * one buffered during the setup below is stale by the attach and is dropped.
 * `{ "type": "question_draft", "id": string, "picked": string[][], "other": string[] }` is the same
 * kind of signal for a question card: what this person has marked and typed so far, relayed to the
 * OTHER sockets as `peer_question_draft` and kept in memory while the question is open (a socket
 * attaching later gets it at once) — never the driver, never the history.
 * `{ "type": "workflow_feed", "runId": string, "agentId": string }` asks for ONE workflow subagent's
 * recent steps (the panel opened that agent): the manager runs the feed probe in the runner and
 * answers ONLY this socket with `{ "type": "workflow_feed", "runId", "agentId", "items": [...],
 * "error"?: "invalid-id"|"no-session"|"probe-failed" }` — never the driver, never the history.
 */

export async function cardSdkRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>(
    "/api/cards/:id/sdk",
    { websocket: true, preHandler: requireCardWork },
    async (socket: WebSocket, req) => {
      // BUFFER FIRST, before any await: this handler does seconds of async setup (settings, the
      // transcript probe, the replay) with NO message listener attached — and ws drops frames that
      // arrive with no listener. A message typed right after a reconnect (exactly what a person
      // does when the panel comes back from a deploy: "e aí, como tá indo?") was SWALLOWED in that
      // gap. Everything sent before attach is kept and delivered to the driver, in order, as the
      // normal user turns they are.
      const pendingFrames: Array<{ raw: string; receivedAt: number }> = [];
      const bufferFrame = (raw: Buffer): void => { pendingFrames.push({ raw: raw.toString(), receivedAt: Date.now() }); };
      socket.on("message", bufferFrame);
      socket.send(JSON.stringify({ type: "server_clock", sentAt: Date.now() }));
      // The same gap, from the OTHER side: someone else's message sent while this tab sets up lands
      // in no replay (read too early) and in no relay (this socket is not attached yet). Heard from
      // here — before the replay read — and delivered after the attach (see `missedDuringSetup`).
      const heardDuringSetup: HistoryEvent[] = [];
      const stopHearing = onPeerTurn(req.params.id, (event) => { heardDuringSetup.push(event); });
      socket.on("close", stopHearing);
      // Who is on this side of the socket. Resolved ONCE: the cookie's session does not change midway
      // through the connection, so every message arriving here is from this person, with no new lookup.
      // Connecting does NOT stamp: opening the card to look is not an order, and it would take the
      // authorship of work another person asked for and that is still running. Only a message stamps (below).
      const refuseConnection = (message: string): void => {
        // eslint-disable-next-line no-restricted-syntax -- best effort: a tab already gone cannot read the refusal, and the close below ends it either way
        try { socket.send(JSON.stringify({ type: "error", message })); } catch {}
        socket.close();
        stopHearing();
      };
      const author = await requestUser(req);
      const settings = await getSettings();
      if (!settings.sdkDriver) {
        refuseConnection("the SDK driver is off (enable the sdkDriver setting)");
        return;
      }
      const card = await registry.getCard(req.params.id);
      const project = card ? await registry.getProject(card.projectId) : undefined;
      if (!purgeMarkService.isLiveCard(card) || !project) {
        refuseConnection("this card no longer exists");
        return;
      }
      // Whether the card's driver is ALREADY alive decides two things below: the install becomes a
      // no-op check, and the spawn command's resume probe is only advisory (the live driver wins).
      const driverAlive = hasDriverSession(card.id);
      if (!driverAlive) {
        try {
          await installCardSdkDriver();
        } catch (err) {
          refuseConnection(`could not install the driver in the runner: ${(err as Error).message}`);
          return;
        }
        // The driver is about to be spawned IN the worktree: if the folder is gone (the card's own
        // agent removed it after a merge), rebuild it first — otherwise the CLI cannot start at all.
        await restoreMissingWorkspace(card.id);
        // ...and its identity in place BEFORE the agent exists: the git include it is born with must
        // point at a file that says who the author is, and the gh wrapper must be there (a runner
        // provisioned before it gets it here). Never throws; costs one docker exec per spawn.
        await reapplyCardIdentity(card.id);
        try {
          await brainService.refreshCoordinatorInstructions(card, cardWorkPaths(project, card).cwd);
        } catch (error) {
          refuseConnection(`could not write the coordinator instructions in the runner: ${(error as Error).message}`);
          return;
        }
      }
      // ONE read-only probe: the newest transcript in the card's worktree. It answers two things —
      // which session the driver must RESUME (the card's one conversation, whichever mode wrote it
      // last: the TUI or a previous driver), and what the TUI-era of that conversation looked like,
      // so flipping the beta toggle never makes the conversation vanish from the screen.
      // The mirror's floor is taken BEFORE the probe reads the transcript: a line written while the
      // probe runs is either in the replay (then its id is pre-seeded below) or newer than this
      // instant — never in the gap between the two.
      const mirrorCutoffAt = Date.now();
      let latestSessionId: string | null = null;
      let tuiJsonl = "";
      // Hoisted out of the probe: the manager needs it too — it is the root under which the harness
      // writes a workflow's journal (the fleet panel's only source, see services/sdk/workflow.ts).
      const transcriptDir = transcriptDirFor(project, card, registry.effectiveAccountSlug(card, project));
      try {
        const { stdout } = await hostExecutor().runScript(
          buildLatestTranscriptScript(config.runner.container, transcriptDir),
          { timeoutMs: 15_000 },
        );
        ({ sessionId: latestSessionId, jsonl: tuiJsonl } = parseLatestTranscript(stdout));
      } catch (err) {
        logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "could not read the card transcript for the sdk chat");
      }

      // REPLAY FIRST: the conversation so far, before the driver says a word. The `--resume` id
      // preserves the conversation for the model; this preserves it for the SCREEN — without it a
      // remount (tab switch, reopened card, reload) started visually empty and the whole
      // conversation "sumia" even though it was delivered (the production bug). The history log and
      // the transcript are MERGED into one timeline (see mergeTranscriptReplay): the TUI era, the
      // SDK era, and the terminal conversations the log never saw — deduped, never drawn twice.
      const replayedIds: string[] = [];
      let replayed: object[] = [];
      try {
        // TUI-era user lines carry no sender; the provenance log (best-effort text+time match, see
        // services/chat/provenance.ts) restores who really typed them. SDK-era events need nothing:
        // their `from` is on the ndjson line itself.
        const [sdkHistory] = await Promise.all([readHistory(card.id), primeProvenance(card.id).catch(() => undefined)]);
        const replay = mergeTranscriptReplay(tuiJsonl, sdkHistory).map((past) => {
          if (past.type !== "user" || past.from || !past.tid) return past;
          const from = matchOrigin(card.id, past.text, past.at ?? 0);
          return from ? { ...past, from } : past;
        });
        replayed = replay;
        for (const past of replay) {
          if (past.tid) replayedIds.push(past.tid);
          try { socket.send(JSON.stringify(past)); } catch { /* socket going away */ }
        }
      } catch (err) {
        logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "could not replay sdk chat history");
      }
      // WHO is typing on this socket — stamped on their messages so OTHER readers of this card see
      // the name (their own render unlabelled: the front compares it). The gate resolved them.
      const wsOrigin = originOfUser(author!);
      // The last reads of the setup happen HERE, before anything is acquired: the spawn command and the
      // context meter remembered on disk (both used only when the card has no live driver), and the "/"
      // menu remembered on disk (see below).
      const resumeSessionId = resumeTargetFor(card, latestSessionId);
      const [command, rememberedCatalog, rememberedContext, cardStillOnBoard] = await Promise.all([
        sdkDriverCommand(project, { ...card, resumeSessionId }),
        readCardCatalog(card.id),
        readLastContext(card.id),
        registry.getCard(card.id),
      ]);
      if (!purgeMarkService.isLiveCard(cardStillOnBoard)) {
        refuseConnection("this card no longer exists");
        return;
      }
      // THE TAB MAY BE GONE BY NOW. Everything above awaited for seconds with no `close` listener,
      // so a socket closed in that window already fired its `close` — nobody will ever hear it
      // again. Acquiring past this point (the external bus, a mirror ref, a driver, a slot in
      // `session.sockets`) would leak all of it for good: the idle stop never arms, the card reads
      // "in use" forever and the follow `docker exec` never ends. From here to `attachSocket`
      // there is no await, so this one check covers every acquisition below.
      if (socket.readyState !== WebSocket.OPEN) {
        logger.debug({ card: card.worktreeSlug }, "sdk chat closed during setup — nothing attached");
        stopHearing();
        return;
      }
      // Every event the transcript MIRROR lifts from the terminal lands in the history log, not on
      // the driver's stdout. Forward them live so the conversation is visible as it happens,
      // whichever screen it happens on. (The driver's own events reach this socket through the
      // manager's broadcast.)
      const offExternal = onExternalMessage(card.id, (event) => {
        try { socket.send(JSON.stringify(event)); } catch { /* socket going away */ }
      });
      socket.on("close", offExternal);
      // The MIRROR: while this chat is connected, the card's transcript is followed and whatever
      // the TERMINAL says (a person typing at the TUI, its answers) shows up here — the bug this
      // closes is the conversation that moved to the Terminal tab and never reached the native
      // chat. Refcounted per card; the last close stops the follow.
      let releaseMirror: (() => void) | null = null;
      let socketClosed = false;
      void acquireTranscriptMirror(card.id, { cutoffAt: mirrorCutoffAt, seenIds: replayedIds }).then((releaseIt) => {
        if (socketClosed) releaseIt();
        else releaseMirror = releaseIt;
      });
      socket.on("close", () => {
        socketClosed = true;
        releaseMirror?.();
        releaseMirror = null;
      });
      // The card's ONE driver: reuse it live (mid-turn included — the reconnect after the reload),
      // or spawn it resuming the newest transcript. History persistence, resume-id persistence and
      // the mirror's dedupe keys all live in the manager — the side that survives this socket.
      const session = ensureDriverSession({
        cardId: card.id, label: card.worktreeSlug, transcriptDir, command, resumeSessionId, rememberedContext,
        allowBuiltinCodeReview: registry.cardRegistry.isAnalysisOrReviewerCard(card),
      });
      // THE "/" MENU BEFORE THE DRIVER SPEAKS. `attachSocket` only resends the catalog if the session already
      // has it — and a newborn driver has not announced anything yet, so the first "/" opened empty and the
      // person had to delete it and try again (production, 2026-09-28). The card's last known list holds for
      // this instant; the driver's announcement, right after, updates it.
      if (!session.catalog && rememberedCatalog) {
        try { socket.send(JSON.stringify(rememberedCatalog)); } catch { /* going away */ }
      }
      /**
       * AUTHORSHIP FOLLOWS THE LATEST MESSAGE, not whoever opened the card. With two people on the same card
       * at the same time, stamping on connect made the commit go out under the name of whoever connected
       * last — whoever sent the request is the one in charge. Only a message counts (`authorsTheTurn`):
       * answering a permission or interrupting does not transfer authorship.
       *
       * The message of whoever TAKES OVER the card waits for that person's identity to land on the runner
       * before reaching the agent (`beforeTurn`) — otherwise the request's first commit would go out as the
       * previous author. The same person again (the common case) waits for nothing: `isCardActor` is synchronous.
       */
      const beforeTurn = (raw: string): Promise<void> | undefined =>
        author && authorsTheTurn(raw) && !isCardActor(author, card.id) ? recordCardActor(author, card.id) : undefined;
      const feed = attachSocket(session, socket, wsOrigin, { beforeTurn, typistUserId: author?.id });
      const stopFailureNotices = streamCardFailureNotices(card.id, author?.role === "owner", (frame) => {
        try {
          socket.send(JSON.stringify(frame));
        } catch {
          return;
        }
      });
      socket.on("close", stopFailureNotices);
      // Attached: from now on the relay reaches this socket itself. What it missed in between goes
      // out now, in order, minus what the replay already drew.
      stopHearing();
      for (const missed of missedDuringSetup(heardDuringSetup, replayed)) {
        try { socket.send(JSON.stringify(missed)); } catch { /* going away */ }
      }
      // Setup is done: hand the frames buffered during it to the SAME funnel the live listener
      // uses — user messages become normal user turns (queued by the driver until it is ready).
      socket.off("message", bufferFrame);
      for (const { raw, receivedAt } of pendingFrames) {
        // A "digitando" from before the attach is stale by now: dropped on purpose (the front
        // renews it every few seconds while the person keeps typing).
        if (parseTypingFrame(raw) !== null) continue;
        feed(raw, receivedAt);
      }
      logger.info({ card: card.worktreeSlug, reattached: driverAlive, buffered: pendingFrames.length }, "sdk chat attached");
    },
  );
}
