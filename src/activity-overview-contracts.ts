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

export type ActivityOverviewSort = 'recent' | 'tokens';

export interface ActivityOverviewConversation {
  conversationId: number;
  title: string;
  lastAt: number;
  turnIndex: number;
  requestCount: number;
  /** Requests without both validated token components. */
  missingUsageRequests: number;
  /** Sum of known token components, or null if none are known or the sum is unsafe. */
  totalTokens: number | null;
}

export interface ActivityOverviewConversations {
  items: ActivityOverviewConversation[];
}
