import { cardRegistry, type Card } from "../board/registry.js";
import { cardPurgeService, type PurgeReport } from "../board/purge.js";
import { applySessionChange, prepareCard } from "../board/workspace.js";
import { logger } from "../../utils/logger.js";

export const centralService = {
  async purgeCentralsOutOfReach(
    candidates: readonly Card[],
    isOutOfReach: (central: Card) => Promise<boolean>,
    by?: string,
  ): Promise<PurgeReport[]> {
    const reports: PurgeReport[] = [];
    for (const candidate of candidates) {
      if (!(await isOutOfReach(candidate))) continue;
      const report = await cardPurgeService.purgeCentral(candidate.id, by);
      if (!report) continue;
      reports.push(report);
      if (report.incomplete.length > 0) continue;
      logger.info(
        { audit: true, action: "central.remove", card: report.card, project: candidate.projectId, person: candidate.ownerUserId, by },
        "project central removed: its person is gone or no longer works on the project",
      );
    }
    return reports;
  },

  purgedCentralsField(reports: readonly PurgeReport[]): { purgedCentrals?: Pick<PurgeReport, "cardId" | "incomplete" | "steps">[] } {
    if (reports.length === 0) return {};
    return { purgedCentrals: reports.map(({ cardId, incomplete, steps }) => ({ cardId, incomplete, steps })) };
  },

  async ensureCentral(input: { projectId: string; userId: string; accountSlug?: string }): Promise<Card> {
    const { card, created, accountBefore } = await cardRegistry.ensureCentralCard(input);
    if (accountBefore) {
      logger.info(
        {
          audit: true, action: "central.account.follow", card: card.worktreeSlug,
          from: accountBefore.accountSlug ?? null, to: card.accountSlug ?? null, by: input.userId,
        },
        "project central moved to the Claude account its person has now",
      );
      await applySessionChange(accountBefore, card, input.userId);
    }
    if (!created) return card;
    logger.info({ audit: true, action: "central.create", card: card.worktreeSlug, project: card.projectId, by: input.userId }, "project central created");
    void prepareCard(card.id, "central.create").catch((error: unknown) => {
      logger.warn(
        { card: card.worktreeSlug, detail: (error as Error).message },
        "pre-provisioning of the new project central failed (best-effort): the first chat connection provisions it",
      );
    });
    return card;
  },
};
