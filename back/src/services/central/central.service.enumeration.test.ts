import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BACK_SOURCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CARD_ENUMERATION_CALL = /\b(?:listAllCards|listCards)\(/g;
const ENUMERATION_DEFINITION = /^export async function (?:listAllCards|listCards)\(/gm;

interface EnumerationPoint {
  file: string;
  enumerations: number;
  centralGuard?: RegExp;
  centralIsTreatedBecause: string;
}

const KNOWN_ENUMERATION_POINTS: EnumerationPoint[] = [
  {
    file: "auth/access.ts", enumerations: 1, centralGuard: /centralLevel\(user, card, shares\)/,
    centralIsTreatedBecause: "visibleCards applies the central access rule, so a project is not reachable through someone else's central",
  },
  {
    file: "routes/board.ts", enumerations: 3, centralGuard: /!registry\.cardRegistry\.isCentralCard\(card\)/,
    centralIsTreatedBecause: "boardCards drops the central from both card listings; wait-target titles go through visibleCards",
  },
  {
    file: "routes/preview.ts", enumerations: 1, centralGuard: /visibleCards\(user, cards\)/,
    centralIsTreatedBecause: "preview ports are scoped by visibleCards",
  },
  {
    file: "mcp/tools.ts", enumerations: 1, centralGuard: /visibleCards\(person, cards\)/,
    centralIsTreatedBecause: "the slowness diagnosis counts every session and names only the cards visibleCards lets the person see",
  },
  {
    file: "services/events/cardEvents.ts", enumerations: 1, centralGuard: /visibleCards\(user, cards\)/,
    centralIsTreatedBecause: "events are heard only on cards visibleCards lets the person see",
  },
  {
    file: "services/board/workspace.ts", enumerations: 6, centralGuard: /if \(cardRegistry\.isCentralCard\(c\)\) return false;/,
    centralIsTreatedBecause:
      "cardsToHibernate never picks it; restarts, the project brain sweep and the identity sweep must reach the central like any session; it never sits in the paused column",
  },
  {
    file: "services/board/idleCleanup.service.ts", enumerations: 1, centralGuard: /\.filter\(\(card\) => !cardRegistry\.isCentralCard\(card\)\)/,
    centralIsTreatedBecause: "selectIdleCards never picks it",
  },
  {
    file: "services/board/retention.ts", enumerations: 1, centralGuard: /\.filter\(\(card\) => !registry\.cardRegistry\.isCentralCard\(card\)\)/,
    centralIsTreatedBecause: "expiredDoneCards never picks it",
  },
  {
    file: "services/maestro/maestro.ts", enumerations: 1, centralGuard: /if \(cardRegistry\.isCentralCard\(card\)\) continue;/,
    centralIsTreatedBecause: "listTerminals hides it from other cards",
  },
  {
    file: "services/maestro/deliver.ts", enumerations: 1, centralGuard: /cardRegistry\.assertNotCentralCard\(card, "delivered"\)/,
    centralIsTreatedBecause: "the delivery refuses the central before the locked-sibling lookup that enumerates the project",
  },
  {
    file: "services/waits/waits.ts", enumerations: 2, centralGuard: /assertNotCentralCard\(target, "awaited by another card"\)/,
    centralIsTreatedBecause: "no wait is ever created with the central as target, so the sweeps of waits never meet one",
  },
  {
    file: "services/board/purge.ts", enumerations: 1, centralGuard: /assertNotCentralCard\(card, "deleted"\)/,
    centralIsTreatedBecause: "purgeCard refuses it; liveCardArtifacts must include the central so the orphan sweep keeps its files",
  },
  {
    file: "services/board/status.ts", enumerations: 1,
    centralIsTreatedBecause: "a lost end-of-turn report is corrected on the central like on any live session",
  },
  {
    file: "services/accounts/accountLogin.service.ts", enumerations: 1,
    centralIsTreatedBecause: "a new account login must reach every session on that account, the central included",
  },
  {
    file: "services/sdk/pendingQuestion.ts", enumerations: 1,
    centralIsTreatedBecause: "a question pending in the central is stamped like in any conversation",
  },
  {
    file: "services/review/orchestrator.ts", enumerations: 2,
    centralIsTreatedBecause: "cards are matched by branch or pull request, and the central never has a pull request: delivery and review refuse it",
  },
  {
    file: "services/review/analysis.ts", enumerations: 2,
    centralIsTreatedBecause: "cards are matched by pull request url, and the central never has one",
  },
  {
    file: "services/import/import.ts", enumerations: 1,
    centralIsTreatedBecause: "an imported session is matched by resume session id and created as a work card",
  },
  {
    file: "services/platformFailures/investigation.ts", enumerations: 1,
    centralIsTreatedBecause: "only investigation cards are looked up, by id",
  },
];

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testkit" ? [] : listSourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function countCardEnumerations(source: string): number {
  const calls = source.match(CARD_ENUMERATION_CALL)?.length ?? 0;
  const definitions = source.match(ENUMERATION_DEFINITION)?.length ?? 0;
  return calls - definitions;
}

function readEnumerationsByFile(): Map<string, { enumerations: number; source: string }> {
  const filesWithEnumerations = listSourceFiles(BACK_SOURCE_DIR)
    .map((path) => {
      const source = readFileSync(path, "utf8");
      return { file: relative(BACK_SOURCE_DIR, path).split(sep).join("/"), source, enumerations: countCardEnumerations(source) };
    })
    .filter((scanned) => scanned.enumerations > 0);
  return new Map(filesWithEnumerations.map((scanned) => [scanned.file, scanned]));
}

describe("todo ponto do back que enumera cards trata a central do projeto", () => {
  it("nenhum arquivo enumera cards sem estar na tabela, e nenhum ganhou uma enumeração nova sem revisão", () => {
    const found = [...readEnumerationsByFile()].map(([file, scanned]) => `${file}: ${scanned.enumerations}`).sort();
    const known = KNOWN_ENUMERATION_POINTS.map((point) => `${point.file}: ${point.enumerations}`).sort();
    expect(found, "enumeração nova de cards: decida o que ela faz com a central e registre em KNOWN_ENUMERATION_POINTS").toEqual(known);
  });

  it.each(KNOWN_ENUMERATION_POINTS.filter((point) => point.centralGuard !== undefined))(
    "$file mantém a proteção da central ($centralIsTreatedBecause)",
    ({ file, centralGuard }) => {
      expect(readEnumerationsByFile().get(file)?.source).toMatch(centralGuard!);
    },
  );

  it("toda linha da tabela diz o que acontece com a central naquele arquivo", () => {
    expect(KNOWN_ENUMERATION_POINTS.filter((point) => point.centralIsTreatedBecause.trim().length < 20)).toEqual([]);
  });
});
