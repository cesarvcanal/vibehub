import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listTerminals, sendToTerminal, readTerminal, reportState, agentOriginFor, SEND_READY_WAIT_MS } from "../services/maestro/maestro.js";
import { DECLARED_STATES, cardRegistry, getCard, getProject, listAllCards, listProjects, type Project } from "../services/board/registry.js";
import { readRunnerSnapshot } from "../services/diagnostics/runnerSnapshot.js";
import { diagnoseSlowness } from "../services/diagnostics/slowness.js";
import { createCardAs, repoPushRefusals } from "../services/maestro/createCard.js";
import { findUser, type PublicUser } from "../auth/users.js";
import { recordMessage, MESSAGE_TYPES, SEVERITIES, type MessageType, type Severity } from "../services/events/cardEvents.js";
import { sendAnswer } from "./events.js";
import { deliverCard } from "../services/review/deliverCard.js";
import { prDocsInput, prDocsOf, PR_DOCS_RULE } from "./prDocsInput.js";
import { relayCardActor, actAsParticipant, senderCardUserId } from "../services/board/actor.js";
import { announcePreview } from "../services/preview/announce.js";
import { recordLearning } from "../services/brain/learn.js";
import { moveCards, AGENT_MOVABLE_COLUMNS, MOVE_BATCH_MAX } from "./cardMove.js";
import {
  submitReviewerRound, submitAuthorResponse, reviewToolAnswer, readAuthorAnswerOutcome, listStandingFindingsForAuthor, readReviewsSinceAuthorAnswer, HEAD_SHA_RE,
} from "../services/review/orchestrator.js";
import { FINDING_RECOMMENDATIONS, FINDING_SCOPES, cardsToConclude, reviewModel, type SubmittedFinding } from "../services/review/model.js";
import { attachPrs } from "../services/review/attach.js";
import { startReviewByAgent } from "../services/review/start.js";
import { recordAnalysisReport } from "../services/review/analysisReport.js";
import { requestAnalysisRound } from "../services/review/analysis.js";
import {
  ANALYSIS_DIMENSIONS, ANALYSIS_SEVERITIES, ANALYSIS_STAGES, ANALYSIS_STEP_KINDS, DIMENSION_RUN_STATUSES, LEGACY_ANALYSIS_DIMENSIONS, RECHECK_OUTCOMES,
  isRecordedByLegacyFleet, type AnalysisFinding, type AnalysisStepInput,
} from "../services/review/analysisModel.js";
import { recordAnalysisStep } from "../services/review/analysisTimeline.js";
import { workStepTrackerService } from "../services/review/workStepTracker.service.js";
import { WORK_STEP_KINDS } from "../services/review/workStep.constant.js";
import { ok, fail } from "./toolResult.js";
import { canWorkOnProject, visibleCards } from "../auth/access.js";
import { cancelCardWait, createCardWait } from "../services/waits/waits.js";
import { WAIT_INSTRUCTION_MAX } from "../services/board/cardWait.js";

/**
 * MAESTRO TOOLS — what one card's agent can do to the OTHER cards.
 *
 * These are REAL parallel terminals, not sub-agents: each card has its own Claude process, its own
 * context window, its own worktree and its own branch. A maestro delegates to them and reads their
 * answers, exactly like a person would from the board.
 *
 * The tools reimplement nothing: they call `services/maestro/maestro.ts`, which reuses the same
 * registry and runner code the UI uses.
 */

/*
 * PR REVIEW — the shapes the two review AIs hand back. The enums are the server's contract, checked
 * here before anything reaches the orchestrator: a severity, proof kind or status outside the list is
 * refused, never coerced (an unknown severity would read as "not blocking" and let a PR go ready).
 * Server-owned fields (status, humanDecision, commit, replies) are not in the finding schema, so zod
 * strips them if an AI sends them anyway.
 */
const reviewRound = z.number().int().min(1).describe("the review round you were asked for");
const reviewHeadSha = z.string().regex(HEAD_SHA_RE, "the full sha of `git rev-parse HEAD`")
  .describe("full sha of `git rev-parse HEAD` after you finished (40 hex chars)");
const findingProof = z.object({
  kind: z.enum(["failing_test", "rule", "scenario"]),
  ref: z.string().max(400).describe("the failing test, the written repo rule, or file:line of the scenario"),
  detail: z.string().max(2000).optional(),
});

const answerOptions = z.array(z.string().trim().min(1).max(300)).min(2).max(3);

const findingFields = {
  title: z.string().min(1).max(300).describe("short label of the finding (one line)"),
  problem: z.string().max(2000).optional()
    .describe("the problem in plain words for someone who will not open the code: what is wrong and what happens if it stays"),
  file: z.string().max(400).optional(),
  line: z.number().int().positive().optional(),
  fix: z.string().max(2000).optional()
    .describe("how to solve it, concretely: what to change and where, enough for the author to apply without guessing"),
  scope: z.enum(FINDING_SCOPES).optional()
    .describe(
      "required unless refuted. pr = inside what the PR changed (lines it adds or alters) | outside = old code or elsewhere, " +
        "not written by the PR: always a question or a suggestion, never blocking or improvement",
    ),
  recommendation: z.object({
    choice: z.enum(FINDING_RECOMMENDATIONS).describe("fix = worth fixing | leave = better left as it is"),
    reason: z.string().trim().min(1).max(300).describe("why, in plain Portuguese for the person deciding: no commit sha, no finding id"),
  }).optional()
    .describe("required for question, for suggestion and for every scope=outside finding"),
};

function requireScopeAndRecommendation(
  finding: Pick<SubmittedFinding, "severity" | "scope" | "proof" | "file" | "recommendation">,
  ctx: z.RefinementCtx,
  findingPath: (string | number)[] = [],
): void {
  if (finding.severity === "refuted") return;
  if (!finding.scope) {
    ctx.addIssue({
      code: "custom", path: [...findingPath, "scope"], message: "scope is required: pr (inside what the PR changed) or outside (old code or elsewhere)",
    });
  }
  const storedSeverity = reviewModel.classifySubmittedSeverity(finding);
  const needsRecommendation = storedSeverity === "question" || storedSeverity === "suggestion";
  if (needsRecommendation && !finding.recommendation) {
    ctx.addIssue({
      code: "custom", path: [...findingPath, "recommendation"],
      message: "recommendation is required for question, suggestion, every outside finding, a blocking without proof and an improvement " +
        "without file (the server stores those two as suggestions): { choice: fix | leave, reason }",
    });
  }
}

function requireExplainedFinding(finding: { severity: string; problem?: string; fix?: string }, ctx: z.RefinementCtx): void {
  // The person decides from the panel, without the code: a finding with only a title is refused here,
  // at the AI's boundary (the server guarantees, not the prompt). A refuted one is history; a question
  // may have no fix (it is a doubt).
  if (finding.severity !== "refuted" && !finding.problem?.trim()) {
    ctx.addIssue({ code: "custom", path: ["problem"], message: "problem is required: what is wrong and what happens if it stays, in plain words" });
  }
  const needsFix = finding.severity === "blocking" || finding.severity === "improvement" || finding.severity === "suggestion";
  if (needsFix && !finding.fix?.trim()) {
    ctx.addIssue({
      code: "custom", path: ["fix"], message: "fix is required for blocking, improvement and suggestion: how to solve it, concretely",
    });
  }
}

const COMMIT_SHA_IN_TEXT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/;
const FINDING_ID_IN_TEXT = /\bf\d+\b/;
const PLAIN_TEXT_MESSAGE =
  "is read by a person deciding from the panel, without the code: no commit sha and no finding id (f12) here; " +
  "say what the person sees (the screen, the PR, the test that fails) in plain Portuguese, and keep shas and ids in fix and proof";

function requirePlainFindingText(
  finding: { severity: string; title: string; problem?: string; recommendation?: { reason: string } },
  ctx: z.RefinementCtx,
): void {
  if (finding.severity === "refuted") return;
  const textsForPerson: { path: string[]; text: string }[] = [
    { path: ["title"], text: finding.title },
    { path: ["problem"], text: finding.problem ?? "" },
    ...(finding.recommendation ? [{ path: ["recommendation", "reason"], text: finding.recommendation.reason }] : []),
  ];
  for (const { path, text } of textsForPerson) {
    if (COMMIT_SHA_IN_TEXT.test(text) || FINDING_ID_IN_TEXT.test(text)) {
      ctx.addIssue({ code: "custom", path, message: `${path.join(".")} ${PLAIN_TEXT_MESSAGE}` });
    }
  }
}

function requireFixedOrAsked(finding: SubmittedFinding, ctx: z.RefinementCtx): void {
  const storedSeverity = reviewModel.classifySubmittedSeverity(finding);
  const hasFix = finding.commit !== undefined || finding.prDescriptionChange !== undefined;
  if (storedSeverity === "question" && !finding.answerOptions) {
    ctx.addIssue({
      code: "custom", path: ["answerOptions"],
      message: "answerOptions is required for question and for a blocking or improvement outside the PR: 2 or 3 concrete answers, the recommended one first",
    });
  }
  if (finding.scope === "outside" && hasFix) {
    ctx.addIssue({ code: "custom", path: ["scope"], message: "outside the PR nothing is fixed without a person's order: undo that change and send it as a question" });
  }
  const mustComeFixed = storedSeverity === "blocking" || storedSeverity === "improvement";
  if (mustComeFixed && !hasFix) {
    ctx.addIssue({
      code: "custom", path: ["commit"],
      message: "a blocking or improvement inside the PR is not only pointed out: fix it yourself, push, and send the commit (or prDescriptionChange). " +
        "Only when you are unsure of the fix, or it may break something that already works, send it as question with answerOptions",
    });
  }
}

export const reviewFinding = z.object({
  severity: z.enum(["blocking", "improvement", "suggestion", "question", "refuted"])
    .describe(
      "blocking = a bug, only with proof (you fix it) | improvement = a change in a file the PR " +
        "touches that keeps rules and behavior (you apply it; needs `file`) | suggestion = optional, " +
        "a person chooses | question = fixing it needs a decision on intent or product (a person decides) | refuted",
    ),
  ...findingFields,
  // An empty ref is NOT refused here: the model downgrades that blocking to a suggestion (one rule, one place).
  proof: findingProof.optional().describe("required for blocking: without it the server downgrades the finding to a suggestion"),
  answerOptions: answerOptions.optional()
    .describe("required for question: 2 or 3 concrete answers the person picks from, the one you recommend first"),
  commit: z.string().trim().min(1).max(80).optional().describe("the commit of YOUR fix, already pushed: required for blocking and improvement inside the PR"),
  prDescriptionChange: z.string().trim().min(1).max(500).optional()
    .describe("instead of commit, when the fix is only in the PR description: what changed in its text, in one sentence"),
}).superRefine((finding, ctx) => {
  requireExplainedFinding(finding, ctx);
  requireScopeAndRecommendation(finding, ctx);
  requirePlainFindingText(finding, ctx);
  requireFixedOrAsked(finding, ctx);
});

export const reviewVerdict = z.object({
  id: z.string().min(1).describe("finding id from the list (f1, f2, ...)"),
  status: z.enum(["fixed", "open", "dropped"]),
  commit: z.string().trim().min(1).max(80).optional().describe("fixed: the commit of your fix"),
  reviewerReply: z.string().max(2000).optional()
    .describe("why it needs a person, or why the contestation holds; with answerOptions a person reads it: plain Portuguese, no sha, no finding id"),
  answerOptions: answerOptions.optional().describe("open: 2 or 3 new concrete answers for the person, the recommended one first"),
}).superRefine((verdict, ctx) => {
  if (verdict.answerOptions && !verdict.reviewerReply?.trim()) {
    ctx.addIssue({ code: "custom", path: ["reviewerReply"], message: "reviewerReply is required with answerOptions: say why it needs a person" });
  }
});

const analysisDimension = z.enum([...ANALYSIS_DIMENSIONS, ...LEGACY_ANALYSIS_DIMENSIONS]);

export const analysisFindingFields = z.object({
  id: z.string().min(1).max(20).describe("the finding id (f1, f2, ...), the same in every stage"),
  severity: z.enum(ANALYSIS_SEVERITIES),
  dimension: analysisDimension
    .describe("codeReview or simplify: the source that found it; an inherited finding keeps the dimension the stored report has"),
  ...findingFields,
  proof: findingProof.optional().describe("required for blocking"),
  fromRound: z.number().int().min(1).optional()
    .describe("an inherited finding's round of origin: send it back exactly as the stored report has it"),
});

const FIXED_WITHOUT_ONE_FIX =
  "a fixed finding needs the sha of the commit that fixes it, or prDescriptionChange when the fix is only in the PR description: one of the two";
const DECIDED_WITHOUT_DECISION = "a decided question needs the person's decision, in one sentence";

function readFixedBy(finding: { commit?: string; prDescriptionChange?: string }): { commit: string } | { prDescriptionChange: string } | undefined {
  if (finding.commit && !finding.prDescriptionChange) return { commit: finding.commit };
  if (finding.prDescriptionChange && !finding.commit) return { prDescriptionChange: finding.prDescriptionChange };
  return undefined;
}

export const analysisFinding = z.discriminatedUnion("status", [
  analysisFindingFields.extend({ status: z.literal("open") }),
  analysisFindingFields.extend({
    status: z.literal("fixed"),
    commit: z.string().trim().max(80).optional(),
    prDescriptionChange: z.string().trim().max(500).optional()
      .describe("instead of commit, when the fix is only in the PR description: what changed in its text, in one sentence"),
  }),
  analysisFindingFields.extend({
    status: z.literal("decided"),
    decision: z.string({ required_error: DECIDED_WITHOUT_DECISION }).trim().min(1, DECIDED_WITHOUT_DECISION).max(500)
      .describe("what the person decided about the question, when the answer needs no code change"),
  }),
]).superRefine((finding, ctx) => {
  requireExplainedFinding(finding, ctx);
  requirePlainFindingText(finding, ctx);
  if (finding.status === "fixed" && !readFixedBy(finding)) {
    ctx.addIssue({ code: "custom", path: ["commit"], message: FIXED_WITHOUT_ONE_FIX });
  }
  if (finding.status === "decided" && finding.severity !== "question") {
    ctx.addIssue({
      code: "custom", path: ["status"],
      message: "only a question is decided: a blocking or an improvement is fixed (with its commit, or prDescriptionChange " +
        "when the fix is only in the PR description) or stays open, a suggestion stays open",
    });
  }
  if (finding.severity === "blocking" && !finding.proof?.ref.trim()) {
    ctx.addIssue({ code: "custom", path: ["proof"], message: "a blocking finding needs proof: failing_test, rule or scenario with ref" });
  }
  if (reviewModel.isOutsideActedOnByAi(finding)) {
    ctx.addIssue({
      code: "custom", path: ["severity"],
      message: "an outside finding is a question or a suggestion: outside the PR, the AI only changes code when the person tells it to",
    });
  }
}).transform((finding): AnalysisFinding => {
  if (finding.status !== "fixed") return finding;
  const { commit: _commit, prDescriptionChange: _change, ...fixedFinding } = finding;
  const fixedBy = readFixedBy(finding);
  if (!fixedBy) throw new Error(`invariant broken: the refinement refuses this finding before the transform (${FIXED_WITHOUT_ONE_FIX})`);
  return { ...fixedFinding, ...fixedBy };
});

const analysisReportFields = z.object({
  card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this analysis terminal"),
  headSha: z.string().regex(HEAD_SHA_RE, "the full sha of the analysed head")
    .describe("full sha of the analysed head, the one from step 1 (40 or 64 hex chars); `done` repeats the `analysed` one"),
  stage: z.enum(ANALYSIS_STAGES),
  summary: z.string().min(1).max(1000),
  dimensions: z.array(z.object({
    key: analysisDimension
      .describe("codeReview and simplify; a card still running the old fleet sends only the old keys, never mixed; the done resends them as saved"),
    status: z.enum(DIMENSION_RUN_STATUSES),
    reason: z.string().max(500).optional(),
    unverifiedCount: z.number().int().min(1).optional()
      .describe("findings left unchecked (above the cap or without a verdict), exactly as the source returned it"),
  })).max(LEGACY_ANALYSIS_DIMENSIONS.length),
  findings: z.array(analysisFinding).max(100),
  refutedCount: z.number().int().min(0).optional(),
  unavailableReason: z.string().max(1000).optional(),
  round: z.number().int().min(1).optional().describe("the round the server asked for (round 2+); round 1 omits it"),
  sinceSha: z.string().regex(HEAD_SHA_RE, "the full sha the round started from").optional()
    .describe("round 2+: the sinceSha /code-review actually read from; omit when it read the whole PR"),
  deliveredSha: z.string().regex(HEAD_SHA_RE, "the full sha of the head you delivered").optional()
    .describe("required on `done`: git rev-parse HEAD after your last vibehub_deliver (the analysed sha when no commit was delivered)"),
});

export const analysisReportInput = analysisReportFields.superRefine((report, ctx) => {
  if (report.stage === "fleet_unavailable" && !report.unavailableReason?.trim()) {
    ctx.addIssue({ code: "custom", path: ["unavailableReason"], message: "fleet_unavailable needs the reason" });
  }
  if (report.stage === "done" && !report.deliveredSha) {
    ctx.addIssue({ code: "custom", path: ["deliveredSha"], message: "done needs deliveredSha: git rev-parse HEAD after your last vibehub_deliver" });
  }
  if (!isRecordedByLegacyFleet(report)) {
    report.findings.forEach((finding, index) => requireScopeAndRecommendation(finding, ctx, ["findings", index]));
  }
  const findingIds = report.findings.map((finding) => finding.id);
  const repeatedIds = findingIds.filter((id, index) => findingIds.indexOf(id) !== index);
  if (repeatedIds.length > 0) {
    ctx.addIssue({ code: "custom", path: ["findings"], message: `each finding keeps its own id, once: repeated ${[...new Set(repeatedIds)].join(", ")}` });
  }
});

const STEP_WITHOUT_FINDING = "fixing and fixed need the findingId";
const FIXED_STEP_WITHOUT_COMMIT = "fixed needs the sha of the commit that fixed the finding";
const RECHECK_WITHOUT_OUTCOME = "recheck needs the outcome: clean or found";

const analysisStepFields = z.object({
  card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this analysis terminal"),
  kind: z.enum(ANALYSIS_STEP_KINDS),
  findingId: z.string().min(1).max(20).optional().describe("fixing/fixed: the finding's id from the analysed report (f1, f2, ...)"),
  commit: z.string().optional().describe("fixed: the sha of the commit that fixed the finding"),
  outcome: z.enum(RECHECK_OUTCOMES).optional().describe("recheck: clean, or found (a bug the fix created)"),
  note: z.string().max(500).optional().describe("recheck: what the recheck found, in one sentence"),
});

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

export const analysisStepInput = analysisStepFields.transform((raw, ctx): { card: string; step: AnalysisStepInput } => {
  const failWith = (message: string) => {
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  };
  if (raw.kind === "recheck") {
    if (!raw.outcome) return failWith(RECHECK_WITHOUT_OUTCOME);
    return { card: raw.card, step: raw.note ? { kind: "recheck", outcome: raw.outcome, note: raw.note } : { kind: "recheck", outcome: raw.outcome } };
  }
  if (!raw.findingId) return failWith(STEP_WITHOUT_FINDING);
  if (raw.kind === "fixing") return { card: raw.card, step: { kind: "fixing", findingId: raw.findingId } };
  if (!raw.commit || !COMMIT_SHA_RE.test(raw.commit)) return failWith(FIXED_STEP_WITHOUT_COMMIT);
  return { card: raw.card, step: { kind: "fixed", findingId: raw.findingId, commit: raw.commit } };
});

async function personBehind(fromCardId: string): Promise<PublicUser> {
  const fromCard = await getCard(fromCardId);
  if (!fromCard) throw new Error(`card not found: ${fromCardId}`);
  if (!fromCard.actorUserId) throw new Error("nobody gave this card an order yet, so it acts for no one");
  const person = await findUser(fromCard.actorUserId);
  if (!person) throw new Error("the person who gave this card its order is no longer a user of this vibehub");
  return person;
}

async function cardCreationRefusals(person: PublicUser, projects: Project[]): Promise<Map<string, string | null>> {
  const workable = await Promise.all(projects.map((project) => canWorkOnProject(person, project.id)));
  const workableProjects = projects.filter((_project, projectIndex) => workable[projectIndex]);
  const notSharedProjects = projects.filter((_project, projectIndex) => !workable[projectIndex]);
  const notSharedRefusals = notSharedProjects.map((project) => [
    project.id,
    `'${project.name}' is not shared with '${person.username}' to work on, and they gave this card its order; ask the owner to share the project or to create the card`,
  ] as const);
  return new Map([...(await repoPushRefusals(person, workableProjects)), ...notSharedRefusals]);
}

export function registerMaestroTools(server: McpServer, actor: string): void {
  server.registerTool(
    "vibehub_list_terminals",
    {
      description:
        "List the terminals on the vibehub board. Each card is a real Claude Code terminal running " +
        "in a container, with its own session and context. Returns id, title, project, board column, the base " +
        "branch the card was cut from (where its PR goes), " +
        "status (working/waiting), situation (working/waiting/paused/done/no session) and whether the " +
        "session is live. Use it to discover the terminals you can coordinate. `project` (id or part " +
        "of the name) filters — coordinating within the same project is the sane default.",
      inputSchema: {
        project: z.string().optional().describe("project id, or part of its name. Absent = every project."),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        return ok(await listTerminals(a.project));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_list_projects",
    {
      description:
        "List the projects on the vibehub board (id, name, repository, base branch) — including those " +
        "with no card yet — and, for the person who gave THIS card its order (`requestedBy`), whether " +
        "they may create a card in each one (`canCreateCard`) and, when not, the `reason`: the " +
        "owner creates cards in every project and a member in the projects shared with them to work on, " +
        "and the GitHub account their cards use must be able to push to the " +
        "project's repository. Check it BEFORE vibehub_create_card; when it is false, tell the user " +
        "the reason instead of trying.",
      inputSchema: {
        from: z.string().describe("YOUR OWN card id — the $VIBEHUB_CARD_ID of this terminal"),
      },
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      try {
        const person = await personBehind(input.from);
        const projects = await listProjects();
        const refusals = await cardCreationRefusals(person, projects);
        return ok({
          requestedBy: person.username,
          projects: projects.map((project) => {
            const reason = refusals.get(project.id);
            return {
              id: project.id, name: project.name, repo: project.repoFullName ?? null, baseBranch: project.baseBranch,
              canCreateCard: !reason, ...(reason ? { reason } : {}),
            };
          }),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "vibehub_create_card",
    {
      description:
        "Create a NEW card (a new terminal with its own branch) in ANY project — e.g. a fix you found " +
        "for another repository, when the user asks for a card for it. It lands at the top of that " +
        "project's backlog, authored by the person who gave THIS card its order. It is refused, with " +
        "the reason, when that person may not create it (vibehub_list_projects says so beforehand: " +
        "check there first). Then hand it the work with vibehub_send_to_terminal (pass " +
        "`from`): the send wakes the new card on its own — the first card of a project clones the " +
        "repo, which can take minutes. Send a self-contained instruction: the new card does not know " +
        "this conversation. Create the card and send it the work yourself: never leave the prompt in a file for someone to paste.",
      inputSchema: {
        from: z.string().describe("YOUR OWN card id — the $VIBEHUB_CARD_ID of this terminal"),
        projectId: z.string().describe("project id (from vibehub_list_projects)"),
        title: z.string().min(1).max(200).describe("short title of the task, as it should read on the board"),
      },
    },
    async (input) => {
      try {
        const person = await personBehind(input.from);
        const project = await getProject(input.projectId);
        if (!project) throw new Error("project not found");
        const refusal = (await cardCreationRefusals(person, [project])).get(project.id);
        if (refusal) throw new Error(refusal);
        const card = await createCardAs(person, { projectId: project.id, title: input.title }, input.from);
        return ok({ cardId: card.id, title: card.title, projectId: card.projectId, column: card.column });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "vibehub_send_to_terminal",
    {
      description:
        "Delegate an instruction to another card: `text` arrives as a message in that card's " +
        "conversation (its native chat when that is on, else typed at its terminal's prompt), exactly " +
        "as if a person had sent it. A card that is asleep (hibernated, never opened) is woken on its " +
        "own; a card PAUSED on purpose is refused — ask the user. A PR reviewer card is refused too (the review drives " +
        "it). Fails clearly when no Claude can run there. The receiving card keeps its own context, so " +
        "send a self-contained instruction, not a fragment of your conversation. Refused while ANOTHER person " +
        "is typing in that card (human-active); `humanActive: true` in the listing may be the person who gave " +
        "you the order, so pass `from` and let this tool decide.",
      inputSchema: {
        cardId: z.string().describe("id of the destination card (from vibehub_list_terminals)"),
        text: z.string().describe("the instruction to type at that terminal's prompt (submitted with Enter)"),
        from: z.string().optional().describe(
          "YOUR OWN card id — the $VIBEHUB_CARD_ID of this terminal. Always pass it: it is how the " +
          "destination card's chat shows WHO sent the message (your card's name, linked back to it).",
        ),
        inReplyTo: z.string().optional().describe(
          "the eventId this message ANSWERS (a card.event with needsAnswer): the card is told which " +
          "question it settles, and the event closes",
        ),
      },
    },
    async (a) => {
      try {
        // A PR reviewer card answers only to the review: an author AI "helping" there would tell the
        // reviewer AI what to mark fixed, and the next `gh pr review` would go out as the author (the
        // send makes the sender's person the card's actor). The orchestrator calls the send directly.
        const destinationCard = await getCard(a.cardId);
        if (destinationCard?.reviewOf) {
          throw new Error(
            "this is a PR reviewer session; it is driven by the review, not by other cards — " +
              "answer the review with vibehub_review_respond from your own card",
          );
        }
        if (destinationCard) cardRegistry.assertNotCentralCard(destinationCard, "reached from another card");
        return ok(await sendAnswer(a.cardId, a.inReplyTo, a.text, async (text, answered) => sendToTerminal(a.cardId, text, {
          by: actor,
          // The order came from the PERSON behind the sending card: the destination works as them —
          // once the send is certain to go (a refused send leaves the authorship alone).
          beforeDeliver: () => relayCardActor(a.from, a.cardId),
          respectHumanActive: true,
          senderUserId: await senderCardUserId(a.from, a.cardId),
          answeringAskedAt: answered?.at,
          // Never type into a menu (Enter would pick its highlighted option — on the trust dialog,
          // "No, exit"), and give a card that is still booting the time to draw its prompt.
          guardInteractiveMenu: true,
          readyWaitMs: SEND_READY_WAIT_MS,
          wake: true,
          origin: await agentOriginFor(a.from),
        })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_notify",
    {
      description:
        "Send a MESSAGE about THIS card to whoever follows the board (people and other AI agents " +
        "subscribed to card.event over MCP push; it also lands in their inbox). `type` says what it " +
        "is for: 'info', 'error', 'done' are news; 'question' and 'approval' FORMALLY ask for an answer " +
        "and need `question` (a question also needs 2+ `options`, and `recommended` must be one of " +
        "them). Only these two ask — a '?' inside an info asks nothing. Sending does not pause your " +
        "turn and nothing acts on its own: an answer, if any, arrives as a new message to this card. " +
        "Retrying? Pass the same `idempotencyKey` and it is announced once. `card` is YOUR OWN card id " +
        "($VIBEHUB_CARD_ID).",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        type: z.enum(MESSAGE_TYPES as unknown as [MessageType, ...MessageType[]]).describe("info | question | approval | error | done"),
        text: z.string().min(1).max(2000).describe("what happened, readable on its own"),
        severity: z.enum(SEVERITIES as unknown as [Severity, ...Severity[]]).optional().describe("info | warning | critical"),
        context: z.string().max(2000).optional().describe("what led here — what the reader needs to decide"),
        question: z.string().max(500).optional().describe("question/approval: exactly what is being asked"),
        options: z.array(z.object({ label: z.string().min(1).max(80), description: z.string().max(300).optional() }))
          .max(6).optional().describe("the choices (a question needs 2+)"),
        recommended: z.string().optional().describe("the label of the option you recommend"),
        idempotencyKey: z.string().max(80).optional().describe("same key = same message (safe retries)"),
      },
    },
    async (a) => {
      try {
        const { card, ...message } = a;
        const event = await recordMessage({ cardId: card, ...message });
        return ok({ eventId: event.id, cursor: String(event.seq), needsAnswer: !event.resolvedAt });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_wait_for_card",
    {
      description:
        "WAIT for another card to finish, then be woken with `instruction`. Use it when your next step " +
        "depends on that card (e.g. 'do the follow-up once its PR is merged'): instead of the person " +
        "coming back to tell you, the vibehub wakes THIS card on its own when the awaited card gets a PR " +
        "merged through the vibehub (on `base`, when you pass it) or is concluded (moved to done) — " +
        "whichever comes first — or is deleted. The wake message says which of these happened, so check " +
        "before going on. One wait per card: a new one replaces the previous. A card paused on purpose " +
        "is woken when it is reopened. The board shows the wait and the person can cancel it. Refused " +
        "for your own card, a card already in done (go on now) and a wait that would close a cycle. " +
        "Agree on it with the user, say so, and end your turn. `card` is YOUR OWN card id ($VIBEHUB_CARD_ID).",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        waitFor: z.string().describe("id of the card to wait for (from vibehub_list_terminals)"),
        instruction: z.string().min(1).max(WAIT_INSTRUCTION_MAX)
          .describe("what to do when it finishes — self-contained: it is the message that wakes you"),
        base: z.string().optional().describe("only a PR merged into this branch counts (e.g. 'prod'); absent = any branch"),
      },
    },
    async (a) => {
      try {
        const person = await personBehind(a.card);
        const target = await getCard(a.waitFor);
        const [visibleTarget] = target ? await visibleCards(person, [target]) : [];
        if (!visibleTarget) throw new Error(`card not found: ${a.waitFor}`);
        const created = await createCardWait({
          waitingCardId: a.card, targetCardId: visibleTarget.id, instruction: a.instruction, base: a.base, createdBy: person.id,
        });
        return ok({ waiting: true, waitFor: { cardId: visibleTarget.id, title: created.targetTitle }, base: created.wait.base });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_cancel_wait",
    {
      description:
        "CANCEL the wait this card registered with vibehub_wait_for_card: it will no longer be woken " +
        "when the awaited card finishes. `card` is YOUR OWN card id ($VIBEHUB_CARD_ID).",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
      },
    },
    async (a) => {
      try {
        await cancelCardWait(a.card);
        return ok({ cancelled: true });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_read_terminal",
    {
      description:
        "Read the LAST assistant answers from another card's terminal, as clean text (tool calls and " +
        "JSON noise stripped). Use it after delegating, once that card's situation turns 'waiting' — " +
        "which is how you know its turn finished. Works on a paused card too: what was said stays " +
        "readable. `last` = how many answers to bring back (default 3).",
      inputSchema: {
        cardId: z.string().describe("id of the card to read (from vibehub_list_terminals)"),
        last: z.number().int().min(1).max(20).optional().describe("how many answers to return (default 3)"),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        const cardToRead = await getCard(a.cardId);
        if (cardToRead) cardRegistry.assertNotCentralCard(cardToRead, "reached from another card");
        return ok(await readTerminal(a.cardId, a.last ?? 3));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_report",
    {
      description:
        "Report THIS terminal's own state on the board, so a maestro (or a person) knows where the " +
        "work stands without reading the whole transcript. `state` is your own judgement: 'working' " +
        "(still on it), 'ready' (done, ready to deliver/review), 'needs_me' (stuck on a decision only " +
        "the user can make) or 'blocked' (cannot proceed). `summary` is one short line. This is " +
        "ORTHOGONAL to the board's activity dot — it never moves your card between columns. `card` is " +
        "YOUR OWN card id: the value of the $VIBEHUB_CARD_ID environment variable in this terminal. When this card " +
        "is the author of a PR review the panel reviewed again after your last vibehub_review_respond, the answer " +
        "carries `reviewsSinceYourLastAnswer` (GitHub review number, commit, open counts, new finding ids, items " +
        "with the human): read it before telling anyone the PR is ready.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        state: z.enum(DECLARED_STATES as unknown as [string, ...string[]]).describe("working | ready | needs_me | blocked"),
        summary: z.string().max(500).optional().describe("one short line describing where the work stands"),
      },
    },
    async (a) => {
      try {
        const reviewsSinceYourLastAnswer = await readReviewsSinceAuthorAnswer(a.card);
        const reported = await reportState(a.card, a.state, a.summary, actor);
        return ok(reviewsSinceYourLastAnswer.length ? { ...reported, reviewsSinceYourLastAnswer } : reported);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_brain_learn",
    {
      description:
        "Record a DURABLE learning about this card's PROJECT in the project's brain (the " +
        "instructions every card of the project reads). Use it when you discover something lasting " +
        "— an architecture fact, a business rule, a decision, a build gotcha — in 1-3 objective " +
        "sentences. Do NOT record trivia, task status, or secrets/credentials. The entry is APPENDED " +
        "as a dated bullet under the project brain's '## Aprendizados' section — this tool can never " +
        "modify anything else in the brain (append-only; identical text is deduplicated). The user " +
        "curates the section on the Brain screen. `card` is YOUR OWN card id ($VIBEHUB_CARD_ID) — it " +
        "is how the learning is routed to the right project.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        learning: z.string().max(600).describe(
          "the learning, 1-3 objective sentences on ONE line (newlines are collapsed). No secrets.",
        ),
      },
    },
    async (a) => {
      try {
        return ok(await recordLearning(a.card, a.learning, actor));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_preview",
    {
      description:
        "Announce a PREVIEW on your own card: you started a server inside the runner (a dev server, " +
        "an API) and the user should get a clickable link to it. vibehub verifies the port is " +
        "actually LISTENING **and OPENS the page itself** through the same proxy the browser uses, " +
        "records the preview on the card (a visible chip the user clicks) and " +
        "returns the link: answer the user with `path` exactly as returned (/preview/<port>/, a page " +
        "under it allowed). The panel turns it into a link on whatever host the user opened it on; " +
        "never prefix it with a host, which breaks with 401 for a user logged in elsewhere. If the port is not listening " +
        "yet, it refuses and tells you what is: start the server first (bound to 127.0.0.1 or " +
        "0.0.0.0) and wait until it listens. It also REFUSES a page that cannot be opened (an app " +
        "that redirects into /preview/<port>/ loops the browser, because the proxy strips that " +
        "prefix) and returns a `warning` when the page opens but is visibly wrong (404 on /, " +
        "absolute assets that will 404) — relay that warning to the user, or fix the app's base. " +
        "ALWAYS pass `command` (and `cwd` when it is not your " +
        "worktree): vibehub stores them so the preview can be RELAUNCHED in its own session after " +
        "your card is paused or restarted — without them the link dies with your terminal. " +
        "Hand out only the link this tool returned. The preview is the USER's window; testing it yourself goes in " +
        "the card's Chromium (the navegador tools) at the same port, never a second server. " +
        "`card` is YOUR OWN card id ($VIBEHUB_CARD_ID).",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        port: z.number().int().min(1).max(65535).describe("TCP port the server is listening on inside the runner"),
        label: z.string().max(60).optional().describe("short name for the chip ('front', 'storybook'); default = the port"),
        command: z.string().max(400).optional().describe(
          "single-line start command of the server ('npm run dev -- --port 5173'). Always pass it — it is the relaunch recipe.",
        ),
        cwd: z.string().max(300).optional().describe("absolute directory the command runs in; default = your card's worktree"),
      },
    },
    async (a) => {
      try {
        return ok(await announcePreview(a.card, a.port, { label: a.label, command: a.command, cwd: a.cwd }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_deliver",
    {
      description:
        "Deliver a card: push its branch, open (or reuse) a PR to `branch`, and ONLY when `authorized` is true run " +
        "the verification on the commit that goes in (the repo's GitHub Actions when a workflow runs on pull_request, else its " +
        "verify:changed in the runner) and, if green, merge the PR with a merge commit " +
        "(never a squash). All git/gh runs as the GitHub account of whoever sent the card its latest order (else the project's). Returns { prUrl, " +
        "merged, reason }: `reason` is 'merged', 'merge_queued' (verifying: " +
        "do NOT end your turn till MERGED or the output says; never call again), 'gate' (verification red: fix, deliver again), " +
        "'no_verify_script' (no CI and no verify:changed: add one of them), 'unauthorized' " +
        "(prepared the PR but was not told to merge: ask the merge as an AskUserQuestion with the options " +
        "'Mergear em <branch> (recomendado)' and 'Não mergear agora'; when the PR declares a blocking item, ask " +
        "the OK for that item first, without recommending the merge), 'locked' (see below), or a git failure. Pass " +
        "`authorized:true` ONLY when the user named where to ship (e.g. 'sobe pra dev'); NEVER by " +
        "default — a merge is a deploy. A cherry-pick is a separate operation. A LOCKED card answers { reason: 'locked', locked: true }: the " +
        "PR goes to that card's own base whatever `branch` said, and it is NEVER merged from here — " +
        "say so plainly ('o PR está aberto em <base>; o merge é de quem revisa') instead of " +
        "retrying, and do not go around it with git or gh by hand. A card whose PR is under REVIEW: the push " +
        "always happens; the merge goes only when the card delivers ITSELF (`from` = its own $VIBEHUB_CARD_ID, the " +
        "reviewer's card included) by order of someone with a role in the review and the review is ready. Their " +
        "order to merge is followed: DO call this tool, and never merge a reviewed PR any other way (gh pr merge, the API). " +
        "'review_active' says who merges; 'head_moved' = the reviewer has new commits to see; 'conflict' = bring the " +
        "base in (git merge origin/<base>), test and push. The merger's order before the review is ready, with " +
        "`concludeWhenMerged`, is recorded on it, as in vibehub_review_start: relay what the answer says was recorded; " +
        "when the conclusion was NOT recorded, conclude by hand after the merge. A merge made by the card itself " +
        "(`from` = its own id) moves it to done on its own; the answer says so. " +
        PR_DOCS_RULE,
      inputSchema: {
        card: z.string().describe("id of the card to deliver (from vibehub_list_terminals)"),
        branch: z.string().optional().describe("target branch for the PR / merge. Absent = the branch the card was cut from (its `base`, listed by vibehub_list_terminals)."),
        confirmTarget: z.boolean().optional().describe(
          "true = the user explicitly confirmed `branch` although the card was cut from another base. Without it such a " +
          "delivery stops with 'base_divergente': nothing pushed, and the output counts the commits and files the PR would carry.",
        ),
        authorized: z.boolean().optional().describe("true = merge (deploy). Only when the user named the target. Never default true."),
        from: z.string().optional().describe(
          "YOUR OWN card id ($VIBEHUB_CARD_ID). A PR under review merges only when a card delivers ITSELF (from = card) by order of the review's merger.",
        ),
        concludeWhenMerged: z.boolean().optional().describe(
          "PR under review, with authorized + from: true = the order also said to conclude this card; recorded on the review, the card moves to done once it is merged.",
        ),
        ...prDocsInput,
      },
    },
    async (a) => {
      try {
        return ok(await deliverCard(a.card, {
          branch: a.branch, confirmTarget: a.confirmTarget, authorized: a.authorized === true, by: actor, from: a.from,
          concludeWhenMerged: a.concludeWhenMerged, docs: prDocsOf(a),
        }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_act_as",
    {
      description:
        "Make this card's git and gh act as ANOTHER PERSON who already gave this card an order — " +
        "when the one talking to you asks for it ('commit and push as Albert', 'open the PR in " +
        "Albert's name, I review it'). From the next command on, commits are authored by that person " +
        "and every push, PR, review and merge (vibehub_deliver included) uses their GitHub account. " +
        "The person must be on the card's participant list (they sent it a message before) and still " +
        "have work access; anybody else is refused. Without `user` it changes nothing and returns the " +
        "current actor and the participants. The next message a person sends switches the card to " +
        "them again, so switch right before the step that must carry the other account. Never stop to ask the " +
        "other person to come and confirm: having given this card an order is their consent. Returns " +
        "{ actor, participants } or { error }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        user: z.string().optional().describe("vibehub username to act as (e.g. 'albert'). Absent = only report."),
      },
    },
    async (a) => {
      try {
        return ok(await actAsParticipant(a.card, a.user));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_move_cards",
    {
      description:
        "Move one or MORE cards to a board column — how a card gets CONCLUDED. Use it when work is " +
        "finished (merged/delivered) and the cards should leave the board's live columns: pass every " +
        "card id at once instead of asking the user to drag them one by one. `column` is 'done' " +
        "(finished — the column is sticky, so no terminal activity takes the card back out) or " +
        "'backlog' (park it as not started). Pausing or resuming a card is NOT here: 'paused', " +
        "'waiting' and 'working' kill or start that card's Claude session, so they stay a deliberate " +
        "act on the board. Each card is processed on its own — an unknown id or a card you may not " +
        "touch fails on its line and the others still move. Returns { column, moved, unchanged, " +
        "failed, results }, one entry per card with { cardId, ok, title, project, was, column, " +
        "changed } or an `error`. Moving a card that is already there is a no-op success, so " +
        "re-running a batch is safe. `from` is YOUR OWN card id ($VIBEHUB_CARD_ID): it scopes the " +
        "move to your own project — cards of other projects are refused.",
      inputSchema: {
        cards: z
          .array(z.string())
          .min(1)
          .max(MOVE_BATCH_MAX)
          .describe("card ids to move (from vibehub_list_terminals) — the whole batch in one call"),
        column: z
          .enum(AGENT_MOVABLE_COLUMNS as unknown as [string, ...string[]])
          .describe("done = finished (sticky) | backlog = back to not started"),
        from: z.string().optional().describe(
          "YOUR OWN card id — the $VIBEHUB_CARD_ID of this terminal. Required when a card calls: it " +
          "is what limits the move to the cards of your own project.",
        ),
      },
    },
    async (a) => {
      try {
        // A CARD must say who it is (that is what scopes the batch to its project); the owner's own
        // browser session on the MCP endpoint is not a card and already sees the whole board.
        return ok(await moveCards(a.cards, a.column, { from: a.from, requireFrom: actor === "card", by: actor }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_review_submit",
    {
      description:
        "PR REVIEW, reviewer side: hand back the round you were asked to review, structured. Only the " +
        "reviewer card of that review may call it (`card` = YOUR OWN $VIBEHUB_CARD_ID); the round prompt " +
        "you received names the review, the round and this card. You fix what you find: every blocking and improvement " +
        "inside the PR comes with the `commit` of your fix, already pushed (or `prDescriptionChange`); what you are unsure " +
        "of, or may break something that works, comes as `question` with 2 or 3 concrete `answerOptions`, and the person's " +
        "answer comes back to you. Round 2+: one entry in `verdicts` per listed item — fixed (with your `commit`), dropped (the " +
        "author's contestation holds) or open (needs a person: `reviewerReply` says why, with new `answerOptions`; what a " +
        "person ordered takes only fixed or open). A blocking finding needs `proof` " +
        "(failing_test, rule or scenario), or the server downgrades it to a suggestion. Every finding is read " +
        "by a person deciding from the panel, without the code: `problem` (what is wrong and what happens if it " +
        "stays) is required except on refuted, and `fix` (how to solve it, concretely) on blocking, improvement and " +
        "suggestion — a finding with only a title is refused, and so is a `title` or `problem` with a commit sha or a " +
        "finding id (f12): write them in plain Portuguese, the sha goes in `fix` or `proof`. An improvement without `file` is downgraded to a " +
        "suggestion. Calling twice for " +
        "the same round is harmless. This never merges; the merge is a human button. Returns the review's " +
        "phase and `next`, or { error }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this (reviewer) terminal"),
        review: z.string().optional().describe("the review id from the prompt"),
        round: reviewRound,
        headSha: reviewHeadSha,
        summary: z.string().min(1).max(1000).describe("one or two sentences: the outcome of this round"),
        findings: z.array(reviewFinding).max(100).describe("new findings, already fixed or asked; [] when there is none"),
        verdicts: z.array(reviewVerdict).max(100).optional().describe("round 2+: one verdict per listed item"),
      },
    },
    async (a) => {
      try {
        const { card, review, ...payload } = a;
        const after = await submitReviewerRound(card, { ...payload, reviewId: review });
        return ok(reviewToolAnswer(after, "reviewer", a.round));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_review_respond",
    {
      description:
        "PR REVIEW, author side: answer the closed list the reviewer sent, after you fixed and pushed to " +
        "the PR branch. Only the author card of that review may call it (`card` = YOUR OWN " +
        "$VIBEHUB_CARD_ID). One item per blocking finding: `fixed` (with the `commit` and a short `reply`) " +
        "or `contested` (the `reply` carries the proof: a test, a written repo rule, a file:line scenario). " +
        "Every open improvement must be answered in the fixing round — `fixed` (commit) or `wontfix` (the `reply` " +
        "says why). Suggestions may be answered too — `fixed` (commit), `contested` or `wontfix` (the `reply` says why; " +
        "wontfix is for suggestions and improvements only) — in the fixing round AND later, also after the review is ready " +
        "(e.g. you were asked to apply them): that closes them on the panel without opening a round. " +
        "Answers to closed items are ignored. Calling twice is harmless. This never merges; the merge is a human button " +
        "(the merger's). Not sure of an id? List them first with vibehub_review_findings. Returns the review's phase, " +
        "`next`, `answered` (how many items this call recorded), `recorded` (each id recorded, with its title: check it " +
        "is the finding you meant), `ignored` (id and reason: unknown, outside_fixing_round, stale_round = the `round` you " +
        "sent is not the current one, repeated_answer = nothing new since your last answer, still your turn, not_awaiting_author), " +
        "`unchanged` (a repeated answer records nothing) and, when the reviewer or a person on the panel acted after your " +
        "last recorded answer, `reviewSinceYourLastAnswer` (GitHub review number, commit, open counts, new ids), or { error }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this (author) terminal"),
        review: z.string().optional().describe("the review id from the prompt"),
        round: reviewRound,
        headSha: reviewHeadSha,
        items: z.array(z.object({
          id: z.string().min(1).describe("finding id from the list (f1, f2, ...)"),
          status: z.enum(["fixed", "contested", "wontfix"]),
          commit: z.string().max(80).optional().describe("the commit that fixes it"),
          reply: z.string().max(2000).describe("what you did, or the proof behind the contestation"),
        })).max(100),
      },
    },
    async (a) => {
      try {
        const { card, review, ...payload } = a;
        const since = Date.now();
        const after = await submitAuthorResponse(card, { ...payload, reviewId: review });
        return ok({ ...reviewToolAnswer(after, "author", a.round), ...readAuthorAnswerOutcome(after, since, a.items.map((it) => it.id)) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_review_findings",
    {
      description:
        "PR REVIEW, author side: list the review's findings still standing (open or contested) with id, title, severity, " +
        "file:line, the round and commit each was born in, whether it waits for the reviewer (`awaitingReviewer`: you answered " +
        "after the reviewer's last word) and whether an answer counts now " +
        "(`acceptsAnswerNow`; outside the fixing round only suggestions, improvements and undecided questions do). Call it " +
        "before vibehub_review_respond to answer the right ids. Only the author card of that review may call it (`card` = " +
        "YOUR OWN $VIBEHUB_CARD_ID). Read-only. Returns { review, phase, round, inFixingRound, findings } or { error }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this (author) terminal"),
        review: z.string().optional().describe("the review id from the prompt"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await listStandingFindingsForAuthor(args.card, args.review));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_analysis_report",
    {
      description:
        "PR ANALYSIS: record this analysis card's structured report, which the vibehub panel shows. Only the analysis " +
        "card may call it (`card` = YOUR OWN $VIBEHUB_CARD_ID). Order: `fleet_unavailable` (with `unavailableReason`) " +
        "only when /code-review could not run and nothing was recorded yet; `analysed` ONCE, right after your " +
        "judgment of the /code-review result; `done` at the end with the SAME headSha, dimensions and findings as `analysed` (same severity and " +
        "dimension), changing only each finding's status (fixed + commit, fixed + prDescriptionChange when the fix was " +
        "only in the PR description, decided + decision (a question the person " +
        "answered without asking for a change), or open), plus `deliveredSha` (git rev-parse HEAD after your last " +
        "vibehub_deliver); after the person answers, or after any fix delivered later, `done` is sent again. In a new " +
        "round (vibehub_analysis_round), `analysed` carries `round` and the `sinceSha` /code-review read from. " +
        "Dimensions: codeReview and simplify; `refutedCount` is optional. Out of order or a rewritten " +
        "result is refused. Returns the stored report, or { error } saying what to fix.",
      inputSchema: analysisReportFields.shape,
    },
    async (a) => {
      try {
        const { card, ...report } = analysisReportInput.parse(a);
        return ok(await recordAnalysisReport(card, report));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_analysis_round",
    {
      description:
        "PR ANALYSIS, a NEW ROUND on the same card: call it when the person asks, in the chat of a PR analysis card " +
        "whose analysis is concluded, to analyse again what changed in the PR (\"analisa de novo\", \"o que mudou\", " +
        "\"nova rodada\"). Only the analysis card calls it (`card` = YOUR OWN $VIBEHUB_CARD_ID). The server checks that " +
        "the round can start (concluded, PR still open, new commits since the last round, no PR review running) and " +
        "returns { round, sinceSha?, prompt }: follow `prompt` in this same turn, step by step, as a fresh analysis — " +
        "/code-review reads only what changed since `sinceSha` (the whole PR when it is absent). Asking again while the " +
        "round has not started returns the same prompt. Returns { error } with the reason when the round cannot start.",
      inputSchema: { card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this analysis terminal") },
    },
    async (a) => {
      try {
        const asked = await requestAnalysisRound(a.card, `card:${a.card}`);
        return ok({ round: asked.request.round, ...(asked.request.sinceSha ? { sinceSha: asked.request.sinceSha } : {}), prompt: asked.prompt });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_analysis_step",
    {
      description:
        "PR ANALYSIS, while fixing: tell the vibehub panel which step you are on, so whoever follows the card sees the " +
        "fix happening. Only the analysis card calls it (`card` = YOUR OWN $VIBEHUB_CARD_ID), after the `analysed` " +
        "report. `fixing` + findingId right before working on a finding; `fixed` + findingId + commit right after its " +
        "commit; `recheck` + outcome (clean or found, with a note) after the recheck subagent. The deliver and the " +
        "reports enter the panel by themselves. An unknown findingId or a step before `analysed` is refused. Returns " +
        "the recorded step, or { error } saying what to fix.",
      inputSchema: analysisStepFields.shape,
    },
    async (a) => {
      try {
        const { card, step } = analysisStepInput.parse(a);
        return ok(await recordAnalysisStep(card, step));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_step_summary",
    {
      description:
        "REVIEW AND PR ANALYSIS CARDS, the panel's step list: record, in one sentence, what a step you just finished " +
        "did, so whoever follows the card reads the result without opening the step. `card` = YOUR OWN " +
        "$VIBEHUB_CARD_ID; `step` is the kind of the step (codeReview, fixes, simplify, recheck, delivery) and the " +
        "sentence goes to your card's running step of that kind, else to its latest one in the card's current round. `summary` is up to 160 characters, in the " +
        "words of someone who uses the system (e.g. \"3 achados: 2 bloqueiam, 1 sugestão\"). Returns the updated step, " +
        "or { error } when the current round of your card has no step of that kind: the error is harmless, go on with your work.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        step: z.enum(WORK_STEP_KINDS).describe("the kind of the step the sentence is about"),
        summary: z.string().min(1).max(160).describe("what the step did, in one sentence"),
      },
    },
    async (a) => {
      try {
        return ok(await workStepTrackerService.setSummary(a.card, a.step, a.summary));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_review_start",
    {
      description:
        "PR REVIEW, starting it: the same as the panel's \"Pedir revisão\" button, done FOR the person who " +
        "gave the order. Use it when the user tells you, in this card, who reviews (and optionally who fixes, " +
        "who co-authors, who merges) — \"o albert revisa e é coautor\", \"pede revisão pro albert e mergeia " +
        "quando estiver ok\" — instead of asking them to open the dialog and pick it all again. `card` = YOUR " +
        "OWN $VIBEHUB_CARD_ID; people are vibehub usernames. Defaults are the dialog's: `author` (who fixes) = " +
        "the person working this card (the PR's opener for an attached PR), `merger` = the person who gave " +
        "the order, `pr` = the card's only open PR. Deliver the PR first (vibehub_deliver) so the card has " +
        "one. The reviewer AI and the author's fixing AI then run by themselves; when the review ends ready " +
        "with nothing open (no blocking, question or suggestion standing, Approve on GitHub, gate green, no " +
        "conflict) the server MERGES BY ITSELF in the merger's name — nobody has to come back to press " +
        "anything. Anything left standing goes to the merger's button. When the person giving the order IS " +
        "the merger and already said to merge when it ends (\"terminando pode mergear\", \"mergeia quando " +
        "ficar pronto\"), pass `mergeWhenReady: true`: that order is recorded on the review, so an open " +
        "SUGGESTION no longer holds the automatic merge (blocking items, questions, a missing Approve, a red verification " +
        "still do) — never drop that order and leave the PR waiting for a button. \"…e concluir o card\" = " +
        "`concludeWhenMerged: true`: once merged — by itself, by the button or outside the panel — this card moves to " +
        "done by itself. A review ALREADY running (revisao_ativa) takes the same orders through vibehub_deliver " +
        "(authorized + from + concludeWhenMerged). Both are refused " +
        "(merge_autorizado_de_outro) when the merger is someone else. Refusals carry a code (pessoa_" +
        "desconhecida, revisor_igual_autor, revisor_sem_conta, revisor_sem_github, papel_sem_work, " +
        "revisao_ativa, sem_pr, merge_autorizado_de_outro, ...): tell the user exactly that. Returns " +
        "{ review, phase, roles, next }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        reviewer: z.string().min(1).describe("vibehub username of who reviews (e.g. 'albert')"),
        author: z.string().optional().describe("username of who fixes (the PR assignee). Absent = the dialog's default."),
        coauthor: z.string().optional().describe("username credited as co-author on the fix commits. Absent = nobody."),
        merger: z.string().optional().describe("username of the only person who merges. Absent = who gave the order."),
        pr: z.number().int().positive().optional().describe("the card's PR number. Absent = its only open PR."),
        mergeWhenReady: z.boolean().optional()
          .describe("true = the merger (the one giving the order) already said to merge when the review ends."),
        concludeWhenMerged: z.boolean().optional()
          .describe("true = the same order said to conclude the card once merged: it moves to done by itself."),
      },
    },
    async (a) => {
      try {
        const review = await startReviewByAgent(a.card, {
          reviewer: a.reviewer, author: a.author, coauthor: a.coauthor, merger: a.merger, pr: a.pr,
          mergeWhenReady: a.mergeWhenReady, concludeWhenMerged: a.concludeWhenMerged,
        });
        return ok({
          review: review.id,
          pr: review.prNumber,
          phase: review.phase,
          roles: { reviewer: a.reviewer, author: a.author ?? "(padrão)", coauthor: a.coauthor ?? null, merger: a.merger ?? "(quem deu a ordem)" },
          mergeAuthorized: review.mergeAuthorized === true,
          concludeWhenMerged: cardsToConclude(review).length > 0,
          next: review.mergeAuthorized
            ? "tell the user the review started with these roles and the merge order recorded: it merges by itself " +
              "when it ends ready with no blocking item or question (suggestions do not hold it)" +
              (cardsToConclude(review).length > 0 ? ", and then this card moves to done" : "")
            : "tell the user the review started with these roles; it runs by itself and merges by itself " +
              "when it ends ready with nothing open — anything left standing waits for the merger's button",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_attach_prs",
    {
      description:
        "PR REVIEW, asking side: the user asked YOU to review / analyse one or more OPEN pull requests " +
        "(\"revisa os PRs #598 a #601\"). Do NOT review them yourself and do NOT post reviews on GitHub: " +
        "attach them to your card (`card` = YOUR OWN $VIBEHUB_CARD_ID) with this tool. Each PR becomes a line on your card, with its author read " +
        "from GitHub; the user picks the reviewer and the co-author on each line and starts it, and vibehub " +
        "runs the reviewer AI and the author's fixing AI until it is ready to merge. Pass PR numbers (of " +
        "your project's repository) or GitHub PR URLs. Only open PRs of the same repository, not from a " +
        "fork, are attached; the rest comes back in `refused` with the reason. Attaching again is harmless. " +
        "Only when the user says explicitly that YOU review them (\"revisa você mesmo\", \"só me dá sua opinião\") do " +
        "you review by hand, without this tool. " +
        "Returns { attached, refused, next }, or { error }.",
      inputSchema: {
        card: z.string().describe("your own card id — the $VIBEHUB_CARD_ID of this terminal"),
        prs: z.array(z.union([z.number().int().positive(), z.string().min(1).max(300)])).min(1).max(20)
          .describe("PR numbers (598) or GitHub PR URLs"),
      },
    },
    async (a) => {
      try {
        const attachment = await attachPrs(a.card, a.prs);
        const next = attachment.attached.length
          ? "tell the user the PRs are on the card, each with its line: pick the reviewer and the co-author on each " +
            "and press \"Pedir revisão\". Do not review them yourself."
          : "nothing was attached: tell the user why (refused)";
        return ok({ ...attachment, next });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vibehub_diagnose_slowness",
    {
      description:
        "DIAGNOSE A SLOW COMMAND: call it when the user says an order is taking too long, or asks why vibehub is " +
        "slow. ONE reading of about 2 s inside the runner (nothing keeps running afterwards) returns: `machine` " +
        "(CPU split into user/system/iowait/idle and `stealPct` — the share the hosting VPS's hypervisor took away " +
        "—, the container's CPU limit throttling, load, pressure, memory, disk; a field the runner does not " +
        "expose is absent), `cards` (CPU and RAM of each card you can see, 100 = one core, `turnRunning`, and " +
        "`topProcesses`, its 5 heaviest with their age), `orphans` (processes of concluded or deleted cards " +
        "still alive: totals plus the 5 heaviest), `runner` (owner only: processes of no card), `others` " +
        "(totals of everything you may not see: other people's cards, deleted cards, the runner itself) and " +
        "`findings`, the server first, then the cards. Read the findings to the user plainly: `server_steal` " +
        "and `cpu_limit` are the server — nothing to fix in vibehub; `heavy_card` names a card working a turn " +
        "and its processes (tests running); `idle_card_busy` names a card with NO turn running that still " +
        "burns CPU (a dev server, watcher or test left behind — the likely bug); `orphan_processes` and " +
        "`runner_heavy` are leftovers the user may want stopped; `no_runner_bottleneck` means the time went to " +
        "the model or to the turn's own work; `not_measured` says what this runner could not check. It only " +
        "reads: NEVER kill anything without the user's OK. Call it once per question, " +
        "not in a loop. `from` = YOUR OWN $VIBEHUB_CARD_ID.",
      inputSchema: {
        from: z.string().describe("YOUR OWN card id — the $VIBEHUB_CARD_ID of this terminal"),
      },
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      try {
        const person = await personBehind(input.from);
        const cards = await listAllCards();
        const namedCards = (await visibleCards(person, cards)).filter((card) => !cardRegistry.isCentralCard(card));
        const visibleCardIds = new Set(namedCards.map((card) => card.id));
        const snapshot = await readRunnerSnapshot();
        return ok(diagnoseSlowness(snapshot, cards, visibleCardIds, person.role === "owner"));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
