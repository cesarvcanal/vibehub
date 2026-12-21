import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireSession, requireOwner, requestUser, tokenMatches } from "../auth/session.js";
import { creatorAccountSlug, usersOnClaudeAccount } from "../auth/userGit.js";
import { findUser } from "../auth/users.js";
import { canAccessProject, canWorkOnProject, cardLevel, requireCardAccess, requireCardWork, visibleCards, visibleProjects } from "../auth/access.js";
import { definitionRequestService } from "../services/central/definitionRequest.service.js";
import * as registry from "../services/board/registry.js";
import {
  applySessionChange, pauseCard, prepareCard, resumeCard,
} from "../services/board/workspace.js";
import { reportCardStatus } from "../services/board/status.js";
import { purgeRemovedCards } from "../services/board/purge.js";
import { runnerToken } from "../runtime/runner.js";
import { listReviewsFollowedBy } from "../services/review/store.js";
import {
  mergeGateSelfHealing, pendingQuestions, readDistinctHubCardId, readReviewSide, type MergeGate, type Review, type ReviewSide,
} from "../services/review/model.js";
import { logger } from "../utils/logger.js";
import { isBusy } from "../services/maestro/maestro.js";
import { isAnalysisMerging } from "../services/review/analysisMerge.js";
import { NOT_FOUND, sendError } from "./httpError.js";
import { cancelCardWait, fireCardWait } from "../services/waits/waits.js";
import type { PublicUser } from "../auth/users.js";

/**
 * BOARD — projects, cards, accounts, and the public status callback the runner's Claude hooks fire.
 *
 * Session lifecycle routes (open/pause/restart/upload/browser) live in `routes/session.ts` and the
 * agent's own configuration (tokens, MCP servers, brain) in `routes/agent.ts`; this file is the
 * board's data surface.
 */

/**
 * The PR review summary a board card carries: what the sidebar's "↳ PR #N · estado" line reads.
 * `pendingQuestions` (only when there is one) counts the doubts no human decided yet — the line reads
 * "aguardando decisão" instead of the orange "rodada N/3" that means the AIs are on it.
 */
type ReviewSummary = Pick<Review, "id" | "prNumber" | "phase" | "round"> & {
  side?: ReviewSide;
  pendingQuestions?: number;
  authorWorking?: boolean;
  /**
   * Ready, but the merge gate on the approved commit is still running, failed and the author's AI is fixing
   * it (`fixing`: runs again on its own) or failed and waits for a person; or the PR conflicts with its base
   * while the author's AI brings it in (`conflict`) or past the orders it gets (`conflictFailed`): the line does
   * not say "pronto pra merge".
   */
  mergeGateState?: "running" | "fixing" | "failed" | "conflict" | "conflictFailed" | "noVerifyScript";
};
/**
 * `review` = the most recent; `reviews` = the most recent of EACH PR (only with more than one PR
 * reviewed), the one line per PR of a card that attached several.
 */
type BoardCard = registry.Card & {
  review?: ReviewSummary; reviews?: ReviewSummary[]; analysisMerging?: true; waitTargetTitle?: string; hasDefinitionDraft?: true;
};

/**
 * Each card with the summary of its most recent review that was not cancelled (a merged one stays:
 * the line reads "mergeado") — the reviews it FOLLOWS: its own as the author and those of the PRs it
 * attached. ONE read of the review store for the whole batch, never one per card — and the same rule
 * for a listing and for a single card (`GET /api/cards/:id`), so a deep link does not show "sem
 * revisão" for a PR the list already shows under review.
 */
async function withReviewSummary(cards: registry.Card[]): Promise<BoardCard[]> {
  // card → PR → its most recent review that was not cancelled.
  const latest = new Map<string, Map<number, Review>>();
  const keep = (cardId: string, r: Review) => {
    const perPr = latest.get(cardId) ?? new Map<number, Review>();
    const seen = perPr.get(r.prNumber);
    if (!seen || r.createdAt >= seen.createdAt) perPr.set(r.prNumber, r);
    latest.set(cardId, perPr);
  };
  for (const r of await listReviewsFollowedBy(cards.map((c) => c.id))) {
    if (r.phase === "cancelled") continue;
    keep(r.cardId, r);
    const hubCardId = readDistinctHubCardId(r);
    if (hubCardId) keep(hubCardId, r);
  }
  return cards.map((card) => withAnalysisMerging(card)).map((c) => {
    const perPr = [...(latest.get(c.id)?.values() ?? [])].sort((a, b) => b.createdAt - a.createdAt);
    if (perPr.length === 0) return c;
    const summaries = perPr.map((r) => {
      const waiting = pendingQuestions(r.findings).length;
      const review: ReviewSummary = { id: r.id, prNumber: r.prNumber, phase: r.phase, round: r.round };
      const side = readReviewSide(r, c.id);
      if (side) review.side = side;
      if (waiting > 0) review.pendingQuestions = waiting;
      // Ready, with the author's AI in a turn (hooks or native chat): the line says "IA trabalhando". Only when
      // the author is THIS card; an attached PR's is another one, and the line reads that live.
      if (r.phase === "ready" && r.cardId === c.id && isBusy(c)) review.authorWorking = true;
      const gate = r.mergeGate?.sha === r.reviewedSha ? r.mergeGate : undefined;
      if (r.phase === "ready" && gate?.state === "running") review.mergeGateState = "running";
      if (r.phase === "ready" && gate?.state === "failed") review.mergeGateState = failedMergeGateState(gate);
      return review;
    });
    return { ...c, review: summaries[0], ...(summaries.length > 1 ? { reviews: summaries } : {}) };
  });
}

function withAnalysisMerging(card: registry.Card): BoardCard {
  return isAnalysisMerging(card.id) ? { ...card, analysisMerging: true } : card;
}

async function withWaitTargetTitles(user: PublicUser | null, cards: BoardCard[]): Promise<BoardCard[]> {
  const targetIds = new Set(cards.flatMap((card) => (card.waitingFor ? [card.waitingFor.cardId] : [])));
  if (targetIds.size === 0) return cards;
  const targets = (await registry.listAllCards()).filter((card) => targetIds.has(card.id));
  const titleById = new Map((await visibleCards(user, targets)).map((card) => [card.id, card.title]));
  return cards.map((card) => {
    const waitTargetTitle = card.waitingFor && titleById.get(card.waitingFor.cardId);
    return waitTargetTitle ? { ...card, waitTargetTitle } : card;
  });
}

/**
 * A card listing as the board shows it. REVIEWER cards (`reviewOf`) are left out — a review shows up
 * as a line under the author's card, not as a card of its own.
 */
async function boardCards(user: PublicUser | null, cards: registry.Card[]): Promise<BoardCard[]> {
  const listedCards = cards.filter((card) => !card.reviewOf && !registry.cardRegistry.isCentralCard(card));
  return await withDefinitionDraftMark(user, await withWaitTargetTitles(user, await withReviewSummary(listedCards)));
}

async function withDefinitionDraftMark(user: PublicUser | null, cards: BoardCard[]): Promise<BoardCard[]> {
  const cardIdsWithDraft = new Set(await definitionRequestService.listCardIdsWithDraft());
  const listedWithDraft = cards.filter((card) => cardIdsWithDraft.has(card.id));
  if (listedWithDraft.length === 0) return cards;
  const levels = await Promise.all(listedWithDraft.map((card) => cardLevel(user, card.id)));
  const markedCardIds = new Set(listedWithDraft.filter((_card, position) => levels[position] === "work").map((card) => card.id));
  return cards.map((card) => (markedCardIds.has(card.id) ? { ...card, hasDefinitionDraft: true } : card));
}

/**
 * What a MEMBER with a `work` share may change through PATCH /api/cards/:id — exactly what the card
 * screen offers them: rename, move, pick the model and its intelligence. The other fields decide what the INSTALL runs
 * and where it pushes — the Claude account (accounts are the owner's), the branch and its base, an
 * imported session, the native-chat opt-in — and a share hands over a piece of work, not that.
 */
const MEMBER_CARD_FIELDS: ReadonlySet<string> = new Set<keyof registry.UpdateCardInput>([
  "title", "column", "position", "model", "effort",
]);

/** The fields of a card patch a member may not send (empty = the patch is theirs to make). PURE. */
function fieldsRefusedToMember(patch: registry.UpdateCardInput): string[] {
  return Object.keys(patch).filter((key) => !MEMBER_CARD_FIELDS.has(key));
}

function failedMergeGateState(gate: MergeGate): "fixing" | "failed" | "conflict" | "conflictFailed" | "noVerifyScript" {
  if (gate.noVerifyScript) return "noVerifyScript";
  if (gate.conflict) return gate.exhausted ? "conflictFailed" : "conflict";
  return mergeGateSelfHealing(gate) ? "fixing" : "failed";
}

export async function boardRoutes(app: FastifyInstance): Promise<void> {
  /* ---------------------------------------------------------------- projects */

  app.get("/api/projects", { preHandler: requireSession }, async (req, reply) => {
    const projects = await visibleProjects(await requestUser(req), await registry.listProjects());
    return await reply.send({ projects });
  });

  app.post<{ Body: registry.CreateProjectInput }>("/api/projects", { preHandler: requireOwner }, async (req, reply) => {
    try {
      return await reply.send({ project: await registry.createProject(req.body ?? ({} as registry.CreateProjectInput)) });
    } catch (err) {
      return await sendError(reply, err);
    }
  });

  app.patch<{ Params: { id: string }; Body: registry.UpdateProjectInput }>(
    "/api/projects/:id", { preHandler: requireOwner },
    async (req, reply) => {
      try {
        return await reply.send({ project: await registry.updateProject(req.params.id, req.body ?? {}) });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: { position?: number } }>(
    "/api/projects/:id/order", { preHandler: requireOwner },
    async (req, reply) => {
      const position = Number(req.body?.position);
      if (!Number.isInteger(position) || position < 0) {
        return await reply.code(400).send({ error: "position must be a non-negative integer" });
      }
      try {
        return await reply.send({ projects: await registry.reorderProject(req.params.id, position) });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  /**
   * Deleting a project cascades to its cards — and to EVERYTHING those cards own.
   *
   * The cascade used to stop at `board.json`: the cards vanished from the board and their sessions,
   * worktrees, conversations, uploads and browsers stayed in the runner (the response handed the
   * removed cards back "so the session layer could tear them down", and nothing ever did). Deleting
   * the project was therefore the way AROUND the card purge. It now runs the same purge per card.
   *
   * Fire-and-forget on purpose: each card is a handful of docker execs, and a project with thirty
   * of them must not hold an HTTP request open for minutes. The cards are already off the board
   * (same mutation as the project), so nothing can write into them while the purge runs; what fails
   * is logged and collected by the orphan sweep.
   */
  app.delete<{ Params: { id: string } }>("/api/projects/:id", { preHandler: requireOwner }, async (req, reply) => {
    try {
      const by = (await requestUser(req))?.username;
      const removed = await registry.removeProject(req.params.id);
      logger.info({ audit: true, action: "project.remove", project: removed.project.id, cards: removed.cards.length },
        "project removed");
      if (removed.cards.length > 0) {
        void purgeRemovedCards(removed.cards, removed.project, by).then((reports) => {
          const incomplete = reports.filter((r) => r.incomplete.length > 0);
          logger.info(
            { audit: true, action: "project.remove.purged", project: removed.project.id,
              cards: reports.length, incomplete: incomplete.length },
            "cards of the deleted project purged",
          );
        });
      }
      return await reply.send({ ok: true, cards: removed.cards });
    } catch (err) {
      return await sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/cards", { preHandler: requireSession }, async (req, reply) => {
    const user = await requestUser(req);
    const cards = await visibleCards(user, await registry.listCards(req.params.id));
    return await reply.send({ cards: await boardCards(user, cards) });
  });

  /* ------------------------------------------------------------------- cards */

  app.get("/api/cards", { preHandler: requireSession }, async (req, reply) => {
    const user = await requestUser(req);
    const cards = await visibleCards(user, await registry.listAllCards());
    return await reply.send({ cards: await boardCards(user, cards) });
  });

  app.post<{ Body: registry.CreateCardInput & registry.UpdateCardInput }>(
    "/api/cards", { preHandler: requireSession },
    async (req, reply) => {
      const { projectId, title, ...patch } = req.body ?? ({} as registry.CreateCardInput & registry.UpdateCardInput);
      const creator = await requestUser(req);
      if (!creator || !(await canAccessProject(creator, projectId))) return await reply.code(404).send({ error: "project not found" });
      if (!(await canWorkOnProject(creator, projectId))) {
        return await reply.code(403).send({ error: "this project is not shared with you to work on" });
      }
      const fieldsRefusedToCreator = creator.role === "owner" ? [] : fieldsRefusedToMember(patch);
      if (fieldsRefusedToCreator.length > 0) {
        return await reply.code(403).send({ error: `only the owner can change: ${fieldsRefusedToCreator.join(", ")}` });
      }
      try {
        // Optional fields (account, model, branch, imported session) are checked by the same
        // validation an edit uses, inside the creation itself: a refused one creates nothing.
        // No account picked = the CREATOR's, so a card does not land on somebody else's profile.
        if (patch.accountSlug === undefined) {
          const mine = await creatorAccountSlug(creator.id);
          if (mine) patch.accountSlug = mine;
        }
        const created = await registry.createCard({ projectId, title }, patch, { ownerUserId: creator.id });
        // PRE-PROVISIONING, in the background and AFTER the patch (the account, the model and the
        // branch are what the script is built from): the clone, the worktree and the tmux session
        // start being built the moment the card exists, while the user is still reading the board.
        // Without it the whole cost — a full `git clone` on a project's first card — is paid inside
        // the /open the click fires, which is a request that can sit there for minutes with nothing
        // on screen but "preparing".
        //
        // Fire-and-forget ON PURPOSE: creating a card must answer immediately and must never fail
        // because the runner is down. Whatever it does not finish, the open redoes (same idempotent
        // script, same lock — the click QUEUES behind this instead of racing it).
        void prepareCard(created.id, "card.create").catch((err: unknown) => {
          logger.warn(
            { card: created.worktreeSlug, detail: (err as Error).message },
            "pre-provisioning of the new card failed (best-effort) — the first open will do it",
          );
        });
        return await reply.send({ card: created });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>("/api/cards/:id", { preHandler: requireCardAccess }, async (req, reply) => {
    const card = await registry.getCard(req.params.id);
    if (!card) return await reply.code(404).send({ error: "card not found" });
    // Not through `boardCards`: a reviewer card is still reachable by its id (the panel opens its session).
    const [boardCard] = await withWaitTargetTitles(await requestUser(req), await withReviewSummary([card]));
    return await reply.send({ card: boardCard });
  });

  app.delete<{ Params: { id: string } }>("/api/cards/:id/wait", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      await cancelCardWait(req.params.id);
      return await reply.send({ ok: true });
    } catch (err) {
      return await sendError(reply, err, { rules: [NOT_FOUND, [/no wait/, 404]] });
    }
  });

  app.post<{ Params: { id: string } }>("/api/cards/:id/account-return", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      const { before, after } = await registry.returnCardAccount(req.params.id);
      const by = (await requestUser(req))?.username;
      const session = await applySessionChange(before, after, by);
      logger.info(
        { audit: true, action: "card.account.return", card: after.worktreeSlug, from: before.accountSlug ?? null, to: after.accountSlug ?? null, by },
        "card returned to the account it had before the automatic backup switch",
      );
      return await reply.send({ card: after, session });
    } catch (err) {
      return await sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/api/cards/:id/wait/fire", { preHandler: requireCardWork }, async (req, reply) => {
    try {
      const fired = await fireCardWait(req.params.id);
      if (fired === "not_ready") {
        return await reply.code(409).send({ error: "the wait is not ready: the awaited card has not finished, or this card is paused" });
      }
      if (fired === "in_progress") return await reply.code(409).send({ error: "this card is being woken right now" });
      return await reply.send({ fired: true });
    } catch (err) {
      return await sendError(reply, err, { rules: [NOT_FOUND], fallback: 502 });
    }
  });

  /**
   * Editing a card — including the DRAG between columns, which is the only way most moves happen.
   *
   * A column is not just a label: `paused` means "this card is not running". So moving INTO it
   * really pauses (and, when the runner says the session is not working, kills it right there), and
   * moving a paused card back into a live column really resumes it. Without that, dragging a card
   * to Paused only repainted it while its Claude went on burning the plan, and dragging it back left
   * a card that looked alive with no session behind it.
   */
  app.patch<{ Params: { id: string }; Body: registry.UpdateCardInput }>(
    "/api/cards/:id", { preHandler: requireCardWork },
    async (req, reply) => {
      // requireCardWork answered "may touch this card"; WHICH fields is a second question, and the
      // whole patch is refused (nothing applied) when it reaches past what a share hands over.
      if ((await requestUser(req))?.role !== "owner") {
        const refused = fieldsRefusedToMember(req.body ?? {});
        if (refused.length > 0) {
          return await reply.code(403).send({ error: `only the owner can change: ${refused.join(", ")}` });
        }
      }
      // SNAPSHOT before the write. `getCard` hands back the LIVE cached record and `updateCard`
      // mutates that very object, so a "before" that is not copied is really the "after": both
      // things that compare the two — which column the card came from, and whether the model or the
      // account changed — would always answer "nothing moved".
      const live = await registry.getCard(req.params.id);
      const before = live ? { ...live } : undefined;
      const move = before ? registry.cardMoveEffect(before, req.body ?? {}) : "none";
      try {
        const card = await registry.updateCard(req.params.id, req.body ?? {});
        // The model and the account only reach Claude when the process starts, so a switch has to be
        // carried into the live session (applySessionChange) instead of just being recorded.
        // `session` tells the screen which of the two happened.
        const session = await applySessionChange(before, card);
        if (move === "pause") {
          // The pause decides for itself whether it takes effect now or waits for Claude to finish;
          // either way the card comes back with the truth in it.
          return await reply.send({ card: await pauseCard(card.id, "drag to Paused"), session });
        }
        if (move === "resume") {
          // Recreating the session takes a round trip to the runner. The move itself already
          // happened, so answer now and let the poll pick the session up — a drag must never sit
          // there waiting on Docker.
          void resumeCard(card.id, "drag out of Paused").catch((err: unknown) => {
            logger.warn(
              { card: card.worktreeSlug, detail: (err as Error).message },
              "could not resume the card dragged out of Paused (opening it will do it)",
            );
          });
        }
        return await reply.send({ card, session });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  /* ---------------------------------------------------------------- accounts */

  app.get("/api/accounts", { preHandler: requireOwner }, async (_req, reply) => {
    const [accounts, config] = await Promise.all([registry.listAccounts(), registry.getConfig()]);
    return await reply.send({ accounts, defaultLabel: config.defaultAccountLabel ?? null, defaultBackup: config.defaultAccountBackup ?? null });
  });

  app.put<{ Params: { slug: string }; Body: { backupAccountSlug?: string | null } }>(
    "/api/accounts/:slug/backup",
    { preHandler: requireOwner },
    async (req, reply) => {
      try {
        const backupAccountSlug = req.body?.backupAccountSlug;
        if (backupAccountSlug !== null && typeof backupAccountSlug !== "string") {
          throw new Error("backupAccountSlug must be an account slug or null");
        }
        return await reply.send(await registry.setAccountBackup(req.params.slug, backupAccountSlug));
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  app.post<{ Body: { name?: string } }>("/api/accounts", { preHandler: requireOwner }, async (req, reply) => {
    try {
      return await reply.send({ account: await registry.createAccount({ name: req.body?.name ?? "" }) });
    } catch (err) {
      return await sendError(reply, err);
    }
  });

  app.patch<{ Params: { slug: string }; Body: { name?: string } }>(
    "/api/accounts/:slug",
    { preHandler: requireOwner },
    async (req, reply) => {
      try {
        return await reply.send({ account: await registry.renameAccount(req.params.slug, req.body?.name ?? "") });
      } catch (err) {
        return await sendError(reply, err);
      }
    },
  );

  app.delete<{ Params: { slug: string } }>("/api/accounts/:slug", { preHandler: requireOwner }, async (req, reply) => {
    try {
      // A person tied to the account would have their next card born on a profile that is gone.
      const holders = await usersOnClaudeAccount(req.params.slug);
      if (holders.length > 0) {
        const names = (await Promise.all(holders.map((id) => findUser(id)))).map((u, i) => u?.username ?? holders[i]);
        throw new Error(`account '${req.params.slug}' is the Claude account of ${names.join(", ")} — unassign it first`);
      }
      return await reply.send({ account: await registry.removeAccount(req.params.slug) });
    } catch (err) {
      return await sendError(reply, err);
    }
  });

  /* ---------------------------------------------------------- status callback */

  const CARD_REOPENED_NOTICE =
    "[vibehub] Este card estava em Concluído e foi reaberto: agora ele está em Trabalhando. " +
    "Não diga que ele está concluído. Se esta mensagem pede para concluir, chame vibehub_move_cards " +
    "com column 'done' no fim deste turno e confira com vibehub_list_terminals.";

  /**
   * PUBLIC — the runner's Claude Code hooks POST here on every prompt, stop and permission request.
   * It is authenticated by the service token planted in the runner, not by a session, because the
   * caller is a curl inside a container with no cookie jar.
   *
   * It always answers 200 to a well-authenticated call, even for an unknown card: a hook is fire-
   * and-forget with a 3s timeout, and making it retry or log errors would only add noise inside the
   * agent's terminal.
   */
  app.post<{ Body: { card?: string; status?: string } }>("/api/runner/status", async (req: FastifyRequest, reply) => {
    const provided = req.headers["x-vibehub-token"];
    const expected = await runnerToken();
    if (!tokenMatches(typeof provided === "string" ? provided : undefined, expected)) {
      return await reply.code(401).send({ error: "invalid token" });
    }
    const body = (req.body ?? {}) as { card?: string; status?: string };
    const status = body.status;
    if (status !== "working" && status !== "waiting") {
      return await reply.code(400).send({ error: "status must be 'working' or 'waiting'" });
    }
    const cardId = String(body.card ?? "");
    const card = await reportCardStatus(cardId, status);
    // The UserPromptSubmit hook asks for text: what it prints goes into the agent's context. A card
    // that was reopened out of `done` (by this report or by the native-chat driver just before it)
    // tells its agent once, from the board — not from the memory of a `vibehub_move_cards` turns ago.
    if (req.headers.accept === "text/plain") {
      if (status === "working") await registry.cardRegistry.saveUserMessage(cardId);
      return await reply.type("text/plain").send((await registry.takeReopenedNotice(cardId)) ? CARD_REOPENED_NOTICE : "");
    }
    return await reply.send({ ok: true, applied: Boolean(card) });
  });
}
