import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { canWorkOnProject, cardLevel, visibleProjects } from "../auth/access.js";
import { findUser, type PublicUser } from "../auth/users.js";
import { boardCardService } from "../services/board/boardCard.service.js";
import { BOARD_COLUMNS, getCard, listProjects, type BoardColumn, type Card, type ShareLevel } from "../services/board/registry.js";
import { definitionRequestService } from "../services/central/definitionRequest.service.js";
import { listTerminals, type TerminalSummary } from "../services/maestro/maestro.js";
import { withNews } from "./externalTools.js";
import { ok, fail } from "./toolResult.js";

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const LISTED_SITUATIONS = ["working", "waiting", "paused", "done", "no session"] as const;
export const TERMINAL_LIST_MAX = 500;

interface TerminalFilters {
  project?: string;
  column?: BoardColumn;
  situation?: (typeof LISTED_SITUATIONS)[number];
  text?: string;
  limit?: number;
}

interface ReachableTerminal {
  terminal: TerminalSummary;
  access: ShareLevel;
  card: Card;
}

async function listReachableProjects(user: PublicUser) {
  const projects = await visibleProjects(user, await listProjects());
  const listed = await Promise.all(projects.map(async (project) => {
    const decider = await definitionRequestService.readDecider(project);
    return {
      id: project.id, name: project.name, repo: project.repoFullName ?? null, baseBranch: project.baseBranch,
      canWork: await canWorkOnProject(user, project.id),
      decider: decider?.username ?? null,
      defaultAccountSlug: project.defaultAccountSlug ?? null,
      position: project.position,
      createdAt: project.createdAt,
    };
  }));
  return { canCreateCards: listed.some((project) => project.canWork), projects: listed };
}

function matchesTerminalFilters(terminal: TerminalSummary, filters: TerminalFilters): boolean {
  const titlePart = filters.text?.trim().toLowerCase();
  if (filters.column && terminal.column !== filters.column) return false;
  if (filters.situation && terminal.situation !== filters.situation) return false;
  return !titlePart || terminal.title.toLowerCase().includes(titlePart);
}

async function readReachableTerminals(user: PublicUser, filters: TerminalFilters): Promise<ReachableTerminal[]> {
  const matching = (await listTerminals(filters.project)).filter((terminal) => matchesTerminalFilters(terminal, filters));
  const reachable: ReachableTerminal[] = [];
  for (const terminal of matching) {
    if (reachable.length === (filters.limit ?? TERMINAL_LIST_MAX)) break;
    const access = await cardLevel(user, terminal.cardId);
    const card = access ? await getCard(terminal.cardId) : undefined;
    if (access && card) reachable.push({ terminal, access, card });
  }
  return reachable;
}

async function readWaitTargetTitle(user: PublicUser, card: Card): Promise<string | null> {
  if (!card.waitingFor || !(await cardLevel(user, card.waitingFor.cardId))) return null;
  return (await getCard(card.waitingFor.cardId))?.title ?? null;
}

async function listReachableTerminals(user: PublicUser, filters: TerminalFilters) {
  const reachable = await readReachableTerminals(user, filters);
  const cardsWithReview = await boardCardService.withReviewSummary(reachable.map((entry) => entry.card));
  return await Promise.all(reachable.map(async ({ terminal, access, card }, position) => {
    const cardOwner = card.ownerUserId ? await findUser(card.ownerUserId) : null;
    const reviewed = cardsWithReview[position]!;
    return {
      ...terminal,
      access,
      model: card.model ?? null,
      effort: card.effort ?? null,
      owner: cardOwner?.username ?? null,
      ownedByYou: card.ownerUserId === user.id,
      review: reviewed.review ?? null,
      reviews: reviewed.reviews ?? (reviewed.review ? [reviewed.review] : []),
      waitingFor: card.waitingFor?.cardId ?? null,
      waitTargetTitle: await readWaitTargetTitle(user, card),
    };
  }));
}

export function registerBoardListingTools(server: McpServer, user: PublicUser): void {
  server.registerTool(
    "vibehub_list_projects",
    {
      description:
        "List the projects you can reach on the vibehub board. A card always belongs to a project: use the `id` here to create " +
        "a card or to filter terminals. `canCreateCards` says whether this account may create cards in at least one of them " +
        "(the owner in all, a member in the projects shared with them to work on). Each project: `id`, `name`, `repo` " +
        "(owner/name on GitHub, null = no repository), `baseBranch` (where its cards are cut from), `canWork` (true = you may " +
        "create cards and start work in THIS project; false = you only see cards shared with you), `decider` (username of who " +
        "answers this project's definition requests, null = nobody), `defaultAccountSlug` (the Claude account its cards run on " +
        "by default, null = the install's default), `position` (order on the board's sidebar) and `createdAt` (epoch ms).",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return await withNews(user, ok(await listReachableProjects(user)));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );

  server.registerTool(
    "vibehub_list_terminals",
    {
      description:
        "List the cards (terminals) you can reach. Each card is a real Claude Code terminal with its " +
        "own session, worktree and branch. Each entry: `cardId`, `title`, `projectId`, `project` (its name), " +
        "`column`, `base` (the branch the card was cut from, where its PR goes), `status` (the board's dot: " +
        "working, waiting or null), `situation` (working/waiting/paused/done/no session), `liveSession` " +
        "(the session is open), `declaredState` and `declaredSummary` (what the card's agent last reported " +
        "about its work, null when nothing), `humanActive` (a person typed in that card in the last minutes), " +
        "`updatedAt` (epoch ms of its last change) and your `access` (work = you can send/open/move/deliver; " +
        "view = read only). Also `model` and `effort` (the Claude model and reasoning level pinned on the card, null = the " +
        "account's default), `owner` (username of who created the card, null = nobody) and `ownedByYou`, `review` (the most " +
        "recent PR review the card follows, null = none: `id`, `prNumber`, `phase` reviewing/fixing/ready/impasse/merged, " +
        "`round`, and when they apply `pendingQuestions` = doubts waiting for a person, `authorWorking`, `mergeGateState` = " +
        "why a ready review is not mergeable yet: running, fixing, failed, conflict, conflictFailed or noVerifyScript), " +
        "`reviews` (the same summary for each PR the card follows, newest first), `waitingFor` (id of the card this one waits " +
        "on before it continues, null = none) and `waitTargetTitle` (that card's title when you reach it). " +
        "situation 'waiting' means its last turn is over — read it. Filters, all optional and combined: `project` " +
        "(id or part of the name), `column`, `situation`, `text` (part of the title). `limit` cuts the list: an answer with " +
        "exactly `limit` entries may have more behind it — narrow the filters.",
      inputSchema: z.strictObject({
        project: z.string().optional().describe("project id, or part of its name. Absent = every project you can reach."),
        column: z.enum(BOARD_COLUMNS as unknown as [BoardColumn, ...BoardColumn[]]).optional().describe("only cards in this board column"),
        situation: z.enum(LISTED_SITUATIONS).optional().describe("only cards in this situation"),
        text: z.string().max(200).optional().describe("only cards whose title contains this text (case ignored)"),
        limit: z.number().int().min(1).max(TERMINAL_LIST_MAX).optional().describe(`how many cards to return at most (default and max ${TERMINAL_LIST_MAX})`),
      }),
      annotations: READ_ONLY,
    },
    async (filters) => {
      try {
        return await withNews(user, ok(await listReachableTerminals(user, filters)));
      } catch (error) {
        return await withNews(user, fail(error));
      }
    },
  );
}
