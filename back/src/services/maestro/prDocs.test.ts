import { describe, it, expect } from "vitest";
import {
  validatePrDocs, missingPrSections, canOpenPr, undocumentedOutput, PR_SECTIONS,
} from "./prDocs.js";

/** A body with every section the standard asks for, as an agent following the tool would write it. */
const BODY = [
  "## Contexto", "O deliver abre PRs para os cards.",
  "## Problema identificado", "O corpo saía do --fill: só a lista de commits.",
  "## Objetivo", "Todo PR aberto pelo vibehub chega documentado.",
  "## Solução implementada", "O deliver recebe título, corpo e comentários.",
  "## Detalhamento técnico", "prDocs.ts valida; deliver.ts publica.",
  "## Comportamento esperado", "PR novo sem documentação não abre.",
  "## Impactos", "Quem entrega por outro card precisa pedir a ele.",
  "## Testes e validações", "Executado: vitest de prDocs e deliver.",
  "## Pontos de atenção", "A linha do comentário precisa estar no diff.",
  "## Conformidade com o AGENTS.md", "§14: o corpo tem as dez seções.",
].join("\n\n");

describe("missingPrSections — the description has every section of the standard", () => {
  it("a body with all the sections misses nothing", () => {
    expect(missingPrSections(BODY)).toEqual([]);
  });

  it("names exactly the sections that are not there", () => {
    const body = BODY.replace("## Impactos", "Impactos (sem heading)").replace("## Pontos de atenção", "");
    expect(missingPrSections(body)).toEqual(["Impactos", "Pontos de atenção"]);
  });

  it("the compliance section is required: a body without '## Conformidade' misses it", () => {
    const body = BODY.replace("## Conformidade com o AGENTS.md", "Conformidade (sem heading)");
    expect(missingPrSections(body)).toEqual(["Conformidade com as regras do repositório"]);
  });

  it("accepts any heading level, numbering, bold, accents or their absence, and English headings", () => {
    const body = [
      "# 1. Contexto", "### **Problema**", "## Objetivo:", "## Solucao", "## Technical details",
      "## Expected behavior", "## Impact", "## Tests", "## Pontos de atencao", "## Compliance",
    ].join("\n");
    expect(missingPrSections(body)).toEqual([]);
  });

  it("a section named only in a paragraph does not count: it has to be a heading", () => {
    const flat = PR_SECTIONS.map((s) => `${s.label}: algo`).join("\n");
    expect(missingPrSections(flat)).toEqual(PR_SECTIONS.map((s) => s.label));
  });

  it("one heading counts for ONE section: '## Contexto e problema' does not stand for both", () => {
    const body = BODY.replace("## Contexto", "## Contexto e problema").replace("## Problema identificado", "Problema (sem heading)");
    expect(missingPrSections(body)).toEqual(["Problema identificado"]);
  });

  it("an ambiguous heading goes where it is needed: '## Problema e contexto' + '## Contexto' covers both", () => {
    const body = BODY.replace("## Problema identificado", "## Problema e contexto");
    expect(missingPrSections(body)).toEqual([]);
    const reversed = BODY.replace("## Contexto", "## Problema e contexto").replace("## Problema identificado", "## Contexto");
    expect(missingPrSections(reversed)).toEqual([]);
  });

  it("a # line inside a fenced code block is code, not a heading (``` and ~~~)", () => {
    for (const fence of ["```", "~~~"]) {
      const body = BODY.replace("## Objetivo", `${fence}bash\n# Objetivo\n${fence}`);
      expect(missingPrSections(body), fence).toEqual(["Objetivo"]);
    }
    // after the fence closes, headings count again
    const after = BODY.replace("## Contexto", "```\n# nada\n```\n## Contexto");
    expect(missingPrSections(after)).toEqual([]);
  });

  it("an empty body misses everything", () => {
    expect(missingPrSections("")).toHaveLength(PR_SECTIONS.length);
  });
});

describe("validatePrDocs", () => {
  it("nothing given is valid and empty: an existing PR is reused untouched", () => {
    expect(validatePrDocs({})).toEqual({ ok: true, docs: {} });
    expect(validatePrDocs(undefined)).toEqual({ ok: true, docs: {} });
  });

  it("normalizes: trims and collapses the title to one line", () => {
    const v = validatePrDocs({ title: "  feat(deliver):\n PR documentado  ", body: `\n${BODY}\n` });
    expect(v).toEqual({ ok: true, docs: { title: "feat(deliver): PR documentado", body: BODY } });
  });

  it("a body without the sections is refused, naming what is missing", () => {
    const v = validatePrDocs({ title: "t", body: "## Contexto\nsó isso" });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.problems.join("\n")).toContain("Problema identificado");
    expect(v.problems.join("\n")).toContain("Pontos de atenção");
  });

  it("a blank title or body counts as not sent (MCP clients fill optional fields with \"\"): an open PR is reused", () => {
    expect(validatePrDocs({ title: "   ", body: "" })).toEqual({ ok: true, docs: {} });
  });

  it("refuses sizes past GitHub's limits", () => {
    expect(validatePrDocs({ title: "x".repeat(257) }).ok).toBe(false);
    expect(validatePrDocs({ body: `${BODY}\n${"x".repeat(65_536)}` }).ok).toBe(false);
  });
});

describe("canOpenPr — a NEW pull request opens only fully documented", () => {
  const docs = (d: Parameters<typeof validatePrDocs>[0]) => {
    const v = validatePrDocs(d);
    if (!v.ok) throw new Error(v.problems.join("; "));
    return v.docs;
  };
  it("título e descrição, sem comentários no diff: abre", () => {
    expect(canOpenPr(docs({ title: "t", body: BODY }))).toBe(true);
  });
  it("title or body missing: does not", () => {
    expect(canOpenPr(docs({ body: BODY }))).toBe(false);
    expect(canOpenPr(docs({ title: "t" }))).toBe(false);
  });
  it("the refusal names what is missing and how to send it", () => {
    const out = undocumentedOutput(docs({ title: "t" }));
    expect(out).toContain("falta body");
    expect(out).not.toMatch(/falta.*title/);
    expect(out).not.toContain("comments");
    expect(out).toContain("O push foi feito");
  });
});
