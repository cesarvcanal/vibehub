import { pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
import { config, trustProxyBootWarning } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { logUnownedRejections } from "./utils/processGuards.js";
import { buildServer } from "./server.js";
import { startPauseReconciler, sweepCardUploads, sweepIdleCards } from "./services/board/workspace.js";
import { reconcileStaleWorking } from "./services/board/status.js";
import { clearStaleVoiceCalls } from "./services/board/registry.js";
import { sweepOrphanCardData } from "./services/board/purge.js";
import { sweepDoneCards, DONE_SWEEP_INTERVAL_MS } from "./services/board/retention.js";
import { checkStatusHookReach } from "./runtime/runner.js";
import { startOutboxFlusher } from "./services/board/outbox.js";
import { startWebhookDispatcher } from "./services/webhooks/subscriptions.js";
import { startReviewOrchestrator } from "./services/review/orchestrator.js";
import { startMergeOrders } from "./services/review/mergeOrder.js";
import { startPlatformFailureWatch } from "./services/platformFailures/watch.js";
import { startCardWaitWatch } from "./services/waits/waits.js";
import { startRunnerReaper } from "./services/reaper/reaper.js";
import { startTmpSweep } from "./services/reaper/tmpSweep.js";
import { pruneStaleInflightOwners, startInflightOwnerHeartbeat } from "./services/sdk/inflight.js";
import { handOffSdkOnShutdown, resumeAfterDriverCrash, resumeInterruptedTurns } from "./services/sdk/resume.js";
import { watchAccountRefusals } from "./services/sdk/backupAccountSwitch.js";
import { backfillPendingQuestions } from "./services/sdk/pendingQuestion.js";
import { onDriverCrashWithWork } from "./services/sdk/manager.js";
import { restartSessionsIfSpecChanged } from "./services/board/sessionSpec.js";

/**
 * How often the idle sweep runs. Not the threshold — that is `idleHibernateMinutes` in settings and
 * is measured in hours; this is only the resolution at which we notice, and five minutes of extra
 * life on a terminal nobody has touched since lunch costs nothing.
 *
 * It lives in `main()` rather than in `buildServer()` on purpose: tests build the server and must
 * not inherit a timer that kills sessions underneath them.
 */
const IDLE_SWEEP_MS = 5 * 60_000;

function startIdleSweep(): NodeJS.Timeout {
  // The status hooks are the board's only window into a card working in the terminal; check at boot
  // (and on every sweep) that the runner can reach them, so a broken public URL is a loud log line
  // instead of cards silently hibernated mid-task.
  void checkStatusHookReach();
  const timer = setInterval(() => {
    void checkStatusHookReach();
    // A lost Stop hook leaves the loader on an idle card forever; the runner settles it.
    void reconcileStaleWorking().catch((err: unknown) => {
      logger.warn({ err }, "stale `working` reconciliation failed — retried on the next sweep");
    });
    void sweepIdleCards().catch((err: unknown) => {
      // Best-effort by design: a runner that is down means the sweep waits five more minutes.
      logger.warn({ err }, "idle sweep failed — no card was hibernated this pass");
    });
  }, IDLE_SWEEP_MS);
  // The sweep must never be the reason the process stays alive.
  timer.unref?.();
  return timer;
}

/**
 * How often the uploads sweep runs. ONCE A DAY, because what it deletes is six months old: there is
 * no version of this that needs to be prompt, and every pass is a docker exec into the runner.
 */
const UPLOAD_SWEEP_MS = 24 * 60 * 60_000;

/**
 * The attached images that nobody can have wanted for six months (see `UPLOAD_RETENTION_DAYS`).
 * Runs once at boot too: an install that is restarted more often than daily would otherwise never
 * sweep at all.
 */
function startUploadSweep(): NodeJS.Timeout {
  void sweepCardUploads();
  const timer = setInterval(() => void sweepCardUploads(), UPLOAD_SWEEP_MS);
  timer.unref?.();
  return timer;
}

/**
 * How often the orphan sweep runs. HOURLY: besides data nobody can reach any more, it collects the
 * temp files of deleted cards (`/tmp/vibehub/<id>`), and a full /tmp stops every card in the runner.
 */
const ORPHAN_SWEEP_MS = 60 * 60_000;

/**
 * The backstop of the card purge (services/board/purge.ts): artifacts of cards that NO LONGER
 * EXIST — a conversation left by a delete that could not reach the runner, and everything the
 * deletes from before the purge existed left behind. Runs once at boot and then hourly.
 */
function startOrphanSweep(): NodeJS.Timeout {
  void sweepOrphanCardData();
  const timer = setInterval(() => void sweepOrphanCardData(), ORPHAN_SWEEP_MS);
  timer.unref?.();
  return timer;
}

/**
 * The cards nobody has touched in `done` for a day (see `DONE_RETENTION_DAYS`): purged, not
 * hidden — with their worktree, their branch, their uploads and their conversation. Runs once at
 * boot and then HOURLY (`DONE_SWEEP_INTERVAL_MS`), so the countdown on the card holds; the pass is
 * capped and logged.
 */
function startDoneRetentionSweep(): NodeJS.Timeout {
  void sweepDoneCards();
  const timer = setInterval(() => void sweepDoneCards(), DONE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

async function main(): Promise<void> {
  logUnownedRejections();
  await mkdir(config.dataDir, { recursive: true });
  const app = await buildServer();
  // The outbox backstop. Started HERE and not in buildServer(): tests build servers by the dozen
  // and none of them wants a timer poking at a runner.
  startOutboxFlusher();
  // MCP Events webhook deliveries (services/webhooks): same reasoning — a test drives its own passes.
  startWebhookDispatcher();
  // PR review: the end of a turn of a review card (or of the author's) without the round's tool becomes a
  // reminder and, the second time, an impasse. Same reason as the others: a test that starts the app does not inherit the listener.
  startReviewOrchestrator();
  startMergeOrders();
  startPlatformFailureWatch();
  await startCardWaitWatch();
  await clearStaleVoiceCalls();
  await app.listen({ port: config.port, host: config.host });
  const trustWarning = trustProxyBootWarning(config.trustProxy);
  if (trustWarning) logger.warn(trustWarning);
  startIdleSweep();
  // The uploads sweep, for the same reason and in the same place as the others: a test that boots
  // the app must not inherit a timer that deletes files in the runner.
  startUploadSweep();
  // The orphan sweep, same reasoning: a card that was deleted must not leave its conversation or
  // its files on the server, and a delete that failed halfway is collected here.
  startOrphanSweep();
  // The done-card retention, same reasoning again: a card finished six months ago is deleted with
  // everything that belonged to it, and a test that boots the app must not inherit a timer that
  // deletes cards.
  startDoneRetentionSweep();
  // Pending pauses are normally closed by the Stop hook, but a session can go quiet without ever
  // firing one (Claude parked on the "Resume from summary" menu, on a permission question, or
  // killed). This asks the runner about those cards on a timer and finishes the pause — a card in
  // Paused must not be running. Started HERE and not in buildServer, for the same reason as the
  // idle sweep: tests that boot the app must not inherit background work.
  startPauseReconciler();
  // The runner reaper: the backstop against leaked processes inside the runner (orphaned claude
  // and transcript watchers with ppid 1). The primary fixes are the tree-kill and the follow
  // loop's stdin check — this collects whatever slips through, every ten minutes. Started HERE
  // for the same reason as the others: tests must not inherit a timer that kills processes.
  startRunnerReaper();
  startTmpSweep();
  // A deploy that changed what a session is born with (env, flags) restarts the board's sessions,
  // staggered: idle now, working when they go idle. Fire-and-forget, after listen. See sessionSpec.ts.
  void restartSessionsIfSpecChanged();
  // This process's heartbeat: while it beats, the markers this process signs are LIVE turns — the
  // sweep of the new container in a blue/green deploy waits instead of resuming them.
  startInflightOwnerHeartbeat();
  void pruneStaleInflightOwners();
  // Native chat turns interrupted by the LAST deploy (the back dies, the drivers — its children — die
  // with it): the sweep finds the durable markers, writes the system line in the card's chat and resumes
  // the turn automatically (once, never in a loop). After listen, fire-and-forget: accepting connections
  // does not wait for the runner. See services/sdk/resume.ts.
  void resumeInterruptedTurns().then((summary) => {
    if (summary.resumed.length > 0 || summary.noted.length > 0) {
      logger.info({ resumed: summary.resumed.length, noted: summary.noted.length }, "sdk boot resume done");
    }
  });
  // The cards whose last turn ended in a question for the person BEFORE this server knew how to read
  // one: the stamp comes now, not on the next turn (see services/sdk/pendingQuestion.ts).
  void backfillPendingQuestions().then((stamped) => {
    if (stamped > 0) logger.info({ stamped }, "cards waiting on a question to the person marked");
  });
  // …and the driver that DIES on its own with the back still up (OOM, kill, the docker exec that died): the
  // same resume, right away — without this the turn waited for a deploy to come back. See resumeAfterDriverCrash.
  onDriverCrashWithWork((cardId, marker) => { void resumeAfterDriverCrash(cardId, marker); });
  watchAccountRefusals();
  // Graceful shutdown (best effort): a deploy's docker stop sends SIGTERM and gives a few seconds.
  // Closing the drivers' stdin is the clean goodbye (EOF = the driver exits, it goes through the docker exec);
  // the in-flight turn markers STAY on disk — they are what tells the next boot what this shutdown
  // interrupted. Nothing here blocks the exit.
  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info({ signal }, "vibehub shutting down — closing sdk drivers (inflight markers kept)");
    handOffSdkOnShutdown();
    void app.close().finally(() => process.exit(0));
    // The escape hatch: a socket that will not close must not outlive docker's grace window.
    setTimeout(() => process.exit(0), 5_000).unref?.();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  logger.info(
    { port: config.port, dataDir: config.dataDir, runner: config.runner.kind },
    `vibehub listening on http://${config.host}:${config.port}`,
  );
}

/**
 * Was this module the script node was asked to run? URL against URL: a hand-made `file://${argv1}`
 * never matched on Windows (backslashes, drive letter) nor with a space in the path (%20), and the
 * process then exited without a server and without a word.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  return moduleUrl === pathToFileURL(argv1).href;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((err: unknown) => {
    logger.error({ err }, "vibehub failed to start");
    process.exit(1);
  });
}
