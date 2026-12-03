export interface PrDocs {
  title?: string;
  body?: string;
}

export interface CleanPrDocs {
  title?: string;
  body?: string;
}

/**
 * The sections the description must have, as markdown headings. `match` are accent-free, lower-case
 * fragments: a heading counts when its text contains one of them, so "## 7. Impactos", "### Testes e
 * validações" and "## Technical details" all count. English is accepted for repositories written in it.
 */
export const PR_SECTIONS: ReadonlyArray<{ label: string; match: string[] }> = [
  { label: "Contexto", match: ["contexto", "context"] },
  { label: "Problema identificado", match: ["problema", "problem"] },
  { label: "Objetivo", match: ["objetivo", "goal", "objective"] },
  { label: "Solução implementada", match: ["solucao", "solution"] },
  { label: "Detalhamento técnico", match: ["detalhamento tecnico", "technical detail"] },
  { label: "Comportamento esperado", match: ["comportamento esperado", "expected behavio"] },
  { label: "Impactos", match: ["impacto", "impact"] },
  { label: "Testes e validações", match: ["teste", "test"] },
  { label: "Pontos de atenção", match: ["pontos de atencao", "points of attention", "caveat"] },
  { label: "Conformidade com as regras do repositório", match: ["conformidade", "compliance"] },
];

/** GitHub's own limits: a PR title, and a PR body. */
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 65_536;

/** Lower-case, accents stripped, markdown decoration and numbering gone. PURE. */
function normalizeHeading(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[*_`:]/g, "")
    .replace(/^[\s\d.)-]+/, "")
    .trim();
}

/**
 * The markdown headings of a body, normalized. A line inside a fenced code block (``` or ~~~) is code —
 * a `# comment` in a bash sample is not a section. PURE.
 */
function headingsOf(body: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (fence === null) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.+)$/.exec(line)?.[1];
    if (heading !== undefined) out.push(normalizeHeading(heading));
  }
  return out;
}

/**
 * The sections of {@link PR_SECTIONS} that have no heading in `body`, by label. Each heading stands for
 * ONE section ("## Contexto e problema" is not both): a bipartite matching (augmenting paths), so an
 * ambiguous heading goes to the section that needs it — "## Problema e contexto" plus "## Contexto"
 * covers both, whichever comes first. Ten sections and a handful of headings: trivially cheap. PURE.
 */
export function missingPrSections(body: string): string[] {
  const headings = headingsOf(body);
  /** headingOwner[h] = the section heading h stands for. */
  const headingOwner: (number | undefined)[] = headings.map(() => undefined);
  const fits = (section: number, h: number) => PR_SECTIONS[section]!.match.some((m) => headings[h]!.includes(m));
  const assign = (section: number, tried: Set<number>): boolean => {
    for (let h = 0; h < headings.length; h++) {
      if (tried.has(h) || !fits(section, h)) continue;
      tried.add(h);
      const owner = headingOwner[h];
      if (owner === undefined || assign(owner, tried)) {
        headingOwner[h] = section;
        return true;
      }
    }
    return false;
  };
  return PR_SECTIONS.filter((_, section) => !assign(section, new Set())).map((s) => s.label);
}

export function validatePrDocs(docs: PrDocs | undefined): { ok: true; docs: CleanPrDocs } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const clean: CleanPrDocs = {};

  // Blank = not sent: MCP clients fill optional fields with "". A new PR then lacks it (canOpenPr says
  // so); an open PR keeps its text.
  const title = String(docs?.title ?? "").replace(/\s+/g, " ").trim();
  if (title) {
    if (title.length > MAX_TITLE_CHARS) problems.push(`title passa do limite do GitHub (${MAX_TITLE_CHARS} caracteres)`);
    else clean.title = title;
  }

  const body = String(docs?.body ?? "").trim();
  if (body) {
    if (body.length > MAX_BODY_CHARS) problems.push(`body passa do limite do GitHub (${MAX_BODY_CHARS} caracteres)`);
    else {
      const missing = missingPrSections(body);
      if (missing.length) problems.push(`body sem as seções (como headings markdown): ${missing.join(", ")}`);
      else clean.body = body;
    }
  }

  return problems.length ? { ok: false, problems } : { ok: true, docs: clean };
}

export function canOpenPr(docs: CleanPrDocs): boolean {
  return docs.title !== undefined && docs.body !== undefined;
}

/** What a refused opening tells the agent: what is missing and the shape to send it in. PURE. */
export function undocumentedOutput(docs: CleanPrDocs): string {
  const missing = [
    docs.title === undefined ? "title" : null,
    docs.body === undefined ? "body" : null,
  ].filter(Boolean);
  return [
    `PR novo só abre documentado: falta ${missing.join(", ")}. O push foi feito; o PR NÃO foi aberto.`,
    "Chame o vibehub_deliver de novo com:",
    "- title: o título do PR;",
    `- body: markdown com as seções (headings) ${PR_SECTIONS.map((s) => s.label).join(", ")}.`,
  ].join("\n");
}
