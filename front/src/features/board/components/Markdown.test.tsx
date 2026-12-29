import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import { ImageViewerProvider } from "@/features/attachments/providers/ImageViewer.provider";
import { Markdown } from "@/features/board/components/ChatView";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}));

// Passthrough with a counter: the render is the real one, and the PARSE count is observable.
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return { ...actual, default: vi.fn(actual.default) };
});

/**
 * The agent's answer, as the person actually sees it.
 *
 * These assert RENDERED structure rather than tokens, because that is where the bug was: the old
 * hand-rolled parser had perfectly good unit tests and still printed `|---|---|` at the user, since
 * it had no concept of a table to have a test for.
 */
describe("Markdown — GFM", () => {
  it("renders a table as a TABLE, separator row and all", () => {
    const text = ["| Filial | Vendas |", "| --- | ---: |", "| CD | 120 |", "| Loja 2 | 80 |"].join("\n");
    const { container } = render(<Markdown text={text} />);

    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(container.querySelectorAll("thead th")).toHaveLength(2);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(screen.getByText("Filial")).toBeInTheDocument();
    expect(screen.getByText("Loja 2")).toBeInTheDocument();
    // The whole point: the pipes and the dashes never reach the screen.
    expect(container.textContent).not.toContain("---");
    expect(container.textContent).not.toContain("|");
  });

  it("honours column alignment from the separator row", () => {
    const text = ["| a | b |", "| :-- | --: |", "| 1 | 2 |"].join("\n");
    const { container } = render(<Markdown text={text} />);
    const headers = container.querySelectorAll("th");
    expect((headers[0] as HTMLElement).style.textAlign).toBe("left");
    expect((headers[1] as HTMLElement).style.textAlign).toBe("right");
  });

  it("puts a wide table in its own horizontal scroller, not the transcript's", () => {
    const { container } = render(<Markdown text={"| a | b |\n| --- | --- |\n| 1 | 2 |"} />);
    const wrapper = container.querySelector("table")?.parentElement;
    expect(wrapper?.className).toContain("overflow-x-auto");
  });

  it("renders ~~strikethrough~~, task lists and bare autolinks — the rest of GFM", () => {
    const { container } = render(
      <Markdown text={"~~cancelado~~\n\n- [x] feito\n- [ ] pendente\n\nvai em https://x.dev/a, ok"} />,
    );
    expect(container.querySelector("del")?.textContent).toBe("cancelado");
    expect(container.querySelectorAll("input[type=checkbox]")).toHaveLength(2);
    const link = container.querySelector("a[href]") as HTMLAnchorElement;
    // Trailing sentence punctuation stays out of the href.
    expect(link.getAttribute("href")).toBe("https://x.dev/a");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("still renders the CommonMark it always did", () => {
    const { container } = render(
      <Markdown text={"## Plano\n\nVou **fazer** assim com `api.ts`:\n\n- um\n- dois\n\n```ts\nconst a = 1;\n```"} />,
    );
    expect(screen.getByText("Plano")).toBeInTheDocument();
    expect(container.querySelector("strong")?.textContent).toBe("fazer");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("pre code")?.textContent).toContain("const a = 1;");
  });

  it("keeps a single newline a line break — a chat is not a document", () => {
    const { container } = render(<Markdown text={"uma linha\noutra linha"} />);
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("renders an unclosed fence as code — the message may still be arriving", () => {
    const { container } = render(<Markdown text={"```\nhalf a diff"} />);
    expect(container.querySelector("pre code")?.textContent).toContain("half a diff");
  });

  it("interprets nothing inside a fence", () => {
    const { container } = render(<Markdown text={"```bash\n# not a heading\n| not | a table |\n```"} />);
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("| not | a table |");
  });

  it("links the panel's own relative preview paths, which GFM's autolink does not", () => {
    const { container } = render(<Markdown text={"no ar em /preview/3100/ — abre aí"} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/preview/3100/");
  });

  it("does not linkify a preview path inside code", () => {
    const { container } = render(<Markdown text={"roda `curl /preview/3100/x` aí"} />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("curl /preview/3100/x");
  });

  it.each([
    ["**`/preview/8791/`**", "/preview/8791/"],
    ["abra `/preview/8791/index.html` no painel", "/preview/8791/index.html"],
  ])("o caminho de preview sozinho entre crases vira link clicável: %s", (text, href) => {
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(container.querySelector("a code")?.textContent).toBe(href);
  });
});

describe("Markdown — imagem que o agente manda", () => {
  const renderAnswer = (text: string) => render(<ImageViewerProvider><Markdown text={text} /></ImageViewerProvider>);
  const imageAddress = (image: HTMLElement) => (image.getAttribute("src") ?? "").replace(/[?&]vibehub-read=\d+$/, "");

  const UPLOAD = "/work/.uploads/63c19710-2b07-4439-8824-1047992d9121/1798496410203-tela.png";
  const UPLOAD_URL = "/api/cards/63c19710-2b07-4439-8824-1047992d9121/uploads/1798496410203-tela.png";

  it.each([
    ["link com palavras", "Centralizei: [ver a nova versão](/preview/4793/longo.png) (atualize).", "/preview/4793/longo.png"],
    ["caminho de preview solto", "ficou assim: /preview/4793/longo.png", "/preview/4793/longo.png"],
    ["caminho de preview entre crases", "ficou assim: `/preview/4793/longo.png`", "/preview/4793/longo.png"],
    ["endereço com versão e extensão maiúscula", "[tela](/preview/4793/longo.PNG?v=2)", "/preview/4793/longo.PNG?v=2"],
    ["imagem em markdown", "![tela](/preview/4793/longo.png)", "/preview/4793/longo.png"],
    ["miniatura que também é link", "[![tela](/preview/4793/longo.png)](/preview/4793/longo.png)", "/preview/4793/longo.png"],
    ["anexo do card em markdown", `![tela](${UPLOAD})`, UPLOAD_URL],
    ["anexo do card como link", `[tela](${UPLOAD})`, UPLOAD_URL],
    ["anexo do card solto", `ficou assim: ${UPLOAD}`, UPLOAD_URL],
    ["anexo do card entre crases", `ficou assim: \`${UPLOAD}\``, UPLOAD_URL],
  ])("aparece na própria resposta: %s", (_shape, text, src) => {
    renderAnswer(text);
    expect(screen.getAllByTestId("chat-image").map(imageAddress)).toEqual([src]);
  });

  it("o link com palavras continua na frase, com a imagem junto", () => {
    renderAnswer("Centralizei: [ver a nova versão](/preview/4793/longo.png)");
    expect(screen.getByRole("link", { name: "ver a nova versão" })).toHaveAttribute("href", "/preview/4793/longo.png");
    expect(screen.getByTestId("chat-image")).toBeInTheDocument();
  });

  it("o clique abre a imagem ampliada com a legenda, sem campo de comentar onde não há conversa", async () => {
    renderAnswer(`![tela centralizada](${UPLOAD})`);
    fireEvent.click(screen.getByTestId("chat-image"));
    expect(await screen.findByTestId("image-viewer-image")).toHaveAttribute("src", UPLOAD_URL);
    expect(screen.getByRole("heading", { name: "tela centralizada" })).toBeInTheDocument();
    expect(screen.queryByTestId("image-viewer-comment")).not.toBeInTheDocument();
  });

  it.each([
    ["![tela](/preview/4793/longo.png)", "tela", "/preview/4793/longo.png"],
    ["[ver a tela](/preview/4793/longo.png)", "ver a tela", "/preview/4793/longo.png"],
    ["/preview/4793/longo.png", "/preview/4793/longo.png", "/preview/4793/longo.png"],
    [`![tela](${UPLOAD})`, "tela", UPLOAD_URL],
  ])("a imagem que não carrega vira um link só: %s", (text, name, href) => {
    renderAnswer(text);
    fireEvent.error(screen.getByTestId("chat-image"));
    expect(screen.queryByTestId("chat-image")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([[name, href]]);
  });

  it.each([
    ["![gráfico](https://fora.dev/pixel.png?d=segredo)", "gráfico", "https://fora.dev/pixel.png?d=segredo"],
    ["![](https://fora.dev/pixel.png)", "https://fora.dev/pixel.png", "https://fora.dev/pixel.png"],
    ["[gráfico](https://fora.dev/pixel.png)", "gráfico", "https://fora.dev/pixel.png"],
  ])("imagem de site externo é link e nunca carrega sozinha: %s", (text, name, href) => {
    const { container } = renderAnswer(text);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
  });

  it.each([
    ["miniatura do painel", "[![tela](/preview/4793/thumb.png)](/preview/4793/pagina.html)", "/preview/4793/pagina.html"],
    ["miniatura do painel que leva a um site", `[![tela](${UPLOAD})](https://fora.dev/pagina)`, "https://fora.dev/pagina"],
  ])("%s que leva a outra página mostra a imagem e o endereço da página", (_shape, text, href) => {
    renderAnswer(text);
    expect(screen.getAllByTestId("chat-image")).toHaveLength(1);
    expect(screen.getByTestId("chat-image").closest("a")).toBeNull();
    expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([[href, href]]);
  });

  it.each([
    ["selo", "[![build](https://img.dev/x.svg)](https://github.com/o/r/actions)", "build"],
    ["selo sem legenda", "[![](https://img.dev/x.svg)](https://github.com/o/r/actions)", "https://img.dev/x.svg"],
    ["selo por referência", "[![build][figura]][pagina]\n\n[figura]: https://img.dev/x.svg\n[pagina]: https://github.com/o/r/actions", "build"],
    ["selo em negrito com texto", "[veja **![build](https://img.dev/x.svg)**](https://github.com/o/r/actions)", "veja build"],
  ])("%s de site externo é um link só, para a página de destino", (_shape, text, name) => {
    const { container } = renderAnswer(text);
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      [name, "https://github.com/o/r/actions"],
    ]);
  });

  it("print refeito no mesmo endereço de preview é buscado de novo na mensagem nova", () => {
    const clock = vi.spyOn(Date, "now");
    onTestFinished(() => clock.mockRestore());
    clock.mockReturnValue(1_000);
    renderAnswer("![antes](/preview/4793/tela.png?v=2)");
    clock.mockReturnValue(2_000);
    renderAnswer("![depois](/preview/4793/tela.png?v=2)");
    const [before, after] = screen.getAllByTestId("chat-image").map((image) => image.getAttribute("src"));
    expect(before).toBe("/preview/4793/tela.png?v=2&vibehub-read=1000");
    expect(after).toBe("/preview/4793/tela.png?v=2&vibehub-read=2000");
  });

  it("página de preview continua link", () => {
    renderAnswer("[abrir](/preview/4793/cadastro.html)");
    expect(screen.getByRole("link", { name: "abrir" })).toBeInTheDocument();
    expect(screen.queryByTestId("chat-image")).not.toBeInTheDocument();
  });

  it("caminho de imagem dentro de bloco de código continua código", () => {
    renderAnswer("```\ncp a.png " + UPLOAD + "\n```");
    expect(screen.queryByTestId("chat-image")).not.toBeInTheDocument();
  });
});

describe("Markdown — safety", () => {
  it("shows raw HTML as inert TEXT instead of running it or swallowing it", () => {
    const { container } = render(<Markdown text={'antes <img src=x onerror="alert(1)"> <b>bold</b> depois'} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    // Swallowing it would be safe but dishonest — the person must see what the agent wrote.
    expect(container.textContent).toContain("<b>bold</b>");
    expect(container.textContent).toContain("onerror");
  });

  it("neutralises a <script> block the same way", () => {
    const { container } = render(<Markdown text={"<script>alert(1)</script>"} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("NEVER produces an href for a hostile scheme — the text survives, the link does not", () => {
    for (const hostile of ["javascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:x", "file:///etc/passwd"]) {
      const { container, unmount } = render(<Markdown text={`[clica](${hostile})`} />);
      expect(container.querySelector("a[href]")).toBeNull();
      expect(container.textContent).toContain("clica");
      unmount();
    }
  });

  it("is TOTAL: an empty or undefined message renders nothing and throws nothing", () => {
    expect(() => render(<Markdown text="" />)).not.toThrow();
    expect(() => render(<Markdown text={undefined as unknown as string} />)).not.toThrow();
  });
});

/**
 * A live chat re-renders its transcript on EVERY streamed token. Markdown is the expensive part of a
 * row (remark parse + the whole plugin chain), and a message that did not change has nothing new
 * to parse — so the same text never reaches the parser twice.
 */
describe("Markdown — custo", () => {
  it("o mesmo texto não é re-parseado quando o pai redesenha", () => {
    const parses = vi.mocked(ReactMarkdown);
    parses.mockClear();
    const { rerender } = render(<Markdown text="**resposta antiga**" />);
    rerender(<Markdown text="**resposta antiga**" />);
    rerender(<Markdown text="**resposta antiga**" />);
    expect(parses).toHaveBeenCalledTimes(1);
    rerender(<Markdown text="**resposta nova**" />);
    expect(parses).toHaveBeenCalledTimes(2);
  });
});

/**
 * The agent hands you a prompt (or a command, a config) inside a fenced block, and THAT block is
 * what you want — not the whole answer around it. Selecting it by hand over a long block is
 * miserable, so each block carries its own copy button, and a toast says it worked.
 */
describe("Markdown — copiar bloco de código", () => {
  const PROMPT = "COMO TRABALHAR\n\n1. NÃO comece codando.\n   Leia o código citado acima.\n2. Commits atômicos.";
  const ANSWER = ["Segue o prompt pro César:", "", "```", PROMPT, "```", "", "Dois avisos sobre o que coloquei aí."].join("\n");
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  // Only the spies THIS describe made are undone — a file-wide console.warn guard added later survives.
  const warnSpies: Array<ReturnType<typeof vi.spyOn>> = [];
  const silenceWarn = () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    warnSpies.push(spy);
    return spy;
  };

  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.dismiss).mockClear();
  });
  afterEach(() => {
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    delete (document as unknown as { execCommand?: unknown }).execCommand;
    // Restored HERE, not at the end of a test body: a failing assertion would skip that line and
    // leave console.warn silenced for every test after it.
    warnSpies.splice(0).forEach((spy) => spy.mockRestore());
  });

  it("copia SÓ o conteúdo do bloco, exatamente como a IA escreveu, e avisa com um toast", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Markdown text={ANSWER} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    // The block, untouched: indentation and blank lines kept, no fences, none of the prose around it.
    expect(writeText).toHaveBeenCalledWith(PROMPT);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied to clipboard", expect.objectContaining({ id: expect.any(String) })));
    // The button itself also confirms, for whoever is not looking at the corner of the screen.
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("cada bloco tem o seu botão e copia o SEU texto", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Markdown text={"```bash\nnpm test\n```\n\nentre eles\n\n```ts\nconst a = 1;\n```"} />);

    const buttons = screen.getAllByRole("button", { name: "Copy code" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1] as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("const a = 1;"));
  });

  it("código inline NÃO ganha botão — é um trecho da frase, não um bloco", () => {
    render(<Markdown text={"rode `npm test` e depois `npm run build`"} />);
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
  });

  it("sem Clipboard API (painel em http), cai no execCommand e ainda copia", async () => {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    let copied = "";
    const execCommand = vi.fn(() => {
      copied = (document.activeElement as HTMLTextAreaElement | null)?.value ?? "";
      return true;
    });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
    render(<Markdown text={"```\nfaz isso\n```"} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
    expect(copied).toBe("faz isso");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied to clipboard", expect.objectContaining({ id: expect.any(String) })));
  });

  it("o fallback devolve o foco a quem tinha — copiar não fecha o teclado do composer", async () => {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => true), configurable: true });
    render(
      <>
        <textarea aria-label="composer" />
        <Markdown text={"```\nfaz isso\n```"} />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "composer" });
    composer.focus();
    const focus = vi.spyOn(composer, "focus");

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(document.activeElement).toBe(composer);
    // Giving focus back must not scroll the page to it (xterm's helper textarea lives off-screen).
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("cliques seguidos substituem o toast em vez de empilhar", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Markdown text={"```\nfaz isso\n```"} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copied" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    const ids = vi.mocked(toast.success).mock.calls.map((call) => (call[1] as { id?: unknown } | undefined)?.id);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
  });

  it("bloco vazio não ganha botão — não há nada para copiar", () => {
    render(<Markdown text={"```\n```"} />);
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
  });

  it("bloco só com espaço em branco ASCII (espaço, tab, CR, form feed, tab vertical) não ganha botão", () => {
    for (const filler of ["   ", "\t\t", "\r", "\f", "\v"]) {
      const { unmount } = render(<Markdown text={["```", "", filler, "```"].join("\n")} />);
      expect(screen.queryByRole("button", { name: "Copy code" }), JSON.stringify(filler)).toBeNull();
      unmount();
    }
  });

  it("bloco com só um caractere Unicode especial (NBSP, BOM, U+202F, U+3000) mantém o botão — ele pode ser o que o bloco entrega", () => {
    // fromCharCode, not literals: an invisible character in the source can be silently normalised away.
    for (const code of [0x00a0, 0xfeff, 0x202f, 0x3000]) {
      const { unmount } = render(<Markdown text={["```", String.fromCharCode(code), "```"].join("\n")} />);
      expect(screen.getByRole("button", { name: "Copy code" }), code.toString(16)).toBeInTheDocument();
      unmount();
    }
  });

  it("falhas seguidas no mesmo bloco substituem o toast de erro — em sequência ou ao mesmo tempo", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await new Promise((r) => setTimeout(r, 0));

    const ids = vi.mocked(toast.error).mock.calls.map((call) => (call[1] as { id?: unknown } | undefined)?.id);
    // One sequential failure, then two simultaneous ones of which only the NEWER speaks.
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeDefined();
    expect(new Set(ids).size).toBe(1);
  });

  it("copiar vários blocos seguidos não empilha 'Copiado' — o toast de sucesso é um só", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    render(<Markdown text={["```", "bloco A", "```", "", "```", "bloco B", "```"].join("\n")} />);
    const [a, b] = screen.getAllByRole("button", { name: "Copy code" });

    fireEvent.click(a as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    fireEvent.click(b as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));

    const ids = vi.mocked(toast.success).mock.calls.map((call) => (call[1] as { id?: unknown } | undefined)?.id);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
  });

  it("no mesmo bloco, o sucesso tira o erro da tela — nunca 'não deu' e 'copiado' juntos", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

    const errorId = (vi.mocked(toast.error).mock.calls[0]?.[1] as { id?: unknown } | undefined)?.id;
    expect(errorId).toBeDefined();
    expect(toast.dismiss).toHaveBeenCalledWith(errorId);
    // …and the success after the failure really lands on the button too.
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("blocos DIFERENTES não apagam o erro um do outro — o erro do A continua à vista", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "bloco A", "```", "", "```", "bloco B", "```"].join("\n")} />);
    const [a, b] = screen.getAllByRole("button", { name: "Copy code" });

    fireEvent.click(a as HTMLElement);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    fireEvent.click(b as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

    const errorId = (vi.mocked(toast.error).mock.calls[0]?.[1] as { id?: unknown } | undefined)?.id;
    const successId = (vi.mocked(toast.success).mock.calls[0]?.[1] as { id?: unknown } | undefined)?.id;
    expect(errorId).toBeDefined();
    expect(successId).not.toBe(errorId);
    expect(toast.dismiss).not.toHaveBeenCalledWith(errorId);
  });

  it("bloco que muda de texto (streaming) e depois copia com sucesso ainda tira da tela o erro que mostrou", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    const { rerender } = render(<Markdown text={["```", "npm te", ""].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));

    rerender(<Markdown text={["```", "npm test", "```"].join("\n")} />); // the same block, finished
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

    const errorId = (vi.mocked(toast.error).mock.calls[0]?.[1] as { id?: unknown } | undefined)?.id;
    expect(errorId).toBeDefined();
    expect(toast.dismiss).toHaveBeenCalledWith(errorId);
  });

  it("um erro logo depois de um sucesso não reaproveita o id que acabou de ser dispensado (o sonner o engoliria na saída)", async () => {
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: "Copied" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));

    const dismissed = vi.mocked(toast.dismiss).mock.calls.map((call) => call[0]);
    const secondErrorId = (vi.mocked(toast.error).mock.calls[1]?.[1] as { id?: unknown } | undefined)?.id;
    expect(secondErrorId).toBeDefined();
    expect(dismissed).not.toContain(secondErrorId);
  });

  it("falhas do mesmo bloco enquanto o texto ainda chega (streaming) não empilham — e o sucesso depois tira o erro", async () => {
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    const { rerender } = render(<Markdown text={["```", "npm te", ""].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));

    rerender(<Markdown text={["```", "npm test", ""].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    const ids = vi.mocked(toast.error).mock.calls.map((call) => (call[1] as { id?: unknown } | undefined)?.id);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]); // one error toast for the block, replaced — not two stacked

    rerender(<Markdown text={["```", "npm test -- --run", "```"].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(toast.dismiss).toHaveBeenCalledWith(ids[0]);
  });

  it("um sucesso atrasado de um texto ANTIGO não apaga o erro do texto novo — o clipboard tem a versão velha", async () => {
    let resolveFirst: () => void = () => {};
    const writeText = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => (resolveFirst = r)))
      .mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    const { rerender } = render(<Markdown text={["```", "npm te", ""].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // "npm te": hangs on a prompt

    rerender(<Markdown text={["```", "npm test", "```"].join("\n")} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // "npm test": fails
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    resolveFirst(); // the OLD text reaches the clipboard
    await new Promise((r) => setTimeout(r, 0));

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.dismiss).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });

  it("depois que o toast de ERRO fecha sozinho, a próxima falha usa um id novo (o sonner engoliria o antigo na saída)", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    const first = vi.mocked(toast.error).mock.calls[0]?.[1] as { id?: unknown; onAutoClose?: () => void } | undefined;
    expect(first?.id).toBeDefined();
    first?.onAutoClose?.(); // sonner closes it on its own timer

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    const second = vi.mocked(toast.error).mock.calls[1]?.[1] as { id?: unknown } | undefined;
    expect(second?.id).toBeDefined();
    expect(second?.id).not.toBe(first?.id);
  });

  it("depois que o 'Copiado' fecha sozinho, o próximo usa um id novo — a cópia seguinte nunca fica sem confirmação", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    render(<Markdown text={["```", "bloco A", "```", "", "```", "bloco B", "```"].join("\n")} />);
    const [a, b] = screen.getAllByRole("button", { name: "Copy code" });

    fireEvent.click(a as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    const first = vi.mocked(toast.success).mock.calls[0]?.[1] as { id?: unknown; onAutoClose?: () => void } | undefined;
    expect(first?.id).toBeDefined();
    first?.onAutoClose?.();

    fireEvent.click(b as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    const second = vi.mocked(toast.success).mock.calls[1]?.[1] as { id?: unknown } | undefined;
    expect(second?.id).toBeDefined();
    expect(second?.id).not.toBe(first?.id);
  });

  it("um sucesso sem erro antes NÃO chama dismiss — nada para tirar da tela, nada para o sonner guardar", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(toast.dismiss).not.toHaveBeenCalled();
  });

  it("arrastar o toast para fechar (onDismiss) também renova o id — de erro e de 'Copiado'", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "bloco A", "```", "", "```", "bloco B", "```"].join("\n")} />);
    const [a, b] = screen.getAllByRole("button", { name: "Copy code" });

    // error: swiped away, then the block fails again → a fresh id
    fireEvent.click(a as HTMLElement);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    const firstError = vi.mocked(toast.error).mock.calls[0]?.[1] as { id?: unknown; onDismiss?: () => void } | undefined;
    expect(firstError?.id).toBeDefined();
    firstError?.onDismiss?.();
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(a as HTMLElement);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    const secondError = vi.mocked(toast.error).mock.calls[1]?.[1] as { id?: unknown } | undefined;
    expect(secondError?.id).not.toBe(firstError?.id);

    // "copied": swiped away, then another block is copied → a fresh id
    fireEvent.click(b as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    const firstCopied = vi.mocked(toast.success).mock.calls[0]?.[1] as { id?: unknown; onDismiss?: () => void } | undefined;
    expect(firstCopied?.id).toBeDefined();
    firstCopied?.onDismiss?.();
    fireEvent.click(b as HTMLElement);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    const secondCopied = vi.mocked(toast.success).mock.calls[1]?.[1] as { id?: unknown } | undefined;
    expect(secondCopied?.id).not.toBe(firstCopied?.id);
  });

  it("um SUCESSO atrasado vale — o texto chegou ao clipboard, mesmo que um clique mais novo tenha falhado", async () => {
    let resolveFirst: () => void = () => {};
    const writeText = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => (resolveFirst = r)))
      .mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // waits on a permission prompt
    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // fails fast
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    resolveFirst(); // permission granted: the block IS on the clipboard

    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("uma FALHA atrasada não desfaz um 'Copiado' mais novo", async () => {
    let rejectFirst: (e: Error) => void = () => {};
    const writeText = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (rejectFirst = reject)))
      .mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // hangs, will fail
    fireEvent.click(screen.getByRole("button", { name: "Copy code" })); // succeeds
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    rejectFirst(new Error("denied"));
    await new Promise((r) => setTimeout(r, 0));

    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("uma falha logo depois de um sucesso tira o 'Copied' do botão", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    silenceWarn();
    render(<Markdown text={["```", "faz isso", "```"].join("\n")} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copied" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });

  it("desmontar no meio da cópia não deixa timer vivo", async () => {
    vi.useFakeTimers();
    try {
      let resolve: () => void = () => {};
      const writeText = vi.fn(() => new Promise<void>((r) => (resolve = r)));
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const { unmount } = render(<Markdown text={"```\nfaz isso\n```"} />);

      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
      unmount();
      resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("quando nada chega ao clipboard, diz que falhou — nunca um 'copiado' mentiroso", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn(() => false), configurable: true });
    const warn = silenceWarn();
    render(<Markdown text={"```\nfaz isso\n```"} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not copy", expect.objectContaining({ id: expect.any(String) })));
    expect(toast.success).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled(); // the console says WHY
  });
});
