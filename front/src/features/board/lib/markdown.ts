import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * The markdown layer of a chat message.
 *
 * Two different jobs live here, and keeping them apart is the point:
 *
 *  - An AGENT'S answer is markdown, and is parsed by `react-markdown` + `remark-gfm` (see
 *    `ChatView.tsx`). GFM is not optional for us: Claude writes tables, `~~strike~~` and bare
 *    links constantly, and plain CommonMark renders a table as a paragraph with `|---|---|` in it.
 *  - A USER'S message is NOT markdown. Their asterisks are their asterisks. All it gets is
 *    `linkifyTokens` below, which turns the two link shapes we trust into hrefs and nothing else.
 *
 * Nothing in the chat ever reaches `dangerouslySetInnerHTML`. react-markdown renders React nodes,
 * raw HTML in the source is neutralised by `remarkEscapeHtml`, and every href is filtered through
 * `safeUrl` — an allowlist, so an unknown scheme is never a link by accident.
 */

/**
 * What counts as a clickable link, everywhere a chat message is rendered:
 *  - absolute http(s) URLs (trailing sentence punctuation stays out of the link);
 *  - the panel's own RELATIVE preview paths (`/preview/<port>/…`) — the `vibehub_preview` tool
 *    answers with the path on purpose (it works on every host the panel is reached through), and a
 *    link the agent hands the user must be a link, not text to copy.
 * ONLY these two shapes ever become an href, which is the whole sanitisation story: `javascript:`,
 * `data:` or any other scheme simply never matches, so it can never leave as anything but text.
 *
 * A third shape, `UPLOAD_SOURCE` below, is an attachment: an image becomes the picture itself, any
 * other file (a PDF, a spreadsheet) becomes a chip that opens it.
 */
const PREVIEW_SOURCE = "\\/preview\\/\\d{1,5}\\/(?:[^\\s<>()]*[^\\s<>().,;:!?])?";
const WHOLE_PREVIEW_PATH = new RegExp(`^${PREVIEW_SOURCE}$`);

/**
 * An image the composer uploaded into THIS install's runner.
 *
 * `POST /api/cards/:id/upload` writes it to `/work/.uploads/<cardId>/<stamp>-<name>` and the path
 * is what goes into the message — it is the only form Claude can open, since the uploads live
 * outside the card's worktree. But a path is not a picture: you attached a screenshot, hit Enter,
 * and the bubble came back reading `/work/.uploads/8f3…/1790375978854-image.png`, with no way to
 * see what you had just sent. This shape is the hook that turns those back into the image (see
 * `uploadImageUrl`). Anchored hard — a card id is a uuid and the server sanitises the file name to
 * `[a-z0-9._-]`, so nothing looser than what the upload route itself can produce ever matches.
 */
const UPLOAD_ID_SOURCE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const UPLOAD_FILE_SOURCE = "\\d+-[a-z0-9._-]+\\.[a-z0-9]+";
const UPLOAD_SOURCE = `\\/work\\/\\.uploads\\/${UPLOAD_ID_SOURCE}\\/${UPLOAD_FILE_SOURCE}`;

const LINK_SOURCE = `https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?]|${PREVIEW_SOURCE}`;

export type MdToken =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; value: string }
  | { type: "link"; value: string }
  | { type: "image"; value: string; cardId: string; file: string }
  | { type: "file"; value: string; cardId: string; file: string };

/** `/work/.uploads/<cardId>/<file>` split into its two halves, or `null`. PURE, TOTAL. */
export function parseUploadPath(path: string): { cardId: string; file: string } | null {
  const m = new RegExp(`^${UPLOAD_SOURCE}$`).exec(String(path ?? ""));
  if (!m) return null;
  const parts = m[0].split("/");
  const file = parts.pop() as string;
  const cardId = parts.pop() as string;
  return { cardId, file };
}

export type UploadKind = "image" | "audio" | "pdf" | "spreadsheet" | "document" | "presentation" | "text" | "file";

/**
 * What each upload extension is — the ONE table the chat reads to decide how an attachment shows:
 * a picture, a player (the audio types mirror what the back serves inline), an office document the
 * runner turns into text for a preview, or a card that opens the file. `.csv` is `text` because that
 * is how the panel serves it (inline, as text in a tab), not through the spreadsheet preview.
 */
const UPLOAD_KIND_BY_EXTENSION: Record<string, UploadKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", avif: "image",
  mp3: "audio", ogg: "audio", oga: "audio", opus: "audio", m4a: "audio", aac: "audio", wav: "audio", webm: "audio", flac: "audio",
  pdf: "pdf",
  xlsx: "spreadsheet", xlsm: "spreadsheet", xls: "spreadsheet", ods: "spreadsheet",
  docx: "document", doc: "document", odt: "document",
  pptx: "presentation", ppt: "presentation", odp: "presentation",
  txt: "text", csv: "text", md: "text", json: "text", log: "text",
};

/** What an attachment is, for how the bubble shows it (see the table above). PURE, TOTAL. */
export function uploadKind(file: string): UploadKind {
  const name = String(file ?? "");
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot + 1) : "";
  // Own keys only: `.constructor` is a valid upload name, and the inherited `Object` is not a kind.
  return Object.hasOwn(UPLOAD_KIND_BY_EXTENSION, extension) ? (UPLOAD_KIND_BY_EXTENSION[extension] as UploadKind) : "file";
}

/** Office documents the browser cannot open: the chat shows the runner's text in a preview. PURE, TOTAL. */
export function hasAttachmentPreview(file: string): boolean {
  const kind = uploadKind(file);
  return kind === "spreadsheet" || kind === "document" || kind === "presentation";
}

type UploadToken = Extract<MdToken, { type: "image" | "file" }>;

/**
 * A user's message split into its words and the attachments it ends with. The composer appends the
 * upload paths after the text, and rendering them where they stood put a 300px audio player in the
 * middle of a line of prose; the bubble shows the words first and those attachments in a row of
 * their own, grouped — pictures, then audios, then documents, each group in the order attached — so a
 * wide screenshot does not split the audios from each other. Only the TRAILING run of paths (with
 * the blank lines between them) moves: a path someone wrote mid-sentence ("compare <a> with <b>")
 * stays where it was, so the sentence still reads. PURE, TOTAL.
 */
export function splitAttachments(tokens: readonly MdToken[]): { words: MdToken[]; attachments: UploadToken[] } {
  const isUpload = (t: MdToken): t is UploadToken => t.type === "image" || t.type === "file";
  let tail = tokens.length;
  while (tail > 0) {
    const token = tokens[tail - 1] as MdToken;
    if (!isUpload(token) && !(token.type === "text" && !token.value.trim())) break;
    tail--;
  }
  const order: Partial<Record<UploadKind, number>> = { image: 0, audio: 1 };
  const group = (t: UploadToken) => order[uploadKind(t.file)] ?? 2;
  const attachments = tokens.slice(tail).filter(isUpload).sort((a, b) => group(a) - group(b));
  if (attachments.length === 0) return { words: [...tokens], attachments };
  const words = tokens.slice(0, tail);
  const last = words[words.length - 1];
  if (last?.type === "text") words[words.length - 1] = { type: "text", value: last.value.trimEnd() };
  return { words, attachments };
}

/**
 * Seconds as the player shows them (`1:03`, `1:02:05`), or `null` for a length the browser does not
 * know — an Ogg served without ranges reports `Infinity`, and printing that as `0:00` is what made a
 * two-minute voice note look empty. PURE, TOTAL.
 */
export function formatAudioTime(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const s = String(total % 60).padStart(2, "0");
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Whether an upload name is one the chat shows as a picture. PURE, TOTAL. */
export function isUploadImage(file: string): boolean {
  return uploadKind(file) === "image";
}

/**
 * The name the person attached, without the `<stamp>-` the upload route prefixes it with: the
 * chip reads `contrato.pdf`, not `1793817742302-contrato.pdf`. PURE, TOTAL.
 */
export function uploadDisplayName(file: string): string {
  return String(file ?? "").replace(/^\d+-/, "");
}

/**
 * Where the browser can actually GET that upload: the card-scoped route that reads the file back
 * out of the runner. Same origin, same session cookie, so an `<img src>` simply works. PURE, TOTAL.
 */
export function uploadImageUrl(cardId: string, file: string): string {
  return `/api/cards/${encodeURIComponent(cardId)}/uploads/${encodeURIComponent(file)}`;
}

/**
 * Bare linkification for PLAIN text (a user's own message): text, link and uploaded-file tokens,
 * nothing of markdown is interpreted — a user's asterisks are their asterisks. PURE, TOTAL.
 */
export function linkifyTokens(text: string): MdToken[] {
  const tokens: MdToken[] = [];
  // The upload shape comes FIRST in the alternation: an upload path is not a link, and whichever
  // branch matches at the earliest index wins in JS regex alternation only when it is listed first.
  const pattern = new RegExp(`(${UPLOAD_SOURCE}|${LINK_SOURCE})`, "g");
  let last = 0;
  const source = String(text ?? "");
  for (let m = pattern.exec(source); m; m = pattern.exec(source)) {
    if (m.index > last) tokens.push({ type: "text", value: source.slice(last, m.index) });
    const value = m[1] as string;
    const upload = parseUploadPath(value);
    if (!upload) tokens.push({ type: "link", value });
    else tokens.push({ type: isUploadImage(upload.file) ? "image" : "file", value, ...upload });
    last = m.index + m[0].length;
  }
  if (last < source.length) tokens.push({ type: "text", value: source.slice(last) });
  return tokens;
}

/* ------------------------------------------------------------------ markdown (agent answers) */

/** The slice of mdast this file touches. Loose on purpose — we only read `type`/`value`/`children`. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

/**
 * Raw HTML in the source becomes LITERAL TEXT.
 *
 * react-markdown does not render raw HTML without `rehype-raw`, but its default is to DROP those
 * nodes — and content disappearing silently is its own kind of lie (an agent explaining a `<div>`
 * would watch it vanish mid-sentence). Turning the node into a text node shows exactly what was
 * written, escaped by React on the way out, which is both honest and inert.
 */
export function remarkEscapeHtml() {
  return (tree: MdNode): void => escapeHtml(tree);
}

function escapeHtml(node: MdNode): void {
  const children = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i] as MdNode;
    if (child.type === "html") {
      const value = child.value ?? "";
      // At block level a bare text node has no paragraph to live in; inline it already does.
      children[i] = node.type === "root" ? { type: "paragraph", children: [{ type: "text", value }] } : { type: "text", value };
      continue;
    }
    escapeHtml(child);
  }
}

export interface PanelImage {
  src: string;
  displayName: string;
  canChange: boolean;
}

export interface HastText {
  value?: string;
  children?: HastText[];
}

interface HastNode extends HastText {
  type: string;
  tagName?: string;
  properties?: { href?: string; src?: string; alt?: string };
  children?: HastNode[];
}

export const answerMarkdown = {
  safeUrl(url: string): string {
    const raw = String(url ?? "").trim();
    if (/^https?:\/\/[^\s]/i.test(raw)) return raw;
    if (/^mailto:[^\s]/i.test(raw)) return raw;
    if (WHOLE_PREVIEW_PATH.test(raw)) return raw;
    if (answerMarkdown.readPanelImage(raw)) return raw;
    return "";
  },

  readPanelImage(url: string): PanelImage | null {
    const upload = parseUploadPath(url);
    if (upload) {
      if (!isUploadImage(upload.file)) return null;
      return { src: uploadImageUrl(upload.cardId, upload.file), displayName: uploadDisplayName(upload.file), canChange: false };
    }
    if (!WHOLE_PREVIEW_PATH.test(url)) return null;
    const pathname = url.replace(/[?#].*$/, "");
    const fileName = pathname.slice(pathname.lastIndexOf("/") + 1);
    return isUploadImage(fileName.toLowerCase()) ? { src: url, displayName: fileName, canChange: true } : null;
  },

  imageUrlReadAt(src: string, readAt: number): string {
    const address = src.replace(/#.*$/, "");
    return `${address}${address.includes("?") ? "&" : "?"}vibehub-read=${readAt}`;
  },

  showsPanelImage(text: string): boolean {
    return answerMarkdown.hasPanelImage(answerParser.runSync(answerParser.parse(text)));
  },

  hasPanelImage(node: MdNode): boolean {
    return answerMarkdown.readPanelImage(node.url ?? "") !== null || (node.children ?? []).some(answerMarkdown.hasPanelImage);
  },

  remarkPanelPaths() {
    return (tree: MdNode): void => answerMarkdown.linkPanelPaths(tree);
  },

  linkPanelPaths(node: MdNode): void {
    const children = node.children;
    if (!children) return;
    if (node.type === "link" || node.type === "linkReference") return;
    node.children = children.flatMap((child) => {
      if (child.type === "text") return answerMarkdown.splitPanelPaths(child.value ?? "");
      if (child.type === "inlineCode") return [answerMarkdown.panelPathNode(child.value ?? "", child) ?? child];
      answerMarkdown.linkPanelPaths(child);
      return [child];
    });
  },

  splitPanelPaths(value: string): MdNode[] {
    return value
      .split(new RegExp(`(${UPLOAD_SOURCE}|${PREVIEW_SOURCE})`, "g"))
      .filter((piece) => piece !== "")
      .map((piece) => {
        const text: MdNode = { type: "text", value: piece };
        return answerMarkdown.panelPathNode(piece, text) ?? text;
      });
  },

  panelPathNode(path: string, label: MdNode): MdNode | null {
    if (answerMarkdown.readPanelImage(path)) return { type: "image", url: path };
    return WHOLE_PREVIEW_PATH.test(path) ? { type: "link", url: path, children: [label] } : null;
  },

  rehypeLinkedImages() {
    return (tree: HastNode): void => answerMarkdown.separateLinkedImages(tree);
  },

  separateLinkedImages(node: HastNode): void {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      if (child.tagName === "a") return answerMarkdown.splitLinkedImages(child);
      answerMarkdown.separateLinkedImages(child);
      return [child];
    });
  },

  splitLinkedImages(link: HastNode): HastNode[] {
    const images = answerMarkdown.findImages(link);
    if (images.length === 0) return [link];
    const href = link.properties?.href ?? "";
    const panelImages = images.filter(answerMarkdown.isPanelImageNode);
    const words = answerMarkdown.withoutImages(link);
    const hasWords = answerMarkdown.textOf(words).trim() !== "";
    const opensItsOwnImage = panelImages.some((image) => image.properties?.src === href);
    if (!hasWords && opensItsOwnImage) return panelImages;
    const pageLink = hasWords ? words : { ...link, children: [{ type: "text", value: href }] };
    return [pageLink, ...panelImages.filter((image) => image.properties?.src !== href)];
  },

  findImages(node: HastNode): HastNode[] {
    if (node.tagName === "img") return [node];
    return (node.children ?? []).flatMap(answerMarkdown.findImages);
  },

  isPanelImageNode(image: HastNode): boolean {
    return answerMarkdown.readPanelImage(image.properties?.src ?? "") !== null;
  },

  withoutImages(node: HastNode): HastNode {
    if (!node.children) return node;
    const children = node.children.flatMap((child) => {
      if (child.tagName !== "img") return [answerMarkdown.withoutImages(child)];
      if (answerMarkdown.isPanelImageNode(child)) return [];
      return [{ type: "text", value: child.properties?.alt || child.properties?.src }];
    });
    return { ...node, children };
  },

  textOf(node: HastText): string {
    return node.value ?? (node.children ?? []).map(answerMarkdown.textOf).join("");
  },
};

export const ANSWER_REMARK_PLUGINS = [remarkGfm, remarkBreaks, remarkEscapeHtml, answerMarkdown.remarkPanelPaths];

const answerParser = unified().use(remarkParse).use(ANSWER_REMARK_PLUGINS);
