import { getCard, getProject, type Card, type Project } from "../board/registry.js";
import { cardBranch } from "../board/workspace.js";
import { cardConnectionId } from "../maestro/deliver.js";
import { githubClient, splitRepo } from "./client.js";
import type { CardBranchPr } from "./branchPr.types.js";

export const branchPrService = {
  async readCardBranchPr(cardId: string): Promise<CardBranchPr> {
    const card = await getCard(cardId);
    const project = card ? await getProject(card.projectId) : undefined;
    if (!card || !project) throw new Error("card not found");
    const lookup = branchPrService.planLookup(card, project);
    if (!lookup || !project.repoFullName) return { kind: null };
    const { owner, repo } = splitRepo(project.repoFullName);
    const pr = await githubClient.findPullByHead(await cardConnectionId(card, project), owner, repo, lookup.pullFilter);
    const isListedOnCard = pr !== null && (card.prs ?? []).some((cardPr) => cardPr.url === pr.url);
    return { kind: lookup.kind, pr: isListedOnCard ? null : pr };
  },

  planLookup(card: Pick<Card, "branch" | "base" | "pushBranch" | "worktreeSlug" | "prs">, project: Pick<Project, "baseBranch">) {
    const isAnalysisCard = card.pushBranch !== undefined;
    if (isAnalysisCard) return null;
    const isCutFromSourceBranch = !card.branch && card.base !== project.baseBranch;
    if (isCutFromSourceBranch) {
      return { kind: "sourceBranch" as const, pullFilter: { head: card.base, openOnly: true as const } };
    }
    const workBranch = cardBranch(card);
    const hasDeliveredWorkBranchPr = (card.prs ?? []).some((pr) => !pr.attached && pr.branch === workBranch && pr.base === card.base);
    if (hasDeliveredWorkBranchPr) return null;
    return { kind: "workBranch" as const, pullFilter: { head: workBranch, base: card.base } };
  },
};
