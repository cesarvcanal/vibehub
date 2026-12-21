import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cardRegistry, getCard, type Card } from "../services/board/registry.js";
import { centralPanelService } from "../services/central/centralPanel.service.js";
import {
  PENDENCY_BLOCKS_MAX, PENDENCY_OPTION_MAX, PENDENCY_OPTIONS_MAX, PENDENCY_OPTIONS_MIN, PENDENCY_QUESTION_MAX,
  TASK_NOTE_MAX, TASK_STATES, TASK_TITLE_MAX,
} from "../services/central/centralPanel.types.js";
import { ok, fail } from "./toolResult.js";

const ownCentralId = z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this conversation, which must be the project central");
const taskState = z.enum(TASK_STATES).describe(
  "queued = registered, nobody on it yet; working = being done; waiting_owner = stopped until the person answers or decides; " +
  "ready_for_review = done and waiting for the person to check; delivered = finished and accepted; cancelled = given up",
);
const taskTitle = z.string().trim().min(1).max(TASK_TITLE_MAX).describe("what the task is, in the person's words — one short line");
const taskNote = z.string().trim().max(TASK_NOTE_MAX).describe("one short line on where it stands (\"running the tests\", \"waits for your approval\")");
const workCard = z.string().describe("id of the work card of this project that executes the task, when one already does");
const LINE_BREAK_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const singleLine = (maxLength: number) => z.string().trim().min(1).max(maxLength)
  .refine((text) => !LINE_BREAK_OR_CONTROL.test(text), "must be a single line of plain text, with no line break, tab or control character");
const RECOMMENDED_MARK = /\((recommended|recomendad[oa])\)/i;
const pendencyOption = singleLine(PENDENCY_OPTION_MAX)
  .refine((option) => !RECOMMENDED_MARK.test(option), "an option must not carry the recommended mark in its text: set recommendFirstOption instead");
const pendencyOptions = z.array(pendencyOption)
  .min(PENDENCY_OPTIONS_MIN).max(PENDENCY_OPTIONS_MAX)
  .refine((options) => new Set(options).size === options.length, "options must be different from each other")
  .describe(
    `${PENDENCY_OPTIONS_MIN} to ${PENDENCY_OPTIONS_MAX} short answers the person picks with one click, the recommended one first and ` +
    "marked \"(recommended)\". Omit only when the answer cannot be a choice: the person then types it",
  );

async function requireCentral(cardId: string): Promise<Card> {
  const card = await getCard(cardId);
  if (!card || !cardRegistry.isCentralCard(card)) throw new Error("only the project central has a panel of pendencies and tasks");
  return card;
}

export function registerCentralPanelTools(server: McpServer, { changesAllowed }: { changesAllowed: boolean }): void {
  server.registerTool(
    "vibehub_central_panel_read",
    {
      description:
        "PROJECT CENTRAL ONLY. Read the panel the person sees beside this conversation: every pendency (a decision waiting on " +
        "the person, with its answer once given) and every task, with their ids and states. Call it before registering, so " +
        "nothing is registered twice, and whenever you lost track of an id.",
      inputSchema: { card: ownCentralId },
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      try {
        return ok(await centralPanelService.readPanel((await requireCentral(input.card)).id));
      } catch (error) {
        return fail(error);
      }
    },
  );

  if (!changesAllowed) return;

  server.registerTool(
    "vibehub_central_pendency_create",
    {
      description:
        "PROJECT CENTRAL ONLY. Register a decision that depends on the person as a pendency: it appears at the top of the panel " +
        "beside this conversation, with one button per option. The answer comes back to this conversation as a message from the " +
        "person and the pendency closes by itself. One decision per pendency; say in `blocks` what stays stopped until it is answered.",
      inputSchema: {
        card: ownCentralId,
        question: singleLine(PENDENCY_QUESTION_MAX).describe("the question itself, one decision, understandable without this conversation"),
        options: pendencyOptions.optional(),
        recommendFirstOption: z.boolean().optional().describe(
          "true when the first option is the one you recommend: the panel marks it for the person, in their language. Never write the mark in the text of an option",
        ),
        blocks: singleLine(PENDENCY_BLOCKS_MAX).describe("what stays stopped until the person answers — a task title or a few words"),
      },
    },
    async (input) => {
      try {
        const central = await requireCentral(input.card);
        return ok({ pendency: await centralPanelService.createPendency(central, {
          question: input.question, options: input.options, recommendFirstOption: input.recommendFirstOption, blocks: input.blocks,
        }) });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "vibehub_central_pendency_cancel",
    {
      description:
        "PROJECT CENTRAL ONLY. Cancel an open pendency that no longer needs the person: they answered it in the conversation " +
        "instead of the panel, or the question stopped making sense. It leaves the panel.",
      inputSchema: { card: ownCentralId, pendency: z.string().describe("the pendency id (from vibehub_central_panel_read or from its creation)") },
    },
    async (input) => {
      try {
        const central = await requireCentral(input.card);
        return ok({ pendency: await centralPanelService.cancelPendency(central, input.pendency) });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "vibehub_central_task_create",
    {
      description:
        "PROJECT CENTRAL ONLY. Register a task in the panel beside this conversation: everything the person asked for, and " +
        "everything you settled yourself, one task each. It starts queued unless you say otherwise.",
      inputSchema: { card: ownCentralId, title: taskTitle, state: taskState.optional(), note: taskNote.optional(), workCard: workCard.optional() },
    },
    async (input) => {
      try {
        const central = await requireCentral(input.card);
        return ok({ task: await centralPanelService.createTask(central, { title: input.title, state: input.state, note: input.note, cardId: input.workCard }) });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "vibehub_central_task_update",
    {
      description:
        "PROJECT CENTRAL ONLY. Keep a task of the panel up to date: move its state the moment it changes, and rewrite the note. " +
        "Only the fields you pass change; an empty note erases it. A delivered or cancelled task is closed and no longer changes.",
      inputSchema: {
        card: ownCentralId,
        task: z.string().describe("the task id (from vibehub_central_panel_read or from its creation)"),
        title: taskTitle.optional(), state: taskState.optional(), note: taskNote.optional(), workCard: workCard.optional(),
      },
    },
    async (input) => {
      try {
        const central = await requireCentral(input.card);
        return ok({
          task: await centralPanelService.updateTask(central, input.task, { title: input.title, state: input.state, note: input.note, cardId: input.workCard }),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );
}
