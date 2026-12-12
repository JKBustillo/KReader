/** Tolerance (px) for treating a scroll position as "at the edge". */
export const SCROLL_EPSILON_PX = 10;
/** Cooldown (ms) between wheel-driven page turns at a scroll boundary. */
export const WHEEL_THROTTLE_MS = 700;
/** Fraction of the viewport height scrolled per PageUp/PageDown. */
export const PAGE_SCROLL_FRACTION = 0.9;
/** How many PageUp/PageDown steps fast presses may queue ahead of the visible position. */
export const MAX_QUEUED_PAGE_SCROLLS = 2;
/** Scroll speed, in viewport heights per second, while PageUp/PageDown is held. */
export const HELD_PAGE_SCROLL_SCREENS_PER_SEC = 5;
/** Longest frame step (ms) the page scroll accepts, so a stalled frame doesn't jump. */
export const MAX_SCROLL_FRAME_MS = 50;
/** Stiffness (1/s) of the PageUp/PageDown spring: higher reaches the target sooner. */
export const PAGE_SCROLL_SPRING_RATE = 18;
/** Distance (px) from the target under which the page scroll may end. */
export const PAGE_SCROLL_SETTLE_PX = 0.5;
/** Speed (px/s) under which the page scroll may end. */
export const PAGE_SCROLL_SETTLE_SPEED = 20;

/**
 * rootMargin for a thin band across the scroller's vertical center: the page crossing
 * it is the active one. Unlike an intersection-ratio heuristic, it still works for
 * pages several viewports tall, which never reach a high ratio.
 */
export const ACTIVE_PAGE_ROOT_MARGIN = "-50% 0px -49% 0px";

/**
 * e.key with Space mapped to PageDown and Shift+Space to PageUp. Space is left alone
 * on a keyboard-focused button, where it has to press it.
 */
export function readerKeyOf(e: KeyboardEvent): string {
  if (e.key !== " " || e.ctrlKey || e.altKey || e.metaKey) return e.key;
  if (document.activeElement?.matches("button:focus-visible")) return e.key;
  return e.shiftKey ? "PageUp" : "PageDown";
}

export function isAtBottom(el: HTMLElement): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_EPSILON_PX;
}

export function isAtTop(el: HTMLElement): boolean {
  return el.scrollTop <= SCROLL_EPSILON_PX;
}
