import { fireEvent } from "@testing-library/react";

const SCROLLER_HEIGHT = 200;
const CONVERSATION_HEIGHT = 1_000;

export function setConversationHeight(scroller: HTMLElement, height: number): void {
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: height });
}

export function setScrollMetrics(scroller: HTMLElement): void {
  const position = { top: 0 };
  setConversationHeight(scroller, CONVERSATION_HEIGHT);
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: SCROLLER_HEIGHT });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => position.top,
    set: (top: number) => { position.top = Math.max(0, Math.min(top, scroller.scrollHeight - SCROLLER_HEIGHT)); },
  });
}

export function scrollReaderFromEndTo(scroller: HTMLElement, readerTop: number): void {
  setScrollMetrics(scroller);
  scroller.scrollTop = CONVERSATION_HEIGHT;
  fireEvent.scroll(scroller);
  scroller.scrollTop = readerTop;
  fireEvent.scroll(scroller);
}
