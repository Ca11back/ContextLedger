export interface BodySearchInput {
  query: string;
  cursor?: string;
  limit?: number;
  from?: number;
  to?: number;
  user?: string;
  token?: string;
  model?: string;
  kind?: 'main' | 'subagent' | 'background';
}

export interface BodySearchHit {
  conversationId: number;
  interactionId: number;
  turnIndex: number;
  recordId: number;
  messageId: string;
  messageIndex: number;
  role: 'user' | 'assistant' | 'refusal';
  at: number;
  timeSource: 'started' | 'received';
  excerpt: {
    text: string;
    /** All offsets are absolute UTF-16 offsets within the interaction's readable text. */
    start: number;
    matchStart: number;
    matchEnd: number;
  };
  textContinuation: string;
  /** Opens an inclusive message page. The pinned outcome has no cursor. */
  messageCursor: string | null;
}

export interface BodySearchPage {
  rows: BodySearchHit[];
  /** A bounded scan may have more candidates even when this page has no exact matches. */
  cursor: string | null;
}
