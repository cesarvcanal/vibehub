import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PublicUser } from "../auth/users.js";
import { CLAUDE_EFFORTS, CLAUDE_MODELS, hasLiveSession, updateCard, type Card } from "../services/board/registry.js";
import { applySessionChange, hibernateCard, pauseCard, restartCard } from "../services/board/workspace.js";
import { requireCardLevel } from "../services/maestro/asUser.js";
import { terminalSituation } from "../services/maestro/maestro.js";
import { withNews } from "./externalTools.js";
import { ok, fail } from "./toolResult.js";

const CHANGES_THE_CARD_ONLY = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const INTERRUPTS_THE_CARD = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
const CARD_ID = z.string().describe("id of the card (from vibehub_list_terminals)");

function describeCard(card: Card) {
  return {
    cardId: card.id, title: card.title, column: card.column, situation: terminalSituation(card), liveSession: hasLiveSession(card),
    model: card.model ?? null, effort: card.effort ?? null,
  };
}

export function registerCardLifecycleTools(server: McpServer, user: PublicUser): void {
  server.registerTool(
    "vibehub_update_card",
    {
      description:
        "Rename a card or pin the Claude model and reasoning level it runs on — the same edit the card's screen offers. " +
        "Pass only what changes: `title`, `model` (null = back to the account's default) and `effort` (null = back to the " +
        "account's own level). Returns the card as it stands (`cardId`, `title`, `column`, `situation`, `liveSession`, `model`, " +
        "`effort`) and `session`, what the change did to a running session: none (nothing running, or only the title " +
        "changed), live (applied in place), restarted (the session was ended and comes back on the new model, same " +
        "conversation) or pending (the card is working: it restarts onto it once its turn ends). The Claude account, the " +
        "branch and the base are not changed from here. A card shared with you read-only is refused.",
      inputSchema: z.strictObject({
        cardId: CARD_ID,
        title: z.string().min(1).max(200).optional().describe("new title, as it should read on the board"),
        model: z.enum(CLAUDE_MODELS).nullable().optional().describe("Claude model to pin; null clears the pin"),
        effort: z.enum(CLAUDE_EFFORTS).nullable().optional().describe("reasoning level to pin; null clears the pin"),
      }),
      annotations: CHANGES_THE_CARD_ONLY,
    },
    async ({ cardId, ...patch }) => {
      try {
        if (Object.keys(patch).length === 0) throw new Error("nothing to change — pass title, model or effort");
        const cardBeforeChange = { ...(await requireCardLevel(user, cardId, "work")) };
        const card = await updateCard(cardId, patch);
        const session = await applySessionChange(cardBeforeChange, card, user.id);
        return await withNews(user, ok({ ...describeCard(card), session }));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );

  server.registerTool(
    "vibehub_pause_card",
    {
      description:
        "Pause a card: it moves to the Paused column and stops running, so it spends nothing until someone resumes it. An " +
        "idle card pauses right away (`paused: true`, its session ends, the conversation is kept). A card in the middle of a " +
        "turn is never interrupted: it moves to Paused and its session ends by itself when the turn finishes (`paused: false`, " +
        "`pendingPause: true`). A card never opened has nothing to pause and is refused; pausing a paused card changes " +
        "nothing. A paused card refuses messages: resume it with vibehub_open_card. Returns `cardId`, `title`, `column`, " +
        "`situation`, `liveSession`, `model`, `effort`, `paused` and `pendingPause`.",
      inputSchema: z.strictObject({ cardId: CARD_ID }),
      annotations: CHANGES_THE_CARD_ONLY,
    },
    async ({ cardId }) => {
      try {
        await requireCardLevel(user, cardId, "work");
        const card = await pauseCard(cardId, user.id);
        return await withNews(user, ok({ ...describeCard(card), paused: !!card.pausedAt, pendingPause: !card.pausedAt }));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );

  server.registerTool(
    "vibehub_hibernate_card",
    {
      description:
        "Put an idle card to sleep without moving it on the board: its session ends (it stops costing a process) and the " +
        "card stays in the column where it is, with its conversation kept. Unlike a pause, a hibernated card wakes by itself " +
        "on the next message (vibehub_send_to_terminal) or vibehub_open_card. A card with nothing to hibernate — never " +
        "opened, already asleep or paused, or working on a turn — is left as it is: `hibernated: false`. Returns `cardId`, " +
        "`title`, `column`, `situation`, `liveSession`, `model`, `effort` and `hibernated`.",
      inputSchema: z.strictObject({ cardId: CARD_ID }),
      annotations: CHANGES_THE_CARD_ONLY,
    },
    async ({ cardId }) => {
      try {
        const cardAsItWas = await requireCardLevel(user, cardId, "work");
        const hibernated = await hibernateCard(cardId, user.id);
        return await withNews(user, ok({ ...describeCard(hibernated ?? cardAsItWas), hibernated: hibernated !== undefined }));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );

  server.registerTool(
    "vibehub_restart_card",
    {
      description:
        "Restart a card's session: the running Claude process is ended and the next open or message starts it again in the " +
        "SAME conversation — what makes a card re-read its model, its MCP servers and its instructions, or unsticks a session " +
        "that stopped answering. It ends the session even in the middle of a turn, and that turn is lost: check `situation` " +
        "first (vibehub_list_terminals) and ask the user before restarting a card that is working. The column and the " +
        "conversation are not touched. Returns `cardId`, `title`, `column`, `situation`, `liveSession`, `model`, `effort` and " +
        "`restarted`.",
      inputSchema: z.strictObject({ cardId: CARD_ID }),
      annotations: INTERRUPTS_THE_CARD,
    },
    async ({ cardId }) => {
      try {
        await requireCardLevel(user, cardId, "work");
        return await withNews(user, ok({ ...describeCard(await restartCard(cardId, user.id)), restarted: true }));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );
}
