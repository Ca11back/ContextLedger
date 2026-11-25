import type { ConversationActivity } from './conversation-contracts';

export interface ActivityOverviewUser {
  source: string;
  userId: string | null;
  label: string;
}

export interface ActivityOverviewKey {
  tokenId: string | null;
  label: string;
}

export interface ActivityOverviewUsers {
  items: ActivityOverviewUser[];
  cursor: string | null;
}

export interface ActivityOverviewKeys {
  items: ActivityOverviewKey[];
  cursor: string | null;
}

export type ActivityOverviewHeatmap = ConversationActivity;
