import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export type ReadingStart = { kind: 'anchor'; turn: number } | { kind: 'tail' } | { kind: 'top' };

export function initialStart(t: number | undefined): ReadingStart {
  return t === undefined ? { kind: 'tail' } : { kind: 'anchor', turn: t };
}

export function scrollToReaderItem(box: HTMLElement, item: HTMLElement) {
  box.scrollTop += item.getBoundingClientRect().top - box.getBoundingClientRect().top - 10;
}

/** Hold the first visible interaction in place while earlier pages are inserted. */
function findAnchor(thread: Element, scroller: Element) {
  const box = scroller.getBoundingClientRect();
  // There is no turn to preserve when the top edge is outside the transcript.
  if (thread.getBoundingClientRect().top > box.top) return null;
  let spanning: { node: Element; top: number } | null = null;
  for (const child of thread.querySelectorAll(':scope > .interaction')) {
    const rect = child.getBoundingClientRect();
    if (rect.height === 0 || rect.bottom <= box.top) continue;
    if (rect.top >= box.top && rect.top < box.bottom) return { node: child, top: rect.top };
    if (rect.top >= box.bottom) break;
    spanning ??= { node: child, top: rect.top };
  }
  return spanning;
}

export function useReadingPosition() {
  const [thread, setThread] = useState<HTMLElement | null>(null);
  const ref = useCallback((element: HTMLElement | null) => setThread(element), []);
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  const scroller = thread?.parentElement ?? null;

  useLayoutEffect(() => {
    if (!thread || !scroller) return;
    const remember = () => {
      anchor.current = findAnchor(thread, scroller);
    };
    const onResize = () => {
      const saved = anchor.current;
      if (saved?.node.isConnected) {
        const shift = saved.node.getBoundingClientRect().top - saved.top;
        // The browser's own scroll anchoring may already have preserved the position.
        if (Math.abs(shift) >= 1) scroller.scrollTop += shift;
      }
      remember();
    };
    scroller.addEventListener('scroll', remember, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize);
    observer?.observe(thread);
    observer?.observe(scroller);
    remember();
    return () => {
      scroller.removeEventListener('scroll', remember);
      observer?.disconnect();
    };
  }, [thread, scroller]);

  const release = useCallback(() => {
    anchor.current = null;
  }, []);

  return { ref, scroller, release };
}
