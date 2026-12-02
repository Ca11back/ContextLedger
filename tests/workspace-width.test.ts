import { expect, test } from 'bun:test';
import { clampWorkspaceWidth, workspaceWidthRange } from '../src/client/workspace-width';

test('each workspace retains its own responsive default and a usable reader', () => {
  expect(workspaceWidthRange('conversations', 1278, 1440)).toEqual({
    min: 300,
    max: 946,
    defaultWidth: 435,
  });
  expect(workspaceWidthRange('requests', 1278, 1440)).toEqual({
    min: 248,
    max: 946,
    defaultWidth: 380,
  });
  expect(workspaceWidthRange('conversations', 1800, 1962).defaultWidth).toBe(490);
  expect(workspaceWidthRange('requests', 1118, 1280).defaultWidth).toBe(346);
});

test('narrow and wide workspaces clamp a preference without rewriting it', () => {
  const preferred = 600;
  const narrow = workspaceWidthRange('conversations', 568, 620);
  expect(narrow).toEqual({ min: 236, max: 236, defaultWidth: 236 });
  expect(clampWorkspaceWidth(preferred, narrow)).toBe(236);
  const wide = workspaceWidthRange('conversations', 950, 1112);
  expect(clampWorkspaceWidth(preferred, wide)).toBe(600);
  expect(clampWorkspaceWidth(100, wide)).toBe(300);
});
