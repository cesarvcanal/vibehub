import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { parseAddedLines } from "./addedLines.mjs";

const CONFIG_FILE = join(import.meta.dirname, "..", "..", "eslint.config.js");
export const LINTED_EXTENSIONS = ["ts", "tsx", "mts", "cts", "mjs", "cjs", "jsx"];
const LINTED_PATHS = [...LINTED_EXTENSIONS.map((extension) => `:(glob)**/*.${extension}`), ":(glob)*.js"];
const EVERY_LINE = "every-line";
const ALLOWED_MARKDOWN = [
  /^AGENTS\.md$/,
  /^README\.md$/,
  /^SECURITY\.md$/,
  /^\.claude\/CLAUDE\.md$/,
  /^docs\/[^/]+\.md$/,
  /^back\/src\/services\/brain\/personas\/[^/]+\.md$/,
];
const BOARD_DIR = "front/src/features/board/";
const APPROVED_BOARD_FILES = [
  "front/src/features/board/components/CardAccountDialog.component.tsx",
  "front/src/features/board/components/CardWaitNotice.component.stories.tsx",
  "front/src/features/board/components/CardWaitNotice.component.test.tsx",
  "front/src/features/board/components/CardWaitNotice.component.tsx",
  "front/src/features/board/components/ConversationFolder.component.tsx",
  "front/src/features/board/components/ConversationFolders.component.tsx",
  "front/src/features/board/components/ConversationList.component.test.tsx",
  "front/src/features/board/components/ConversationList.component.tsx",
  "front/src/features/board/components/ConversationNotices.component.test.tsx",
  "front/src/features/board/components/ConversationNotices.component.tsx",
  "front/src/features/board/components/ConversationRow.component.tsx",
  "front/src/features/board/components/ProjectSidebar.component.test.tsx",
  "front/src/features/board/components/ProjectSidebar.component.tsx",
  "front/src/features/board/hooks/useConversationActions.hook.ts",
  "front/src/features/board/rules/conversation.rule.test.ts",
  "front/src/features/board/rules/conversation.rule.ts",
];
const NAMED_SOURCE_DIRS = ["back/src/", "front/src/"];
const CODE_EXTENSIONS = [...LINTED_EXTENSIONS, "js"];
const COMPONENT_EXTENSIONS = ["tsx", "jsx"];
const CODE_FILE_NAME = /^(?<stem>[A-Za-z][A-Za-z0-9]*)(?:\.[a-z][A-Za-z0-9]*)*\.(?<extension>[a-z]+)$/;
const FILE_TYPE_TABLE_ROW = /^\| `\.(?<fileType>[a-z]+)` \| /gm;
const ENTRY_POINT_STEMS = ["main", "index"];
const COMPANION_FILE_TYPES = ["test", "stories"];
const FEATURES_DIR = "front/src/features/";
const SHADCN_UI_DIR = "front/src/components/ui/";
const LOCALE_FILE = /^front\/src\/i18n\/[a-z]{2}(?:-[A-Z]{2})?\.ts$/;
const GITMOJI_TABLE_ROW = /^\| (?<emoji>\S+) \| `:[a-z0-9_-]+:` \|/gm;
const VARIATION_SELECTOR = "\u{FE0F}";

function git(repoDir, ...args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: repoDir, encoding: "utf8", maxBuffer: Infinity });
}

function readChangedLines(repoDir, baseRef) {
  const base = git(repoDir, "merge-base", "HEAD", baseRef).trim();
  const diff = git(repoDir, "diff", "-U0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--diff-filter=d", base, "--", ...LINTED_PATHS);
  const untracked = git(repoDir, "ls-files", "-z", "--others", "--exclude-standard", "--", ...LINTED_PATHS)
    .split("\0")
    .filter(Boolean);
  return new Map([...parseAddedLines(diff), ...untracked.map((path) => [path, EVERY_LINE])]);
}

function keepChangedMessages(lintResult, changedLines) {
  const messages = lintResult.messages.filter(
    (message) => message.fatal || changedLines === EVERY_LINE || changedLines.has(message.line),
  );
  return {
    ...lintResult,
    messages,
    suppressedMessages: [],
    errorCount: messages.filter((message) => message.severity === 2).length,
    fatalErrorCount: messages.filter((message) => message.fatal).length,
    warningCount: messages.filter((message) => message.severity === 1).length,
    fixableErrorCount: 0,
    fixableWarningCount: 0,
  };
}

export async function lintChangedLines({ repoDir, baseRef }) {
  const changedLinesByPath = readChangedLines(repoDir, baseRef);
  const pathsWithAddedLines = [...changedLinesByPath].filter(([, lines]) => lines === EVERY_LINE || lines.size > 0);
  if (pathsWithAddedLines.length === 0) return [];
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repoDir, overrideConfigFile: CONFIG_FILE });
  const lintResults = await eslint.lintFiles(pathsWithAddedLines.map(([path]) => path));
  return lintResults
    .map((lintResult) => keepChangedMessages(lintResult, changedLinesByPath.get(relative(repoDir, lintResult.filePath))))
    .filter((lintResult) => lintResult.messages.length > 0);
}

function listAddedFiles(repoDir, baseRef, ...pathspecs) {
  const base = git(repoDir, "merge-base", "HEAD", baseRef).trim();
  const committedOrStaged = git(repoDir, "diff", "-z", "--name-only", "--no-renames", "--diff-filter=A", base, "--", ...pathspecs);
  const untracked = git(repoDir, "ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspecs);
  return [...committedOrStaged.split("\0"), ...untracked.split("\0")].filter(Boolean).sort();
}

function isTestOfExistingFile(repoDir, path) {
  const [testedStem, ...suffixes] = basename(path).split(".");
  if (!suffixes.includes("test")) return false;
  return CODE_EXTENSIONS.some((extension) => existsSync(join(repoDir, dirname(path), `${testedStem}.${extension}`)));
}

export function findNewFilesOutsideBoardArea({ repoDir, baseRef, approvedBoardFiles = APPROVED_BOARD_FILES }) {
  return listAddedFiles(repoDir, baseRef, BOARD_DIR).filter(
    (path) => !approvedBoardFiles.includes(path) && !isTestOfExistingFile(repoDir, path),
  );
}

function isNameExempt(path) {
  return path.startsWith(SHADCN_UI_DIR) || path.endsWith(".d.ts") || LOCALE_FILE.test(path);
}

function readFileTypes(repoDir) {
  const agentsRules = readFileSync(join(repoDir, "AGENTS.md"), "utf8");
  const fileTypes = [...agentsRules.matchAll(FILE_TYPE_TABLE_ROW)].map((row) => row.groups.fileType);
  if (fileTypes.length === 0) throw new Error(`lint: a tabela de sufixos de arquivo (AGENTS.md §2, "Nome de arquivo") não foi encontrada no AGENTS.md`);
  return fileTypes;
}

function parseFileName(path) {
  const [stem, ...dottedParts] = basename(path).split(".");
  const qualifiers = dottedParts.slice(0, -1);
  const isCompanion = COMPANION_FILE_TYPES.includes(qualifiers.at(-1));
  const scenarios = qualifiers.slice(1, isCompanion ? -1 : undefined);
  return { stem, fileType: qualifiers[0], scenarios, isCompanion };
}

function followsNamingConvention(path, fileTypes) {
  const nameParts = CODE_FILE_NAME.exec(basename(path));
  if (!nameParts) return false;
  const isCamelCase = /^[a-z]/.test(nameParts.groups.stem);
  const isComponentFile = COMPONENT_EXTENSIONS.includes(nameParts.groups.extension);
  if (!isCamelCase && !isComponentFile) return false;
  const { stem, fileType, scenarios, isCompanion } = parseFileName(path);
  const isEntryPoint = ENTRY_POINT_STEMS.includes(stem) && fileType === undefined;
  const hasScenarioOnlyOnCompanion = scenarios.length === 0 || isCompanion;
  return isEntryPoint || (fileTypes.includes(fileType) && hasScenarioOnlyOnCompanion);
}

function listAddedFilesToName(repoDir, baseRef, ...pathspecs) {
  return listAddedFiles(repoDir, baseRef, ...pathspecs).filter(
    (path) => CODE_EXTENSIONS.includes(extname(path).slice(1)) && !isNameExempt(path) && !isTestOfExistingFile(repoDir, path),
  );
}

export function findMisnamedFiles({ repoDir, baseRef }) {
  const addedFilesToName = listAddedFilesToName(repoDir, baseRef, ...NAMED_SOURCE_DIRS);
  if (addedFilesToName.length === 0) return [];
  const fileTypes = readFileTypes(repoDir);
  return addedFilesToName.filter((path) => !followsNamingConvention(path, fileTypes));
}

function isInFolderOfItsType(featurePath) {
  const [, typeFolder] = featurePath.split("/");
  const { fileType } = parseFileName(featurePath);
  if (fileType === undefined) return true;
  const expectedFolder = fileType.endsWith("s") ? fileType : `${fileType}s`;
  return typeFolder === expectedFolder;
}

export function findMisplacedFeatureFiles({ repoDir, baseRef }) {
  return listAddedFilesToName(repoDir, baseRef, FEATURES_DIR).filter(
    (path) => !isInFolderOfItsType(path.slice(FEATURES_DIR.length)),
  );
}

function readGitmojisAtBase(repoDir, base) {
  const agentsRules = git(repoDir, "show", `${base}:AGENTS.md`);
  const gitmojis = [...agentsRules.matchAll(GITMOJI_TABLE_ROW)].map((row) => withoutVariationSelector(row.groups.emoji));
  if (gitmojis.length === 0) throw new Error("lint: a tabela de emojis dos commits (AGENTS.md §14) não foi encontrada no AGENTS.md");
  return gitmojis;
}

function withoutVariationSelector(text) {
  return text.replaceAll(VARIATION_SELECTOR, "");
}

export function findCommitsWithoutGitmoji({ repoDir, baseRef }) {
  const base = git(repoDir, "merge-base", "HEAD", baseRef).trim();
  const commitTitles = git(repoDir, "log", "-z", "--no-merges", "--reverse", "--format=%s", `${base}..HEAD`).split("\0").filter(Boolean);
  if (commitTitles.length === 0) return [];
  const gitmojis = readGitmojisAtBase(repoDir, base);
  return commitTitles.filter((title) => !gitmojis.some((gitmoji) => withoutVariationSelector(title).startsWith(`${gitmoji} `)));
}

export function findStrayMarkdown({ repoDir, baseRef }) {
  const base = git(repoDir, "merge-base", "HEAD", baseRef).trim();
  const addedMarkdown = git(repoDir, "diff", "-z", "--name-only", "--no-renames", "--diff-filter=A", base, "--", ":(glob)**/*.md")
    .split("\0")
    .filter(Boolean);
  return addedMarkdown.filter((path) => !ALLOWED_MARKDOWN.some((allowed) => allowed.test(path))).sort();
}
