import { getCard, getProject, type Card, type Project } from "../board/registry.js";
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
    return { kind: lookup.kind, pr };
  },

  planLookup(card: Pick<Card, "branch" | "base" | "pushBranch">, project: Pick<Project, "baseBranch">) {
    const isAnalysisCard = card.pushBranch !== undefined;
    if (isAnalysisCard) return null;
    if (card.branch) return { kind: "workBranch" as const, pullFilter: { head: card.branch, base: card.base } };
    if (card.base !== project.baseBranch) {
      return { kind: "sourceBranch" as const, pullFilter: { head: card.base, openOnly: true as const } };
    }
    return null;
  },
};
