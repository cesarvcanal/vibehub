import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import postcss, { type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

/**
 * The shell document.
 *
 * `index.html` is the one file no component test can reach, and it carries the single line that
 * decides whether a phone is usable at all: the viewport. Without `maximum-scale=1` iOS Safari
 * zooms the page in whenever a field is focused — and it does NOT zoom back out when the keyboard
 * closes, which is why the owner ended every message by pinching the page back to size.
 */
const html = readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");

describe("index.html viewport", () => {
  const viewport = /<meta\s+name="viewport"\s+content="([^"]+)"/.exec(html.replace(/\s+/g, " "))?.[1] ?? "";

  it("declares exactly one viewport meta", () => {
    expect(html.match(/name="viewport"/g)).toHaveLength(1);
  });

  it("pins the scale, so a focused input cannot zoom the page", () => {
    expect(viewport).toContain("maximum-scale=1");
  });

  it("still fits the device width and covers the notch", () => {
    expect(viewport).toContain("width=device-width");
    expect(viewport).toContain("initial-scale=1");
    // `viewport-fit=cover` is what `100dvh` measures against on an iPhone.
    expect(viewport).toContain("viewport-fit=cover");
  });
});

describe("index.css com \"reduzir movimento\" ligado no sistema", () => {
  const stylesheet = postcss.parse(readFileSync(path.resolve(__dirname, "../index.css"), "utf8"));

  function readReducedMotionDeclarations(selector: string): string[] {
    const reducedMotion = stylesheet.nodes.find(
      (node): node is AtRule => node.type === "atrule" && node.name === "media" && node.params === "(prefers-reduced-motion: reduce)",
    );
    const rule = reducedMotion?.nodes?.find((node): node is Rule => node.type === "rule" && node.selectors.includes(selector));
    return rule?.nodes.map((declaration) => declaration.toString()) ?? [];
  }

  it("o ícone de carregamento continua girando, para não parecer que o agente travou", () => {
    expect(readReducedMotionDeclarations(".animate-spin")).toEqual([
      "animation-duration: 1s !important",
      "animation-iteration-count: infinite !important",
    ]);
  });

  it("nenhum ícone de carregamento desliga o próprio giro", () => {
    const sourceDir = path.resolve(__dirname, "..");
    const componentFiles = readdirSync(sourceDir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".tsx"));
    const classNames = componentFiles.flatMap((file) => readFileSync(path.join(sourceDir, file), "utf8").match(/"[^"\n]*\banimate-spin\b[^"\n]*"/g) ?? []);

    expect(classNames).not.toHaveLength(0);
    expect(classNames.filter((className) => className.includes("motion-reduce:animate-none"))).toEqual([]);
  });

  it("as outras animações e as transições seguem reduzidas", () => {
    expect(readReducedMotionDeclarations("*")).toEqual([
      "animation-duration: 0.01ms !important",
      "animation-iteration-count: 1 !important",
      "transition-duration: 0.01ms !important",
    ]);
  });
});
