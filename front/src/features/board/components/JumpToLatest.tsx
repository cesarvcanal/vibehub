import * as React from "react";
import { ArrowDown } from "lucide-react";
import { animateScrollToBottom } from "@/lib/animateScrollToBottom";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

/**
 * STICKY-BOTTOM + "JUMP TO LATEST" — the standard chat scroll behaviour, shared by the native chat
 * (SdkChatView) and the transcript chat (ChatView):
 *
 *  - at the bottom, the conversation follows new content on its own (sticky);
 *  - scrolled UP, nothing yanks the reader down — a discreet floating arrow appears instead;
 *  - new content arriving while scrolled up puts a "new message" label on the arrow;
 *  - clicking scrolls smoothly to the end; reaching the end hides the button.
 */

/** How close to the end still counts as "at the bottom" (px). */
export const STICK_THRESHOLD_PX = 120;

export interface StickToBottom {
  /** Put this on the scrollable element. */
  scrollerRef: React.MutableRefObject<HTMLDivElement | null>;
  /** Wire to the scroller's onScroll. */
  onScroll: () => void;
  onContentLoad: () => void;
  /** The reader is at (or near) the end. */
  atBottom: boolean;
  /** New content landed while the reader was scrolled up. */
  newSince: boolean;
  /** Scroll to the end (smooth) and re-arm the sticky follow. */
  scrollToBottom: () => void;
}

function jumpToEnd(el: HTMLDivElement, lastScrollTop: React.MutableRefObject<number>): void {
  el.scrollTop = el.scrollHeight;
  lastScrollTop.current = el.scrollTop;
}

/**
 * `content` is whatever changing means "the conversation gained content" (the rows array). While
 * the reader is at the bottom the effect keeps them there; while they are scrolled up it only
 * remembers that something new arrived.
 */
export function useStickToBottom(content: unknown, { smooth = false }: { smooth?: boolean } = {}): StickToBottom {
  const scrollerRef = React.useRef<HTMLDivElement | null>(null);
  const stickRef = React.useRef(true);
  const lastScrollTop = React.useRef(0);
  const [atBottom, setAtBottom] = React.useState(true);
  const [newSince, setNewSince] = React.useState(false);
  const newSinceShown = React.useRef(newSince);
  newSinceShown.current = newSince;
  const first = React.useRef(true);
  const cancelGlide = React.useRef<(() => void) | null>(null);

  const onScroll = React.useCallback((): void => {
    const el = scrollerRef.current;
    if (!el) return;
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    const previousTop = lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    const glidingDown = cancelGlide.current !== null && el.scrollTop >= previousTop;
    const stillFollowing = stickRef.current && (glidingDown || el.scrollTop === previousTop);
    const stuck = nearEnd || stillFollowing;
    stickRef.current = stuck;
    setAtBottom(stuck);
    if (stuck) {
      setNewSince(false);
      return;
    }
    cancelGlide.current?.();
    cancelGlide.current = null;
  }, []);

  const onContentLoad = React.useCallback((): void => {
    const el = scrollerRef.current;
    if (!el || !stickRef.current || cancelGlide.current) return;
    jumpToEnd(el, lastScrollTop);
  }, []);

  const scrollToBottom = React.useCallback((): void => {
    const el = scrollerRef.current;
    if (el) {
      if (typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      else el.scrollTop = el.scrollHeight;
    }
    stickRef.current = true;
    setAtBottom(true);
    setNewSince(false);
  }, []);

  React.useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (el && stickRef.current) {
      cancelGlide.current?.();
      cancelGlide.current = null;
      lastScrollTop.current = el.scrollTop;
      if (smooth && !first.current) {
        const cancel = animateScrollToBottom(el, () => {
          if (cancelGlide.current === cancel) cancelGlide.current = null;
          lastScrollTop.current = el.scrollTop;
        });
        cancelGlide.current = cancel;
        return;
      }
      jumpToEnd(el, lastScrollTop);
      return;
    }
    // Scrolled up: never yank — just note that the conversation moved on (skip the mount pass,
    // which is the replay drawing what was already there).
    if (!first.current && !newSinceShown.current) setNewSince(true);
  }, [content, smooth]);
  React.useEffect(() => {
    first.current = false;
    return () => cancelGlide.current?.();
  }, []);

  return { scrollerRef, onScroll, onContentLoad, atBottom, newSince, scrollToBottom };
}

/**
 * The floating arrow. Render INSIDE a `relative` wrapper around the scroller; it sits just above
 * the composer edge and only exists while the reader is away from the end.
 */
export function JumpToLatest({ stick, className }: { stick: StickToBottom; className?: string }) {
  const t = useT();
  if (stick.atBottom) return null;
  return (
    <button
      type="button"
      data-testid="jump-latest"
      aria-label={t("chat.jumpLatest")}
      onClick={stick.scrollToBottom}
      className={cn(
        "absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border/70",
        "bg-background/95 px-2.5 py-1.5 text-xs text-muted-foreground shadow-md backdrop-blur",
        "hover:text-foreground",
        className,
      )}
    >
      <ArrowDown className="h-3.5 w-3.5" />
      {stick.newSince ? (
        <span data-testid="jump-latest-new" className="font-medium text-foreground">
          {t("chat.newMessage")}
        </span>
      ) : null}
    </button>
  );
}
