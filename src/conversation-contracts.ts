// Client-safe DTOs for the conversation API (parent contract §5). Types and constants only.

import type { ArchivedCost } from './archived-cost-contracts';

export type LinkRule = 'prev_id' | 'prefix' | 'prefix_partial' | null;
export type ContextReset = 'window_changed' | 'no_prefix' | null;
export type MessageKind =
  | 'system'
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'media'
  | 'refusal'
  | 'context'
  | 'other';

export interface SearchOperation {
  kind: 'search' | 'literature' | 'image' | 'open' | 'click' | 'find' | 'other';
  text: string;
}

export interface SearchSummary {
  recordId: number;
  operations: SearchOperation[];
  resultCount: number | null;
}

export interface ConversationRef {
  id: number;
  title: string;
}

export type AuditTimeSource = 'started' | 'received';

export interface AuditTime {
  auditAt?: number;
  timeSource?: AuditTimeSource;
}

export interface ConversationRow {
  background?: boolean;
  id: number;
  title: string;
  user: string;
  token: string;
  models: string[];
  modelCount: number;
  ownTurns: number;
  inheritedTurns: number;
  firstAt: number;
  lastAt: number;
  inputTokens: number | null;
  outputTokens: number | null;
  charge: number | null;
  chargePartial: boolean;
  /** Known archived amounts and missing counts across own requests and proven attached searches. */
  archivedCost: ArchivedCost;
  /** The last matching own turn or, if only a linked search matched, its request. */
  match?: {
    at: number;
    timeSource: AuditTimeSource;
    turnIndex: number;
    searchRecordId?: number;
    preview: string | null;
    cost: ArchivedCost;
  };
  /** Cache-read tokens, cache-write tokens, normalized total input, gateway charge in USD; null = unknown. */
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  inputTotalTokens: number | null;
  chargeUsd: number | null;
  hasError: boolean;
  forkedFrom: { id: number; turn: number } | null;
  /** A Codex-declared fork of another captured thread. */
  forkedFromThread?: { id: number };
  branchCount: number;
  subagentOf: ConversationRef | null;
  agentName: string | null;
  subagentKind: string | null;
  subagentCount: number;
  /** Linked web searches attached to this conversation; their charges are in the totals. */
  searchCount: number;
}

export interface ConversationList {
  rows: ConversationRow[];
  cursor: string | null;
}

export interface RequestThinking {
  effort?: string;
  mode?: 'adaptive' | 'enabled' | 'disabled' | 'between_tools';
  budget?: number;
  reasoningTokens?: number;
  upstreamModel?: string;
}

export interface ModelUsagePage {
  rows: {
    model: string;
    inputTotalTokens: number | null;
    outputTokens: number | null;
    archivedCost: ArchivedCost;
  }[];
  searches: ArchivedCost | null;
  cursor: string | null;
}

export interface ConversationDetail {
  conversation: ConversationRow;
  /** Null when the source conversation was removed by retention but the link is known. */
  forkedFrom: { id: number; turn: number; title: string | null; removed: boolean } | null;
  forkedFromThread?: { id: number; title: string | null; removed: boolean };
  branchesPreview: { atTurn: number | null; interactionId?: number; id: number; title: string }[];
  branchCount: number;
  subagentOf: { id: number; title: string | null; removed: boolean } | null;
  subagentsPreview: (ConversationRef & { agentName: string | null })[];
  subagentCount: number;
  /** Highest existing own turn index; null when the conversation has no retained turn. */
  lastTurnIndex: number | null;
}

export interface TurnSummary extends AuditTime {
  turnIndex: number;
  recordId: number;
  requestId: string;
  receivedAt: number;
  model: string;
  thinking?: RequestThinking;
  inputTokens: number | null;
  outputTokens: number | null;
  charge: number | null;
  durationMs: number | null;
  failed: boolean;
  partial?: boolean;
  memory?: boolean;
  truncated: boolean;
  linkRule: LinkRule;
  contextReset: ContextReset;
  /** Model stop reason as reported (e.g. MAX_TOKENS, SAFETY, length), when known. */
  stopReason?: string | null;
  /** Cache-read tokens, cache-write tokens, normalized total input, gateway charge in USD; null = unknown. */
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  inputTotalTokens: number | null;
  chargeUsd: number | null;
  /** Same-conversation turn this request retries (identical input), when it is a retry. */
  retryOf?: number | null;
  /** A later turn in this conversation retried this one with identical input. */
  superseded?: boolean;
  media: boolean;
}

export interface TurnList {
  turns: TurnSummary[];
  cursor: string | null;
}

export interface InteractionInputContext {
  id: string;
  kind: string;
  label: string;
  source: { turnIndex: number; recordId: number; messageIndex: number; partIndex: number };
  /** Loads the full source fragment from offset zero via GET /api/text/:continuation. */
  continuation: string;
}

export interface InteractionMessage {
  id: string;
  turnIndex: number;
  /** Only for outputs. A later replay can supply text but never the original request settings. */
  model?: string;
  thinking?: RequestThinking;
  /** Gateway start time when every retained step in this interaction supplies it. */
  stepAt?: number;
  /** Order within the same request, with input before output. */
  order: number;
  kind: 'user' | 'assistant' | 'refusal';
  text: string;
  /** The gateway marked the source output as truncated. */
  truncated: boolean;
  /** Known model stage, independent of capture completeness. */
  stage?: boolean;
  /** The reply has observed text without a complete answer. */
  partial?: boolean;
  failed?: boolean;
  source?: { recordId: number; requestId: string };
  verifiedBy?: { recordId: number; requestId: string };
  media?: { label: string };
  /** Source-ordered client context attached to this prompt. */
  inputContext?: InteractionInputContext[];
  /** More context is available under the source request details. */
  inputContextMore?: boolean;
  /** Bounded summary text continues at text.length with GET /api/text/:continuation. */
  continuation: string | null;
}

export function sortInteractionMessages(messages: InteractionMessage[]) {
  const startsKnown = messages.every(({ stepAt }) => stepAt !== undefined);
  return messages.sort(
    (a, b) =>
      (startsKnown ? a.stepAt! - b.stepAt! : 0) || a.turnIndex - b.turnIndex || a.order - b.order,
  );
}

export interface InteractionSummary {
  id: number;
  firstTurn: number;
  firstAt: number;
  lastAt: number;
  stepCount: number;
  /** The retained steps and searches proven to belong to those steps. */
  archivedCost?: ArchivedCost;
  hasProcess: boolean;
  /** The most recent request in this interaction recorded a failure. */
  failed: boolean;
  partial?: boolean;
  messages: InteractionMessage[];
  messageCursor: string | null;
}

export interface InteractionList {
  interactions: InteractionSummary[];
  /** Earlier interactions, keeping chronological order within each page. */
  cursor: string | null;
  nextCursor: string | null;
  anchor: { interactionId: number; turnIndex: number } | null;
}

export interface InteractionMessagePage {
  messages: InteractionMessage[];
  cursor: string | null;
}

export type ActivityMetric = 'requests' | 'tokens' | 'usd' | 'quota';

export interface ConversationActivityDay {
  date: string;
  /** Request counts in wall-clock hour order. */
  hours: number[];
  /** Hourly counts dated by receipt because the start time was unavailable. */
  fallbackHours?: number[];
  /** Known subtotals for the selected metric. Null denotes missing or unsafe amounts. */
  metricHours?: (number | null)[];
  /** Hourly counts of eligible requests whose metric evidence is incomplete. */
  missingHours?: number[];
}

export interface ConversationActivity {
  days: ConversationActivityDay[];
}

/** Keep activity dates in the four-digit year range in every supported time zone. */
export const MAX_ACTIVITY_TIMESTAMP = Date.UTC(9999, 11, 31) - 1;

export interface ConversationActivityTurns {
  turns: (Pick<TurnSummary, 'turnIndex' | 'receivedAt' | 'model' | 'thinking'> &
    AuditTime & { searchRecordId?: number })[];
  cursor: string | null;
}

export type Fragment =
  | { type: 'turn'; turn: TurnSummary }
  | { type: 'reset'; turnIndex: number; reason: 'window_changed' | 'no_prefix' }
  | {
      type: 'message';
      messageId: string;
      turnIndex: number;
      side: 'input' | 'output';
      kind: MessageKind;
      partial?: boolean;
      phase?: 'commentary' | 'partial_answer' | 'final_answer';
      role?: string;
      name?: string;
      callId?: string;
      media?: { label: string };
      alternatives?: number;
      /** Carried history of a root or context-reset turn, folded by the UI. Default false. */
      leadingHistory?: boolean;
      /** Linked Codex web searches whose output appears in this tool result. */
      searches?: SearchSummary[];
      partCount: number;
    }
  | {
      type: 'chunk';
      messageId: string;
      partIndex: number;
      partKind: 'text' | 'json';
      offset: number;
      text: string;
      nextOffset: number | null;
      partTotal: number;
      continuation: string | null;
    };

export interface FragmentPage {
  fragments: Fragment[];
  cursor: string | null;
}

export interface TextChunk {
  messageId: string;
  partIndex: number;
  offset: number;
  text: string;
  nextOffset: number | null;
  partTotal: number;
  continuation: string | null;
}

export interface RequestRow extends AuditTime {
  recordId: number;
  requestId: string;
  receivedAt: number;
  source: string;
  user: string;
  token: string;
  model: string;
  thinking?: RequestThinking;
  protocol: string;
  failed: boolean;
  partial?: boolean;
  memory?: boolean;
  truncated: boolean;
  media: boolean;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  charge: number | null;
  conversationId: number | null;
  turnIndex: number | null;
  /** Cache-read tokens, cache-write tokens, normalized total input, gateway charge in USD; null = unknown. */
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  inputTotalTokens: number | null;
  chargeUsd: number | null;
  /** Web search projection; null for every request that is not a search. */
  search: {
    operations: SearchOperation[];
    resultCount: number | null;
    linked: { conversationId: number; turnIndex: number } | null;
  } | null;
}

export interface RequestList {
  rows: RequestRow[];
  cursor: string | null;
}

export interface LookupCandidate extends AuditTime {
  recordId: number;
  conversationId: number | null;
  turnIndex: number | null;
  interactionId: number | null;
  source: string;
  receivedAt: number;
}

export interface LookupResult {
  candidates: LookupCandidate[];
}

export const CONVERSATION_PAGE_LIMIT = 50;
export const REQUEST_PAGE_LIMIT = 50;
export const API_RESPONSE_MAX_BYTES = 64 * 1024;
export const TEXT_CHUNK_CHARS = 8192;
