import * as z from 'zod/mini';

const filterText = z.string().check(z.minLength(1), z.maxLength(256));
const timestamp = z.int().check(z.gte(0));
export const bodySearchSchema = z.strictObject({
  query: z.string().check(
    z.maxLength(512),
    z.refine((term) => !!term.trim() && !/[\uD800-\uDFFF]/u.test(term)),
  ),
  cursor: z.optional(z.string().check(z.minLength(1), z.maxLength(2048))),
  limit: z.optional(z.int().check(z.gte(1), z.lte(30))),
  from: z.optional(timestamp),
  to: z.optional(timestamp),
  user: z.optional(filterText),
  token: z.optional(filterText),
  model: z.optional(filterText),
  kind: z.optional(z.enum(['main', 'subagent', 'background'])),
});

export type BodySearchInput = z.input<typeof bodySearchSchema>;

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
