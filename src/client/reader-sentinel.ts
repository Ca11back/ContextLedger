import { useCallback, useEffect, useState } from 'react';
import { modalOpen } from './shortcuts';

type Direction = 'up' | 'down';

/** How far ahead to check while the reader is actively scrolling. */
const PREFETCH_DISTANCE = 200;
/** Allows the native scroll event to arrive after its wheel, touch or keyboard input. */
const INPUT_WINDOW_MS = 320;

function scrollKey(event: KeyboardEvent): Direction | undefined {
  if (event.key === ' ') {
    if (event.target instanceof Element && event.target.closest('button, summary, a')) return;
    return event.shiftKey ? 'up' : 'down';
  }
  if (['PageUp', 'ArrowUp', 'Home'].includes(event.key)) return 'up';
  if (['PageDown', 'ArrowDown', 'End'].includes(event.key)) return 'down';
}

/** Whether the sentinel is within the prefetch distance of the visible scrollport. */
export function nearRoot(
  node: { top: number; bottom: number },
  root: { top: number; bottom: number },
): boolean {
  return node.bottom >= root.top - PREFETCH_DISTANCE && node.top <= root.bottom + PREFETCH_DISTANCE;
}

/**
 * One reading gesture can advance one page. Each newly watched sentinel needs fresh input,
 * even if it stayed in range across a fetch, resize or programmatic scroll.
 */
export function watchSentinel(
  node: Element,
  load: () => void,
  root: HTMLElement,
  direction: Direction,
): () => void {
  let fired = false;
  let intentUntil = 0;
  let lastTop = root.scrollTop;
  let touchY: number | undefined;
  let draggingScrollbar = false;
  const check = () => {
    if (fired || modalOpen()) return;
    if (nearRoot(node.getBoundingClientRect(), root.getBoundingClientRect())) {
      fired = true;
      load();
    }
  };
  const onInput = (moving: Direction) => {
    intentUntil = moving === direction ? performance.now() + INPUT_WINDOW_MS : 0;
    if (intentUntil) check();
  };
  const onScroll = () => {
    const top = root.scrollTop;
    const moved = direction === 'up' ? top < lastTop : top > lastTop;
    lastTop = top;
    if (moved && (draggingScrollbar || intentUntil > performance.now())) check();
  };
  const onWheel = (event: WheelEvent) => {
    if (!event.defaultPrevented && !event.ctrlKey && event.deltaY)
      onInput(event.deltaY < 0 ? 'up' : 'down');
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey) return;
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable]')
    )
      return;
    const moving = scrollKey(event);
    if (moving) onInput(moving);
  };
  const onTouchStart = (event: TouchEvent) => {
    touchY = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
  };
  const onTouchMove = (event: TouchEvent) => {
    const current = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
    if (current !== undefined && touchY !== undefined && current !== touchY)
      onInput(current > touchY ? 'up' : 'down');
    touchY = current;
  };
  const onPointerDown = (event: PointerEvent) => {
    draggingScrollbar =
      event.target === root &&
      event.clientX >= root.getBoundingClientRect().left + root.clientWidth;
  };
  const onPointerUp = () => {
    draggingScrollbar = false;
  };
  root.addEventListener('scroll', onScroll, { passive: true });
  root.addEventListener('wheel', onWheel, { passive: true });
  root.addEventListener('keydown', onKey);
  root.addEventListener('touchstart', onTouchStart, { passive: true });
  root.addEventListener('touchmove', onTouchMove, { passive: true });
  root.addEventListener('pointerdown', onPointerDown);
  root.ownerDocument.addEventListener('pointerup', onPointerUp);
  root.ownerDocument.addEventListener('pointercancel', onPointerUp);
  return () => {
    root.removeEventListener('scroll', onScroll);
    root.removeEventListener('wheel', onWheel);
    root.removeEventListener('keydown', onKey);
    root.removeEventListener('touchstart', onTouchStart);
    root.removeEventListener('touchmove', onTouchMove);
    root.removeEventListener('pointerdown', onPointerDown);
    root.ownerDocument.removeEventListener('pointerup', onPointerUp);
    root.ownerDocument.removeEventListener('pointercancel', onPointerUp);
  };
}

/** Attach when the edge mounts, or re-arm after the last successful page arrives. */
export function useSentinel({
  enabled,
  load,
  root,
  direction,
}: {
  enabled: boolean;
  load: () => void;
  root: HTMLElement | null;
  direction: Direction;
}) {
  const [node, setNode] = useState<Element | null>(null);
  const ref = useCallback((element: Element | null) => setNode(element), []);
  useEffect(() => {
    if (!node || !root || !enabled) return;
    return watchSentinel(node, load, root, direction);
  }, [node, root, enabled, load, direction]);
  return ref;
}
