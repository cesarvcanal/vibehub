import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useFakeAnimationFrames } from "@/test/animationFrames";
import { setConversationHeight, setScrollMetrics } from "@/test/scroller.fixture";
import { useStickToBottom } from "./JumpToLatest";

const CLIENT_HEIGHT = 400;

function fakeScroller() {
  return { scrollHeight: 1_000, scrollTop: 0, clientHeight: CLIENT_HEIGHT };
}

function renderSmoothStick(scroller: ReturnType<typeof fakeScroller>) {
  useFakeAnimationFrames();
  const hook = renderHook(({ content }) => useStickToBottom(content, { smooth: true }), { initialProps: { content: 1 } });
  hook.result.current.scrollerRef.current = scroller as unknown as HTMLDivElement;
  hook.rerender({ content: 1 });
  scroller.scrollTop = scroller.scrollHeight - CLIENT_HEIGHT;
  act(() => hook.result.current.onScroll());
  return hook;
}

describe("useStickToBottom com rolagem suave", () => {
  it("com o leitor no fim, conteúdo novo desce animado até o fim, sem pular de uma vez", () => {
    const scroller = fakeScroller();
    const hook = renderSmoothStick(scroller);
    scroller.scrollHeight = 1_300;
    hook.rerender({ content: 2 });
    expect(scroller.scrollTop).toBe(600);
    act(() => { vi.advanceTimersByTime(100); });
    expect(scroller.scrollTop).toBeGreaterThan(600);
    expect(scroller.scrollTop).toBeLessThan(900);
    act(() => { vi.advanceTimersByTime(600); });
    expect(scroller.scrollTop).toBe(900);
  });

  it("a descida animada ainda longe do fim não solta o leitor do fim", () => {
    const scroller = fakeScroller();
    const hook = renderSmoothStick(scroller);
    scroller.scrollHeight = 2_000;
    hook.rerender({ content: 2 });
    act(() => { vi.advanceTimersByTime(50); });
    act(() => hook.result.current.onScroll());
    expect(scroller.scrollHeight - scroller.scrollTop - CLIENT_HEIGHT).toBeGreaterThan(120);
    expect(hook.result.current.atBottom).toBe(true);
    act(() => { vi.advanceTimersByTime(700); });
    expect(scroller.scrollTop).toBe(1_600);
  });

  it("quem rolou para cima fica onde está: conteúdo novo não desce e marca que chegou mensagem", () => {
    const scroller = fakeScroller();
    const hook = renderSmoothStick(scroller);
    scroller.scrollTop = 100;
    act(() => hook.result.current.onScroll());
    scroller.scrollHeight = 1_300;
    hook.rerender({ content: 2 });
    act(() => { vi.advanceTimersByTime(700); });
    expect(scroller.scrollTop).toBe(100);
    expect(hook.result.current.atBottom).toBe(false);
    expect(hook.result.current.newSince).toBe(true);
  });

  it("rolar para cima no meio da descida para a animação ali", () => {
    const scroller = fakeScroller();
    const hook = renderSmoothStick(scroller);
    scroller.scrollHeight = 2_000;
    hook.rerender({ content: 2 });
    act(() => { vi.advanceTimersByTime(50); });
    act(() => hook.result.current.onScroll());
    scroller.scrollTop -= 200;
    act(() => hook.result.current.onScroll());
    const stoppedAt = scroller.scrollTop;
    act(() => { vi.advanceTimersByTime(700); });
    expect(scroller.scrollTop).toBe(stoppedAt);
  });

  it("a imagem que ganha altura logo que a descida animada termina não solta o leitor do fim", () => {
    const scroller = fakeScroller();
    const hook = renderSmoothStick(scroller);
    scroller.scrollHeight = 1_300;
    hook.rerender({ content: 2 });
    act(() => { vi.advanceTimersByTime(700); });
    scroller.scrollHeight = 1_600;
    act(() => hook.result.current.onScroll());
    expect(hook.result.current.atBottom).toBe(true);
  });
});

describe("useStickToBottom com o leitor rolado para cima", () => {
  it("com o aviso de nova mensagem já aceso, conteúdo novo redesenha a conversa uma vez só", () => {
    const renders = { count: 0 };
    const hook = renderHook(({ content }) => {
      renders.count += 1;
      return useStickToBottom(content);
    }, { initialProps: { content: 1 } });
    const scroller = fakeScroller();
    hook.result.current.scrollerRef.current = scroller as unknown as HTMLDivElement;
    scroller.scrollTop = scroller.scrollHeight - CLIENT_HEIGHT;
    act(() => hook.result.current.onScroll());
    scroller.scrollTop = 0;
    act(() => hook.result.current.onScroll());
    hook.rerender({ content: 2 });
    expect(hook.result.current.newSince).toBe(true);

    const rendersBefore = renders.count;
    hook.rerender({ content: 3 });
    hook.rerender({ content: 4 });

    expect(renders.count - rendersBefore).toBe(2);
    expect(hook.result.current.newSince).toBe(true);
  });
});

describe("useStickToBottom com o conteúdo crescendo entre a rolagem e o aviso dela", () => {
  function renderStickAtBottom() {
    const scroller = document.createElement("div");
    setScrollMetrics(scroller);
    const hook = renderHook(({ content }) => useStickToBottom(content), { initialProps: { content: 1 } });
    hook.result.current.scrollerRef.current = scroller;
    hook.rerender({ content: 2 });
    act(() => hook.result.current.onScroll());
    const bottomTop = () => scroller.scrollHeight - scroller.clientHeight;
    return { scroller, hook, bottomTop };
  }

  type StickHook = ReturnType<typeof renderStickAtBottom>["hook"];

  it("a imagem que ganha altura antes do aviso de rolagem não solta o leitor do fim", () => {
    const { scroller, hook, bottomTop } = renderStickAtBottom();
    setConversationHeight(scroller, 1_050);
    hook.rerender({ content: 3 });
    setConversationHeight(scroller, 1_300);
    act(() => hook.result.current.onScroll());
    expect(hook.result.current.atBottom).toBe(true);

    act(() => hook.result.current.onContentLoad());
    expect(scroller.scrollTop).toBe(bottomTop());

    setConversationHeight(scroller, 1_350);
    hook.rerender({ content: 4 });
    expect(scroller.scrollTop).toBe(bottomTop());
  });

  it.each([
    ["uma linha nova", (hook: StickHook) => hook.rerender({ content: 3 })],
    ["uma imagem que carregou", (hook: StickHook) => act(() => hook.result.current.onContentLoad())],
  ])("quem sobe logo depois de %s descer a conversa é solto do fim e não é puxado", (_growth, follow) => {
    const { scroller, hook } = renderStickAtBottom();
    setConversationHeight(scroller, 1_500);
    follow(hook);
    scroller.scrollTop -= 200;
    act(() => hook.result.current.onScroll());
    expect(hook.result.current.atBottom).toBe(false);

    act(() => hook.result.current.onContentLoad());
    expect(scroller.scrollTop).toBe(1_100);
  });

  type StickScroller = ReturnType<typeof renderStickAtBottom>["scroller"];

  it.each([
    ["abre um bloco longo e desce para ler", (scroller: StickScroller) => {
      scroller.scrollTop += 200;
    }],
    ["interrompe no meio a descida que a seta começou", (scroller: StickScroller, hook: StickHook) => {
      scroller.scrollTop = 100;
      act(() => hook.result.current.onScroll());
      act(() => hook.result.current.scrollToBottom());
      scroller.scrollTop = 1_000;
    }],
    ["volta a uma aba que recebeu respostas escondida e sobe um pouco", (scroller: StickScroller, hook: StickHook) => {
      setConversationHeight(scroller, 0);
      scroller.scrollTop = 0;
      hook.rerender({ content: 3 });
      setConversationHeight(scroller, 2_600);
      scroller.scrollTop = 770;
    }],
  ])("quem %s vê a seta e não é puxado para o fim", (_action, moveReader) => {
    const { scroller, hook } = renderStickAtBottom();
    setConversationHeight(scroller, 2_600);
    moveReader(scroller, hook);
    const readerTop = scroller.scrollTop;
    act(() => hook.result.current.onScroll());
    expect(hook.result.current.atBottom).toBe(false);

    hook.rerender({ content: 4 });
    expect(scroller.scrollTop).toBe(readerTop);
  });
});
