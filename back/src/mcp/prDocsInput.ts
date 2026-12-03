import { z } from "zod";
import { PR_SECTIONS, type PrDocs } from "../services/maestro/prDocs.js";

/**
 * The PR documentation fields of `vibehub_deliver` — ONE definition for the card's MCP (tools.ts) and
 * the external one (externalTools.ts), so both ask for and pass through exactly the same thing. What
 * the fields must contain is enforced by prDocs.ts; the descriptions here are how the agent learns it.
 */

const SECTIONS = PR_SECTIONS.map((s) => s.label).join(", ");

/** The rule, appended to both tool descriptions. */
export const PR_DOCS_RULE =
  "EVERY PR IS DOCUMENTATION (team rule, any repository): a NEW pull request opens only with `title` and " +
  `\`body\` (markdown with the headings ${SECTIONS}), for a reviewer who never saw this code. The author explains ` +
  "the change only in the body: never comments on the diff lines, which GitHub counts as unresolved conversations " +
  "and which belong to the review's findings. Without them the branch is pushed and `reason: 'undocumented'` lists " +
  "what is missing. Write them from the card's own diff (`git diff origin/<branch>...HEAD`); delivering ANOTHER card, " +
  "ask that card to deliver itself. On an existing PR, `title`/`body` rewrite it.";

export const prDocsInput = {
  title: z.string().optional().describe("PR title: what the change does, in one line. Required to open a new PR."),
  body: z.string().optional().describe(
    `PR description in markdown, with these sections as headings: ${SECTIONS}. Explains the change as a ` +
      "whole (not a list of files), for developers and for someone who does not know the code; tests " +
      "separate what was RUN from what is only recommended; never invent a cause, a test or a reason — say what is not " +
      "confirmed. Conformidade takes each rule of the repository's rules file (AGENTS.md, CLAUDE.md or equivalent) that " +
      "the changed lines touch: the rule, how it was followed and the `file:line`, or why not; no rules file, one line. " +
      "Before delivering, re-read it as a stranger would and deepen what is shallow. Required to open a new PR.",
  ),
};

/** The documentation out of a tool call's arguments. */
export function prDocsOf(a: { title?: string; body?: string }): PrDocs {
  return { title: a.title, body: a.body };
}
