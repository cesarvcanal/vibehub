import { assertSafeRemotePath, containerScriptCommand, shQuote } from "../../runtime/host.js";
import { CARD_ID_RE } from "./cardId.js";
import { cardTmpDir } from "./cardTmp.js";
import { TMUX_SERVER_COMM } from "./workspace.js";

export const IDLE_CLEANUP_TIMEOUT_MS = 10 * 60_000;

const SCRIPT_DELIMITER = "VIBEHUB_IDLE_CLEANUP";
const RESULT_MARKER = "VIBEHUB_IDLE_CLEANUP_RESULT";
const OUTCOMES = ["cleaned", "in_use"] as const;

export interface IdleCleanupTarget {
  cardId: string;
  cwd: string;
}

export interface IdleCleanupResult {
  cardId: string;
  outcome: (typeof OUTCOMES)[number];
  dependenciesRemoved: boolean;
  freedBytes: number;
}

function isOutcome(text: string | undefined): text is IdleCleanupResult["outcome"] {
  return (OUTCOMES as readonly string[]).includes(text ?? "");
}

const CLEAN_IDLE_CARD_FUNCTION = [
  "clean_idle_card() {",
  '  local CARD_ID="$1" CARD_CWD="$2" CARD_TMP="$3" FREED_KB=0 DEPENDENCIES_REMOVED=0 PROCESS_ID DEPENDENCY_DIR ENTRY_KB',
  '  while read -r PROCESS_ID; do',
  `    [ "$PROCESS_ID" = 1 ] || [ "$(cat "/proc/$PROCESS_ID/comm" 2>/dev/null)" = ${shQuote(TMUX_SERVER_COMM)} ] && continue`,
  `    printf '${RESULT_MARKER}\\t%s\\tin_use\\t0\\t0\\n' "$CARD_ID"; return 0`,
  '  done < <(grep -lsxzF -e "VIBEHUB_CARD_ID=$CARD_ID" /proc/[0-9]*/environ | cut -d/ -f3)',
  '  if [ -d "$CARD_CWD" ]; then',
  "    while IFS= read -r -d '' DEPENDENCY_DIR; do",
  '      git -C "$CARD_CWD" check-ignore -q -- "$DEPENDENCY_DIR" 2>/dev/null || continue',
  '      [ -z "$(git -C "$CARD_CWD" ls-files -- "$DEPENDENCY_DIR" 2>/dev/null | head -n 1)" ] || continue',
  '      ENTRY_KB=$(du -sxk -- "$DEPENDENCY_DIR" 2>/dev/null | cut -f1)',
  '      rm -rf -- "$DEPENDENCY_DIR" 2>/dev/null || continue',
  "      FREED_KB=$((FREED_KB + ${ENTRY_KB:-0})); DEPENDENCIES_REMOVED=1",
  '    done < <(find "$CARD_CWD" -xdev -name .git -prune -o -type d -name node_modules -prune -print0 2>/dev/null)',
  "  fi",
  '  if [ -d "$CARD_TMP" ]; then',
  '    ENTRY_KB=$(du -sxk -- "$CARD_TMP" 2>/dev/null | cut -f1)',
  '    find "$CARD_TMP" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true',
  "    FREED_KB=$((FREED_KB + ${ENTRY_KB:-0}))",
  "  fi",
  `  printf '${RESULT_MARKER}\\t%s\\tcleaned\\t%s\\t%s\\n' "$CARD_ID" "$DEPENDENCIES_REMOVED" "$FREED_KB"`,
  "}",
];

export function buildIdleCleanupScript(containerName: string, targets: readonly IdleCleanupTarget[]): string {
  const cleanupCalls = targets.map((target) => {
    if (!CARD_ID_RE.test(target.cardId)) throw new Error(`invalid card id for the idle cleanup: '${target.cardId}'`);
    assertSafeRemotePath(target.cwd);
    return `clean_idle_card ${shQuote(target.cardId)} ${shQuote(target.cwd)} ${shQuote(cardTmpDir(target.cardId))}`;
  });
  return [
    "set -e",
    `${containerScriptCommand(containerName, IDLE_CLEANUP_TIMEOUT_MS)} <<'${SCRIPT_DELIMITER}'`,
    "renice -n 19 -p $$ >/dev/null 2>&1 || true",
    "ionice -c 2 -n 7 -p $$ >/dev/null 2>&1 || true",
    ...CLEAN_IDLE_CARD_FUNCTION,
    ...cleanupCalls,
    SCRIPT_DELIMITER,
  ].join("\n");
}

export function parseIdleCleanup(stdout: string): IdleCleanupResult[] {
  return stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((fields) => fields[0] === RESULT_MARKER)
    .map(([, cardId, outcome, dependenciesRemoved, freedKilobytes]) => {
      const kilobytes = Number.parseInt(freedKilobytes ?? "", 10);
      if (!cardId || !CARD_ID_RE.test(cardId) || !isOutcome(outcome) || !Number.isFinite(kilobytes)) {
        throw new Error(`the idle cleanup reported a line it should not: '${[cardId, outcome, dependenciesRemoved, freedKilobytes].join(" ")}'`);
      }
      return { cardId, outcome, dependenciesRemoved: dependenciesRemoved === "1", freedBytes: kilobytes * 1024 };
    });
}
