import { assertSafeRemotePath, containerScriptCommand, shQuote } from "../../runtime/host.js";
import { CARD_ID_RE } from "./cardId.js";
import { listCardProcessIdsCommand } from "./cardProcess.script.js";
import { cardTmpDir } from "./cardTmp.js";
import { PROJECT_BRAIN_FILE, brainService } from "../brain/brain.js";

export const IDLE_CLEANUP_TIMEOUT_MS = 10 * 60_000;

const SCRIPT_DELIMITER = "VIBEHUB_IDLE_CLEANUP";
const RESULT_MARKER = "VIBEHUB_IDLE_CLEANUP_RESULT";
const OUTCOMES = ["cleaned", "in_use", "notice_failed"] as const;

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

const NOTICE_DELIMITER = "VIBEHUB_IDLE_CLEANUP_NOTICE";

const CLEAN_IDLE_CARD_FUNCTION = [
  "CLEANED_CARDS=0",
  "save_dependencies_notice() {",
  `  local BRAIN_FILE="$1/${PROJECT_BRAIN_FILE}" DRAFT_FILE="$1/${PROJECT_BRAIN_FILE}.idle-cleanup"`,
  '  grep -qxF -- "$DEPENDENCIES_NOTICE_HEADING" "$BRAIN_FILE" 2>/dev/null && return 0',
  `  { printf '%s\\n\\n' "$DEPENDENCIES_NOTICE" > "$DRAFT_FILE"; } 2>/dev/null || { rm -f -- "$DRAFT_FILE" 2>/dev/null; return 1; }`,
  '  if [ -e "$BRAIN_FILE" ] && ! cat -- "$BRAIN_FILE" >> "$DRAFT_FILE" 2>/dev/null; then rm -f -- "$DRAFT_FILE" 2>/dev/null; return 1; fi',
  '  mv -f -- "$DRAFT_FILE" "$BRAIN_FILE" 2>/dev/null && return 0',
  '  rm -f -- "$DRAFT_FILE"',
  "  return 1",
  "}",
  "clean_idle_card() {",
  '  local CARD_ID="$1" CARD_CWD="$2" CARD_TMP="$3" CARD_PROCESS_IDS="$4" FREED_KB=0 DEPENDENCIES_REMOVED=0 NOTICE_FAILED=0 DEPENDENCY_DIR ENTRY_KB',
  '  if [ -n "$CARD_PROCESS_IDS" ]; then',
  `    printf '${RESULT_MARKER}\\t%s\\tin_use\\t0\\t0\\n' "$CARD_ID"; return 0`,
  "  fi",
  '  if [ -d "$CARD_TMP" ]; then',
  '    ENTRY_KB=$(du -sxk -- "$CARD_TMP" 2>/dev/null | cut -f1)',
  '    find "$CARD_TMP" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true',
  "    FREED_KB=$((FREED_KB + ${ENTRY_KB:-0}))",
  "  fi",
  '  if [ -d "$CARD_CWD" ]; then',
  "    while IFS= read -r -d '' DEPENDENCY_DIR; do",
  '      git -C "$(dirname -- "$DEPENDENCY_DIR")" check-ignore -q -- "$DEPENDENCY_DIR" 2>/dev/null || continue',
  '      if [ "$DEPENDENCIES_REMOVED" = 0 ] && ! save_dependencies_notice "$CARD_CWD"; then NOTICE_FAILED=1; break; fi',
  '      ENTRY_KB=$(du -sxk -- "$DEPENDENCY_DIR" 2>/dev/null | cut -f1)',
  "      DEPENDENCIES_REMOVED=1",
  '      rm -rf -- "$DEPENDENCY_DIR" 2>/dev/null || continue',
  "      FREED_KB=$((FREED_KB + ${ENTRY_KB:-0}))",
  '    done < <(find "$CARD_CWD" -xdev -name .git -prune -o -type d -name node_modules -prune -print0 2>/dev/null)',
  "  fi",
  '  if [ "$NOTICE_FAILED" = 1 ]; then',
  `    printf '${RESULT_MARKER}\\t%s\\tnotice_failed\\t0\\t%s\\n' "$CARD_ID" "$FREED_KB"; return 0`,
  "  fi",
  "  CLEANED_CARDS=$((CLEANED_CARDS + 1))",
  `  printf '${RESULT_MARKER}\\t%s\\tcleaned\\t%s\\t%s\\n' "$CARD_ID" "$DEPENDENCIES_REMOVED" "$FREED_KB"`,
  "}",
];

export function buildIdleCleanupScript(
  containerName: string,
  targets: readonly IdleCleanupTarget[],
  maxCleanedCards: number,
): string {
  const cleanupCalls = targets.map((target) => {
    if (!CARD_ID_RE.test(target.cardId)) throw new Error(`invalid card id for the idle cleanup: '${target.cardId}'`);
    assertSafeRemotePath(target.cwd);
    const cleanupArguments = [target.cardId, target.cwd, cardTmpDir(target.cardId)].map(shQuote).join(" ");
    return (
      `[ "$CLEANED_CARDS" -ge ${maxCleanedCards} ] || ` +
      `clean_idle_card ${cleanupArguments} "$(${listCardProcessIdsCommand([target.cardId])})"`
    );
  });
  return [
    "set -e",
    `${containerScriptCommand(containerName, IDLE_CLEANUP_TIMEOUT_MS)} <<'${SCRIPT_DELIMITER}'`,
    "renice -n 19 -p $$ >/dev/null 2>&1 || true",
    "ionice -c 2 -n 7 -p $$ >/dev/null 2>&1 || true",
    `DEPENDENCIES_NOTICE=$(cat <<'${NOTICE_DELIMITER}'`,
    brainService.dependenciesRemovedNotice(),
    NOTICE_DELIMITER,
    ")",
    `DEPENDENCIES_NOTICE_HEADING=$(printf '%s\\n' "$DEPENDENCIES_NOTICE" | head -n 1)`,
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
      const knownFlag = dependenciesRemoved === "0" || dependenciesRemoved === "1";
      if (!cardId || !CARD_ID_RE.test(cardId) || !isOutcome(outcome) || !knownFlag || !Number.isFinite(kilobytes)) {
        throw new Error(`the idle cleanup reported a line it should not: '${[cardId, outcome, dependenciesRemoved, freedKilobytes].join(" ")}'`);
      }
      return { cardId, outcome, dependenciesRemoved: dependenciesRemoved === "1", freedBytes: kilobytes * 1024 };
    });
}
