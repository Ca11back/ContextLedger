import type { ArchivedCost } from './archived-cost-contracts';
import type { AuditTimeSource, ConversationActivity } from './conversation-contracts';

export interface ActivityOverviewUser {
  source: string;
  userId: string | null;
  label: string;
}

export interface ActivityOverviewKey {
  tokenId: string | null;
  label: string;
  cost: ArchivedCost;
}

export interface ActivityOverviewUsers {
  items: ActivityOverviewUser[];
  cursor: string | null;
}

export interface ActivityOverviewKeys {
  items: ActivityOverviewKey[];
  cursor: string | null;
  /** The selected Key may lie beyond the page of currently loaded options. */
  selected?: ActivityOverviewKey;
}

export type ActivityOverviewHeatmap = ConversationActivity & { before?: number };

export type ActivityOverviewSort = 'recent' | 'tokens' | 'cost';

export interface ActivityOverviewConversation {
  conversationId: number;
  title: string;
  lastAt: number;
  timeSource?: AuditTimeSource;
  turnIndex: number;
  /** An attached search supplies the anchor when the cost window contains no own requests. */
  searchRecordId?: number;
  /** Direct matching requests, excluding attached searches. */
  requestCount: number;
  /** Requests without both validated token components. */
  missingUsageRequests: number;
  /** Sum of known token components, or null if none are known or the sum is unsafe. */
  totalTokens: number | null;
  cost: ArchivedCost;
}

export interface ActivityOverviewConversations {
  items: ActivityOverviewConversation[];
  /** All matching roots, including requests without a conversation. */
  cost: ArchivedCost;
}
