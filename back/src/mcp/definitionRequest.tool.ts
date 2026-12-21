import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getCard } from "../services/board/registry.js";
import { PENDENCY_BLOCKS_MAX, PENDENCY_OPTIONS_MAX, PENDENCY_OPTIONS_MIN, PENDENCY_QUESTION_MAX } from "../services/central/centralPanel.types.js";
import { definitionRequestService } from "../services/central/definitionRequest.service.js";
import { DEFINITION_REQUEST_KINDS } from "../services/central/definitionRequest.types.js";
import { pendencyOption, singleLine } from "./pendencyText.schema.js";
import { ok, fail } from "./toolResult.js";

const requestOptions = z.array(pendencyOption)
  .min(PENDENCY_OPTIONS_MIN).max(PENDENCY_OPTIONS_MAX)
  .refine((options) => new Set(options).size === options.length, "options must be different from each other")
  .describe(
    `${PENDENCY_OPTIONS_MIN} to ${PENDENCY_OPTIONS_MAX} short answers that exclude each other, picked with one click, the recommended one ` +
    "first. For a validation: the decision you reached first, the alternative after it. " +
    "Omit only when the answer cannot be a choice: who decides then types it",
  );

const NEXT_STEP_DRAFT =
  "tell the person in one sentence that this depends on who decides and that the draft waits for them to send it, " +
  "then keep working on what does not depend on the answer";
const NEXT_STEP_ALREADY_SENT =
  "this question was already sent to who decides and waits for their answer: do not ask it again, and keep working on what does not depend on it";

export function registerDefinitionRequestTools(server: McpServer): void {
  server.registerTool(
    "vibehub_definition_request_create",
    {
      description:
        "WORK CARDS AND THE PROJECT CENTRAL. Draft a request to who decides in this project (one person per project, often not the person in this " +
        "conversation). BEFORE ASKING: look for the answer in what was already decided (this conversation, earlier answers, the " +
        "project's instructions) and in the code; when it is known, or follows from a decision already taken, decide it yourself, " +
        "say what you decided and why, and go on with no request. WHEN: only a doubt that nobody but who decides can answer — " +
        "product, a business rule, priority, scope, cost, or anything " +
        "that cannot be undone. Say in one sentence that it depends on who decides in this project, call this with kind " +
        "`definition`, and keep working on what does not depend on the answer: a request never stops the work by itself, stop only " +
        "when nothing else can move. When the person talking to you here is who decides in this project, ask them right here " +
        "instead of drafting a request. ALSO WHEN you and the person here reach a decision " +
        "of that nature in this conversation: it is a proposal, not a definition — call this with kind `validation`, the decision " +
        "reached as the first option and the alternative after it, before implementing what depends on it. NOT WHEN: a technical " +
        "doubt the person here or the code can settle is NOT a definition request — look it up, or ask here. It does NOT send: the " +
        "draft appears in this conversation and the person here sends or discards it. HOW TO ASK: one decision per request; the " +
        "words of who decides (screens, buttons, what happens to the work), never a function, file or field name; options that " +
        "exclude each other, the recommended one first with recommendFirstOption set, never with a mark written in its text. " +
        "THE ANSWER arrives in this conversation as a message quoting your question (`> <question>`) and then `<who decides>: " +
        "<answer>`, sent by who decides; an answer of several lines, or an option with an instruction, comes under `<who decides>:` " +
        "with each line quoted (`> `), all of it theirs: act on it and do not ask again. Refused when nobody decides " +
        "in this project yet, or when the person of this card is who decides: then ask the person here.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this conversation, the central included; never another card"),
        kind: z.enum(DEFINITION_REQUEST_KINDS).describe(
          "definition = an open decision that is theirs to make; validation = a decision already reached in this conversation, proposed for their approval",
        ),
        question: singleLine(PENDENCY_QUESTION_MAX).describe("the question itself, one decision, understandable without this conversation, in their words"),
        options: requestOptions.optional(),
        recommendFirstOption: z.boolean().optional().describe(
          "true when the first option is the one you recommend: the screen marks it for who decides, in their language. A validation always marks its first option",
        ),
        blocks: singleLine(PENDENCY_BLOCKS_MAX).describe("what stays stopped until they answer — a few words"),
        blocksWorkNow: z.boolean().describe("true when nothing else can move in this card until the answer; false when you keep working on what does not depend on it"),
      },
    },
    async (input) => {
      try {
        const card = await getCard(input.card);
        if (!card) throw new Error("card not found");
        const request = await definitionRequestService.createDraft(card, {
          kind: input.kind, question: input.question, options: input.options, recommendFirstOption: input.recommendFirstOption,
          blocks: input.blocks, blocksWorkNow: input.blocksWorkNow,
        });
        return ok({ request, next: request.state === "sent" ? NEXT_STEP_ALREADY_SENT : NEXT_STEP_DRAFT });
      } catch (error) {
        return fail(error);
      }
    },
  );
}
