import { createHmac } from 'node:crypto';
import * as z from 'zod/mini';
import type { BodySearchHit, BodySearchInput, BodySearchPage } from '../body-search-contracts';
import { privateHeaders, requireAdmin } from './auth';
import { backgroundSql } from './background';
import { foldSearchText, mayContainSearchGrams, searchGrams } from './body-search-index';
import { normalizeRecord } from './conversation-api';
import { failure, LedgerError } from './errors';
import { readBounded } from './http';
import { locateInteractionMessage } from './interaction-api';
import type { NormalizedRequest } from './normalize/types';
import {
  bad,
  boundedJson,
  bytes,
  CONTENT_BUDGET,
  decode,
  encode,
  MAX_DOCUMENT_BYTES,
  type TextPosition,
} from './read-api';
import { safeEnd } from './record-view';
import { interactionText } from './reply-reading';
import { replyReplaySource } from './reply-replay';
import type { Ledger } from './storage';

const scanLimit = 128;
const documentLimit = 12;
const restoreBudget = 2 * MAX_DOCUMENT_BYTES;
const timeBudgetMs = 250;
const excerptRadius = 96;
const MAX = Number.MAX_SAFE_INTEGER;

const filterText = z.string().check(z.minLength(1), z.maxLength(256));
const timestamp = z.int().check(z.gte(0));
const inputSchema = z.strictObject({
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

type Side = 'input' | 'output';
type Position = [number, number, Side, number];
interface Candidate {
  audit_at: number;
  started: number;
  request_id: number;
  side: Side;
  message_index: number;
  signature: Uint8Array | null;
  partial: number;
  kind: 'prompt' | 'answer' | 'refusal';
  group_id: number;
  conversation_id: number;
  turn_index: number;
  user_label: string;
  token_label: string;
  model: string;
  subagent: number;
  background: number;
}

function searchScope(store: Ledger, input: BodySearchInput, query: string) {
  const tag = createHmac('sha256', store.config.adminPassword)
    .update(
      JSON.stringify([
        'body-search-v1',
        query,
        input.from,
        input.to,
        input.user,
        input.token,
        input.model,
        input.kind,
      ]),
    )
    .digest('base64url');
  return `body-search:${tag}`;
}

function positionOf(row: Candidate): Position {
  return [row.audit_at, row.request_id, row.side, row.message_index];
}

function candidates(store: Ledger, input: BodySearchInput, scope: string) {
  const position: Position = input.cursor
    ? decode<Position>(store, input.cursor, scope)
    : [input.to ?? MAX, MAX, 'output', MAX];
  // The tuple must be the index seek. Adding an audit_at range inside the batch lets
  // SQLite scan from the newest row with that timestamp again on every page.
  return store.db
    .query<Candidate, [...Position, number]>(`
    WITH batch AS MATERIALIZED (
      SELECT * FROM body_search_candidates
      WHERE (audit_at,request_id,side,message_index)<(?,?,?,?)
      ORDER BY audit_at DESC,request_id DESC,side DESC,message_index DESC LIMIT ${scanLimit + 1}
    )
    SELECT b.*,m.kind,json_extract(m.preview_json,'$.partial')=1 AS partial,
      s.group_id,s.conversation_id,s.turn_index,
      r.user_label,r.token_label,r.model,r.report_started_at IS NOT NULL AS started,
      ${backgroundSql('c.id')} AS background, t.subagent_of IS NOT NULL AS subagent
    FROM batch b
    JOIN interaction_messages m USING (request_id,side,message_index)
    JOIN interaction_steps s ON s.request_id=b.request_id
    JOIN requests r ON r.id=b.request_id
    JOIN conversations c ON c.id=s.conversation_id
    LEFT JOIN threads t ON t.thread_key=c.thread_key
    WHERE b.audit_at>=?
    ORDER BY b.audit_at DESC,b.request_id DESC,b.side DESC,b.message_index DESC
  `)
    .all(...position, input.from ?? 0);
}

function inScope(row: Candidate, input: BodySearchInput): boolean {
  return (
    (input.user === undefined || row.user_label === input.user) &&
    (input.token === undefined || row.token_label === input.token) &&
    (input.model === undefined || row.model === input.model) &&
    Boolean(row.background) === (input.kind === 'background') &&
    (input.kind === undefined ||
      input.kind === 'background' ||
      Boolean(row.subagent) === (input.kind === 'subagent'))
  );
}

export function bodySearch(store: Ledger, raw: unknown): BodySearchPage {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) bad('invalid_search');
  const input: BodySearchInput = parsed.data;
  if ((input.from ?? 0) > (input.to ?? MAX)) bad('invalid_search');
  const query = foldSearchText(input.query);
  const grams = searchGrams(query);
  const scope = searchScope(store, input, query);
  const started = performance.now();
  const batch = candidates(store, input, scope);
  const rows: BodySearchHit[] = [];
  let responseBytes = 0;
  let restoreBytes = 0;
  const documents = new Map<number, NormalizedRequest>();
  const length = store.db.query<{ body_length: number }, [number]>(
    'SELECT body_length FROM requests WHERE id=?',
  );
  const restore = (recordId: number) => {
    const cached = documents.get(recordId);
    if (cached) return cached;
    const size = length.get(recordId)?.body_length;
    if (size === undefined) throw new LedgerError(500, 'body_search_integrity_error');
    if (documents.size >= documentLimit || restoreBytes + size > restoreBudget) return null;
    const normalized = normalizeRecord(store, recordId);
    documents.set(recordId, normalized);
    restoreBytes += size;
    return normalized;
  };
  let scanned = 0;
  for (const row of batch.slice(0, scanLimit)) {
    if (scanned && performance.now() - started >= timeBudgetMs) break;
    if (!inScope(row, input) || !mayContainSearchGrams(row.signature, grams)) {
      scanned++;
      continue;
    }
    const { request_id: id, side, message_index: index } = row;
    const replay = row.partial ? replyReplaySource(store.db, id, index) : null;
    const normalized = restore(replay?.request_id ?? id);
    if (!normalized) break;
    const message = replay ? normalized.input[replay.message_index] : normalized[side][index];
    if (!message) throw new LedgerError(500, 'body_search_integrity_error');
    const text = interactionText(message);
    const matchStart = foldSearchText(text).indexOf(query);
    if (matchStart >= 0) {
      const location = locateInteractionMessage(store, row.group_id, id, side, index);
      if (location) {
        const matchEnd = matchStart + query.length;
        const start = safeEnd(text, Math.max(0, matchStart - excerptRadius));
        const end = safeEnd(text, Math.min(text.length, matchEnd + excerptRadius));
        const textPosition: TextPosition = [id, side, index, 0, start, 'interaction'];
        if (replay) textPosition[6] = replay.digest;
        const hit: BodySearchHit = {
          conversationId: row.conversation_id,
          interactionId: row.group_id,
          turnIndex: row.turn_index,
          recordId: id,
          messageId: `${id}:${side}:${index}`,
          messageIndex: index,
          role: row.kind === 'prompt' ? 'user' : row.kind === 'refusal' ? 'refusal' : 'assistant',
          at: row.audit_at,
          timeSource: row.started ? 'started' : 'received',
          excerpt: { text: text.slice(start, end), start, matchStart, matchEnd },
          textContinuation: encode(store, 'text', textPosition),
          ...location,
        };
        const entryBytes = bytes(hit) + 1;
        if (responseBytes + entryBytes > CONTENT_BUDGET) break;
        responseBytes += entryBytes;
        rows.push(hit);
      }
    }
    scanned++;
    if (rows.length === (input.limit ?? 20)) break;
  }
  const last = batch[scanned - 1];
  return {
    rows,
    cursor: last && scanned < batch.length ? encode(store, scope, positionOf(last)) : null,
  };
}

export async function bodySearchHttp(request: Request, store: Ledger) {
  const started = performance.now();
  try {
    requireAdmin(request, store.config);
    const url = new URL(request.url);
    const site = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    // Browsers forbid setting Sec-Fetch-Site. This remains reliable after TLS termination.
    if (site ? site !== 'same-origin' : origin && origin !== url.origin)
      throw new LedgerError(403, 'same_origin_required');
    const mime = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mime !== 'application/json') throw new LedgerError(415, 'json_required');
    if (url.search) bad('invalid_search');
    const raw = await readBounded(request, 16 * 1024);
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    } catch {
      bad('invalid_search');
    }
    return privateHeaders(Response.json(boundedJson(bodySearch(store, input))));
  } catch (error) {
    return privateHeaders(failure(error, { endpoint: 'body_search', phase: 'read', started }));
  }
}
