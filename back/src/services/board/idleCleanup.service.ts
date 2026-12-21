import { hostExecutor } from "../../runtime/host.js";
import { config } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { cardRegistry, hasLiveSession, listAllCards, listProjects } from "./registry.js";
import type { Card, IdleCleanupState } from "./registry.js";
import { cardWorkPaths, lastActivityAt } from "./workspace.js";
import { IDLE_CLEANUP_TIMEOUT_MS, buildIdleCleanupScript, parseIdleCleanup } from "./idleCleanup.script.js";
import type { IdleCleanupResult, IdleCleanupTarget } from "./idleCleanup.script.js";

const DAY_MS = 24 * 60 * 60_000;

export const IDLE_CLEANUP_DAYS = 3;
export const IDLE_CLEANUP_MAX_CARDS = 10;
export const IDLE_CLEANUP_INTERVAL_MS = 60 * 60_000;
export const IDLE_CLEANUP_FAILURES_BEFORE_ALERT = 3;

export interface IdleCleanupSummary {
  idleCards: number;
  cleanedCards: number;
  cardsInUse: number;
  noticeFailures: number;
  dependenciesRemoved: number;
  freedBytes: number;
}

type IdleCleanupCandidate = Pick<
  Card,
  "column" | "openedAt" | "pausedAt" | "hibernatedAt" | "idleCleanup" | "statusAt" | "humanActiveAt" | "activityAt" | "central"
>;

export const idleCleanupService = {
  selectIdleCards<T extends IdleCleanupCandidate>(cards: readonly T[], now: number): T[] {
    const silentSince = now - IDLE_CLEANUP_DAYS * DAY_MS;
    return cards
      .filter((card) => !cardRegistry.isCentralCard(card))
      .filter((card) => card.column !== "done" && Boolean(card.openedAt) && !hasLiveSession(card))
      .filter((card) => card.idleCleanup === undefined || card.idleCleanup === "running")
      .filter((card) => lastActivityAt(card) <= silentSince)
      .sort((earlier, later) => lastActivityAt(earlier) - lastActivityAt(later));
  },

  stateAfterPass(result: IdleCleanupResult | undefined, interruptedBefore: boolean): IdleCleanupState | undefined {
    if (result?.outcome !== "cleaned") return interruptedBefore ? "running" : undefined;
    return result.dependenciesRemoved || interruptedBefore ? "dependencies_removed" : "cleaned";
  },

  async cleanIdleCards(now: number = Date.now()): Promise<IdleCleanupSummary> {
    const [cards, projects] = await Promise.all([listAllCards(), listProjects()]);
    const idleCards = idleCleanupService.selectIdleCards(cards, now);
    const targets = idleCards.flatMap((card): Array<IdleCleanupTarget & { interruptedBefore: boolean }> => {
      const project = projects.find((candidate) => candidate.id === card.projectId);
      if (!project) return [];
      return [{ cardId: card.id, cwd: cardWorkPaths(project, card).cwd, interruptedBefore: card.idleCleanup === "running" }];
    });
    if (targets.length === 0) {
      return { idleCards: idleCards.length, cleanedCards: 0, cardsInUse: 0, noticeFailures: 0, dependenciesRemoved: 0, freedBytes: 0 };
    }
    await cardRegistry.saveIdleCleanupStates(targets.map((target) => ({ cardId: target.cardId, state: "running" })));
    const { stdout } = await hostExecutor().runScript(
      buildIdleCleanupScript(config.runner.container, targets, IDLE_CLEANUP_MAX_CARDS),
      { timeoutMs: IDLE_CLEANUP_TIMEOUT_MS },
    );
    const results = parseIdleCleanup(stdout);
    const statesAfterPass = targets.map((target) => ({
      cardId: target.cardId,
      state: idleCleanupService.stateAfterPass(
        results.find((result) => result.cardId === target.cardId),
        target.interruptedBefore,
      ),
    }));
    await cardRegistry.saveIdleCleanupStates(statesAfterPass);
    const cleaned = results.filter((result) => result.outcome === "cleaned");
    const summary: IdleCleanupSummary = {
      idleCards: idleCards.length,
      cleanedCards: cleaned.length,
      cardsInUse: results.filter((result) => result.outcome === "in_use").length,
      noticeFailures: results.filter((result) => result.outcome === "notice_failed").length,
      dependenciesRemoved: statesAfterPass.filter((after) => after.state === "dependencies_removed").length,
      freedBytes: results.reduce((total, result) => total + result.freedBytes, 0),
    };
    logger.info(
      { audit: true, action: "card.idle_cleanup", idleDays: IDLE_CLEANUP_DAYS, ...summary },
      "cards with no session for days had their installed dependencies and temp files removed from the runner",
    );
    return summary;
  },

  startIdleCleanup(intervalMs: number = IDLE_CLEANUP_INTERVAL_MS): () => void {
    const pass = { running: false, consecutiveFailures: 0 };
    const tick = (): void => {
      if (pass.running) return;
      pass.running = true;
      void idleCleanupService
        .cleanIdleCards()
        .then(() => {
          pass.consecutiveFailures = 0;
        })
        .catch((error: unknown) => {
          pass.consecutiveFailures += 1;
          const detail = (error as Error).message;
          if (pass.consecutiveFailures < IDLE_CLEANUP_FAILURES_BEFORE_ALERT) {
            logger.warn({ detail, failures: pass.consecutiveFailures }, "the idle-card cleanup did not run this pass");
            return;
          }
          logger.error(
            { audit: true, action: "card.idle_cleanup_failing", failures: pass.consecutiveFailures, detail },
            "the idle-card cleanup keeps failing — idle cards keep their dependencies and temp files on the runner",
          );
        })
        .finally(() => {
          pass.running = false;
        });
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  },
};
