export type WorkspaceTab = 'conversations' | 'requests';

export const WORKSPACE_DIVIDER_WIDTH = 12;

const minimumReaderWidth = 320;

export function workspaceWidthRange(tab: WorkspaceTab, available: number, viewport: number) {
  const conversations = tab === 'conversations';
  const max = Math.max(0, available - WORKSPACE_DIVIDER_WIDTH - minimumReaderWidth);
  const min = Math.min(conversations ? 300 : 248, max);
  const comfortable = Math.round(conversations ? available * 0.34 : viewport * 0.27);
  const defaultWidth = Math.max(min, Math.min(max, conversations ? 490 : 380, comfortable));
  return { min, max, defaultWidth };
}

export function clampWorkspaceWidth(width: number, { min, max }: { min: number; max: number }) {
  return Math.max(min, Math.min(max, width));
}
