import { cardRegistry, type Card } from "../board/registry.js";
import { cardPurgeService } from "../board/purge.js";
import { applySessionChange, prepareCard } from "../board/workspace.js";
import { logger } from "../../utils/logger.js";

export const centralService = {
  async purgeCentrals(centrals: readonly Card[], by?: string): Promise<void> {
    for (const central of centrals) {
      const report = await cardPurgeService.purgeCentral(central.id, by);
      if (report) {
        logger.info(
          { audit: true, action: "central.remove", card: report.card, project: central.projectId, person: central.ownerUserId, by },
          "project central removed: its person is gone or no longer works on the project",
        );
      }
    }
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
