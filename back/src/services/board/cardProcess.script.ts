import { shQuote } from "../../runtime/host.js";
import { CARD_ID_RE } from "./cardId.js";

export const TMUX_SERVER_COMM = "tmux: server";

export function listCardProcessIdsCommand(cardIds: readonly string[]): string {
  const invalidCardId = cardIds.find((cardId) => !CARD_ID_RE.test(cardId));
  if (invalidCardId !== undefined) throw new Error(`invalid card id for a process lookup: '${invalidCardId}'`);
  const environPatterns = cardIds.map((cardId) => `-e ${shQuote(`VIBEHUB_CARD_ID=${cardId}`)}`).join(" ");
  return (
    `grep -lsxzF ${environPatterns} /proc/[0-9]*/environ | cut -d/ -f3 | ` +
    `while read -r PROCESS_ID; do [ "$PROCESS_ID" = 1 ] || [ "$PROCESS_ID" = "$$" ] || [ "$(cat "/proc/$PROCESS_ID/comm" 2>/dev/null)" = ${shQuote(TMUX_SERVER_COMM)} ] || echo "$PROCESS_ID"; done`
  );
}

export function killCardProcessLines(cardIds: readonly string[]): string[] {
  if (cardIds.length === 0) return [];
  return [
    `CARD_PIDS=$(${listCardProcessIdsCommand(cardIds)})`,
    '[ -n "$CARD_PIDS" ] && kill -TERM $CARD_PIDS 2>/dev/null || true',
    'if [ -n "$CARD_PIDS" ]; then sleep 1; kill -KILL $CARD_PIDS 2>/dev/null || true; fi',
  ];
}
