import { expect, test } from 'bun:test';
import { nearRoot, watchSentinel } from '../src/client/reader-sentinel';

function fixture(initialTop: number) {
  let sentinelTop = initialTop;
  const element = Object.assign(new EventTarget(), {
    scrollTop: 500,
    ownerDocument: new EventTarget(),
    getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
  });
  const node = {
    getBoundingClientRect: () => ({ top: sentinelTop, bottom: sentinelTop + 24 }),
  } as Element;
  return {
    node,
    root: element as unknown as HTMLElement,
    scroll(top: number, edge: number) {
      element.scrollTop = top;
      sentinelTop = edge;
      element.dispatchEvent(new Event('scroll'));
    },
    wheel(deltaY: number) {
      element.dispatchEvent(Object.assign(new Event('wheel'), { deltaY }));
    },
  };
}

test('the sentinel margin is relative to the transcript scrollport', () => {
  expect(nearRoot({ top: 300, bottom: 324 }, { top: 0, bottom: 800 })).toBe(true);
  expect(nearRoot({ top: -220, bottom: -196 }, { top: 0, bottom: 800 })).toBe(true);
  expect(nearRoot({ top: -500, bottom: -476 }, { top: 0, bottom: 800 })).toBe(false);
  expect(nearRoot({ top: 1100, bottom: 1124 }, { top: 0, bottom: 800 })).toBe(false);
});

test('visible history requires upward input and one gesture adds only one range', () => {
  const { node, root, scroll, wheel } = fixture(10);
  let loads = 0;
  const stop = watchSentinel(node, () => loads++, root, 'up');
  scroll(0, 10);
  wheel(100);
  expect(loads).toBe(0);
  wheel(-100);
  wheel(-100);
  expect(loads).toBe(1);
  stop();

  const next = watchSentinel(node, () => loads++, root, 'up');
  scroll(600, -50);
  scroll(500, 10);
  expect(loads).toBe(1);
  wheel(-100);
  expect(loads).toBe(2);
  next();
});

test('reading input can load when the following scroll approaches the bottom', () => {
  const { node, root, scroll, wheel } = fixture(1400);
  let loads = 0;
  const stop = watchSentinel(node, () => loads++, root, 'down');
  scroll(700, 1100);
  expect(loads).toBe(0);
  wheel(100);
  expect(loads).toBe(0);
  scroll(900, 900);
  expect(loads).toBe(1);
  stop();
});
