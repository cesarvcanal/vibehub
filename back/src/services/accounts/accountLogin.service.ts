import * as registry from "../board/registry.js";
import { sdkManager } from "../sdk/manager.js";
import { DEFAULT_ACCOUNT_SLUG } from "./profiles.js";
import { usageKey, usageService } from "./usage.js";

export const accountLoginService = {
  async assertKnownAccount(slug: string): Promise<void> {
    if (slug === DEFAULT_ACCOUNT_SLUG) return;
    const accountSlug = registry.assertAccountSlug(slug);
    const accounts = await registry.listAccounts();
    if (!accounts.some((account) => account.slug === accountSlug)) throw new Error(`account not found: ${accountSlug}`);
  },

  async confirmLogin(slug: string): Promise<{ loggedIn: boolean }> {
    const loggedIn = await usageService.hasLiveLogin(slug);
    if (!loggedIn) return { loggedIn };
    usageService.forgetAccountUsage(slug);
    const accountCardIds = await accountLoginService.listAccountCardIds(slug);
    for (const cardId of accountCardIds) sdkManager.restoreAccountLogin(cardId);
    return { loggedIn };
  },

  async listAccountCardIds(slug: string): Promise<string[]> {
    const [cards, projects] = await Promise.all([registry.listAllCards(), registry.listProjects()]);
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const accountKey = usageKey(slug);
    return cards
      .filter((card) => {
        const project = projectsById.get(card.projectId);
        return project !== undefined && usageKey(registry.effectiveAccountSlug(card, project)) === accountKey;
      })
      .map((card) => card.id);
  },
};
