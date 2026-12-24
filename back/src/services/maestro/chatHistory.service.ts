import { config } from "../../config/env.js";
import { assertSafeRemotePath, hostExecutor, shQuote } from "../../runtime/host.js";
import { effectiveAccountSlug, getCardWithProject } from "../board/registry.js";
import { transcriptDirFor } from "./cardSession.js";
import { activityFromTranscript, type ActivityEvent } from "./feed.js";
import { terminalSituation, type TerminalSituation } from "./maestro.js";

export const CHAT_HISTORY_PAGE_DEFAULT = 50;
export const CHAT_HISTORY_PAGE_MAX = 100;
export const CHAT_HISTORY_WINDOW_LINES = 400;
const WINDOW_HEADER = "__VIBEHUB_TRANSCRIPT_WINDOW__";
const READ_TIMEOUT_MS = 30_000;
const CURSOR_PATTERN = /^([A-Za-z0-9-]{1,80}):([1-9][0-9]{0,8})$/;

interface HistoryCursor {
  session: string;
  beforeLine: number;
}

interface TranscriptWindow {
  session: string;
  firstLine: number;
  lines: string[];
}

export interface ChatHistoryPage {
  cardId: string;
  title: string;
  situation: TerminalSituation;
  events: ActivityEvent[];
  nextCursor: string | null;
}

export const chatHistoryService = {
  parseCursor(cursor: string): HistoryCursor {
    const parts = CURSOR_PATTERN.exec(cursor);
    if (!parts) throw new Error("invalid cursor — pass the `nextCursor` of a previous answer exactly as it came");
    return { session: parts[1]!, beforeLine: Number(parts[2]) };
  },

  buildReadWindowScript(containerName: string, transcriptDir: string, cursor: HistoryCursor | undefined): string {
    assertSafeRemotePath(transcriptDir);
    const lastLine = cursor ? cursor.beforeLine - 1 : 0;
    const inner =
      `if [ -n "$2" ]; then f="$1/$2.jsonl"; [ -f "$f" ] || { printf '%s gone\\n' ${WINDOW_HEADER}; exit 0; }; ` +
      `else f=$(ls -1t "$1"/*.jsonl 2>/dev/null | head -1); fi; ` +
      `[ -n "$f" ] || exit 0; ` +
      `total=$(wc -l < "$f" | tr -d ' '); end=$3; ` +
      `if [ "$end" -lt 1 ] || [ "$end" -gt "$total" ]; then end=$total; fi; ` +
      `start=$((end - ${CHAT_HISTORY_WINDOW_LINES} + 1)); [ "$start" -ge 1 ] || start=1; ` +
      `printf '%s %s %s\\n' ${WINDOW_HEADER} "$(basename "$f" .jsonl)" "$start"; ` +
      `[ "$end" -lt "$start" ] || sed -n "\${start},\${end}p" "$f"`;
    return `docker exec ${shQuote(containerName)} sh -c ${shQuote(inner)} _ ${shQuote(transcriptDir)} ${shQuote(cursor?.session ?? "")} ${shQuote(String(lastLine))}`;
  },

  parseWindow(stdout: string): TranscriptWindow | undefined {
    const [header, ...lines] = stdout.split(/\r?\n/);
    const [marker, session, firstLine] = (header ?? "").split(" ");
    if (marker !== WINDOW_HEADER) return undefined;
    if (session === "gone") throw new Error("this cursor belongs to a conversation that no longer exists — read again without `before`");
    const endsWithLineBreak = lines.at(-1) === "";
    return { session: session!, firstLine: Number(firstLine), lines: endsWithLineBreak ? lines.slice(0, -1) : lines };
  },

  pickNewestEvents(window: TranscriptWindow, limit: number): { events: ActivityEvent[]; oldestLine: number } {
    const eventsByLine = window.lines.map((line) => activityFromTranscript(line));
    const countEventsFrom = (position: number): number =>
      eventsByLine.slice(position).reduce((count, lineEvents) => count + lineEvents.length, 0);
    const oldestPositionThatFits = eventsByLine.findIndex((_lineEvents, position) => countEventsFrom(position) <= limit);
    const oldestPosition = oldestPositionThatFits === -1 ? Math.max(0, eventsByLine.length - 1) : oldestPositionThatFits;
    return { events: eventsByLine.slice(oldestPosition).flat().slice(-limit), oldestLine: window.firstLine + oldestPosition };
  },

  async readPage(cardId: string, opts: { before?: string; limit?: number } = {}): Promise<ChatHistoryPage> {
    const { card, project } = await getCardWithProject(cardId);
    const described = { cardId: card.id, title: card.title, situation: terminalSituation(card) };
    const cursor = opts.before === undefined ? undefined : chatHistoryService.parseCursor(opts.before);
    if (cursor?.beforeLine === 1) return { ...described, events: [], nextCursor: null };
    const transcriptDir = transcriptDirFor(project, card, effectiveAccountSlug(card, project));
    const { stdout } = await hostExecutor().runScript(
      chatHistoryService.buildReadWindowScript(config.runner.container, transcriptDir, cursor),
      { timeoutMs: READ_TIMEOUT_MS },
    );
    const window = chatHistoryService.parseWindow(stdout);
    if (!window) return { ...described, events: [], nextCursor: null };
    const { events, oldestLine } = chatHistoryService.pickNewestEvents(window, opts.limit ?? CHAT_HISTORY_PAGE_DEFAULT);
    return { ...described, events, nextCursor: oldestLine > 1 ? `${window.session}:${oldestLine}` : null };
  },
};
