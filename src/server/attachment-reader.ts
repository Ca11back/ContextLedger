import type { Attachment, AttachmentPage, MessageAttachments } from '../attachment-contracts';
import { type Envelope, object } from '../contracts';
import { listAttachments } from './attachments';
import { LedgerError } from './errors';
import { type NormalizedMessage, normalizeEnvelope } from './normalize';
import { replayKey } from './process-index';
import type { Ledger } from './storage';

function mimeForCompare(mime: unknown) {
  if (typeof mime !== 'string') return '';
  const normalized = mime.toLowerCase();
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized;
}

function readPointer(body: unknown, path: string) {
  let node = body;
  for (const token of path.slice(1).split('/')) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

// Report media describes client-side slots. The attachment batch describes
// egress slots (possibly recompressed). Neither size nor ordinal proves identity.
export function alignAttachments(env: Envelope, items: Attachment[]) {
  const request = object(env.report.request);
  const attachments = items.filter((a) => a.origin === 'egress' && a.reason !== 'reference');
  const inputs = attachments.filter((a) => a.path);
  if (!inputs.length || !Array.isArray(request.media)) return;
  const media = request.media.map(object);
  const omitted = attachments.some(
    (a) => !a.path && a.reason === 'budget' && a.index === undefined,
  );
  const start = omitted ? media.findIndex((m) => m.path === inputs[0]!.path) : 0;
  if (start < 0 || media.length - start !== inputs.length) return;
  const paths = new Set(inputs.map((a) => a.path));
  if (paths.size !== inputs.length) return;
  const changed = new Set<string>();
  const byPath = new Map(inputs.map((a) => [a.path!, a]));
  for (const [index, m] of media.entries()) {
    if (index < start) continue;
    const path = m.path;
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.length >= 256 ||
      !paths.delete(path) ||
      m.index !== index ||
      readPointer(request.body, path) !== `[media:${index}]`
    )
      return;
    const a = byPath.get(path)!;
    if (m.bytes !== a.size || mimeForCompare(m.mimeType) !== mimeForCompare(a.mime))
      changed.add(path);
  }
  const messages = normalizeEnvelope(env).input;
  return { messages, inputs, changed, omitted };
}

function matches(message: NormalizedMessage, item: Attachment) {
  return !!message.mediaPointer && !!item.path?.startsWith(message.mediaPointer + '/');
}

async function locate(store: Ledger, id: number, items: Attachment[]) {
  const bytes = await store.restore(id);
  return alignAttachments(JSON.parse(Buffer.from(bytes).toString()), items);
}

async function requestMedia(
  store: Ledger,
  id: number,
  target: number | string,
): Promise<MessageAttachments> {
  const list = await listAttachments(store.db, id);
  const empty = { recordId: id, items: [], pending: list.pending };
  if (!list.items.some((a) => a.origin === 'egress' && a.storedHash)) return empty;
  const result = await locate(store, id, list.items);
  if (!result) return empty;
  // Replays may move within the request. A repeated key cannot identify a single position.
  const positions =
    typeof target === 'number'
      ? [result.messages[target]]
      : result.messages.filter((message) => replayKey(message) === target);
  const [message] = positions;
  if (positions.length !== 1 || message?.role !== 'user') return empty;
  const visible = result.inputs.filter((a) => matches(message, a));
  const items = visible
    .filter((a) => a.storedHash)
    .map((a) => (result.changed.has(a.path!) ? { ...a, changed: true } : a));
  return {
    ...empty,
    items,
    incomplete:
      result.omitted ||
      visible.length !== items.length ||
      list.items.some((a) => a.reason === 'reference' && matches(message, a)),
  };
}

export async function messageAttachments(
  store: Ledger,
  id: number,
  index: number,
): Promise<MessageAttachments> {
  const own = await requestMedia(store, id, index);
  if (own.pending || own.items.length) return own;
  const original = await store.db
    .query<
      { input_key: string | null; conversation_id: number; turn_index: number },
      [number, number]
    >(`
    SELECT m.input_key,s.conversation_id,s.turn_index
    FROM interaction_messages m JOIN interaction_steps s ON s.request_id=m.request_id
    WHERE m.request_id=? AND m.side='input' AND m.message_index=? AND m.kind='prompt'`)
    .get(id, index);
  if (!original?.input_key) return own;
  // Keep the indexed replay lookup. Full-history prefixes and compactions may have
  // no prompt rows, so on a miss also check the nearest three unindexed candidates.
  for (const indexed of [true, false]) {
    const candidates = await store.db
      .query<{ request_id: number; turn_index: number; request_kind: 'turn' | 'compaction' }>(`
        SELECT s.request_id,s.turn_index,r.request_kind
        FROM interaction_steps s JOIN requests r ON r.id=s.request_id
        WHERE s.conversation_id=? AND s.turn_index>? AND r.request_kind IN ('turn','compaction')
          AND ${indexed ? '' : 'NOT'} EXISTS (
            SELECT 1 FROM interaction_messages m WHERE m.request_id=s.request_id
              AND m.side='input' AND m.input_key=?)
          AND EXISTS (SELECT 1 FROM request_attachments a WHERE a.request_id=s.request_id
            AND a.stored_hash IS NOT NULL AND a.metadata::jsonb->>'origin'='egress'
            AND a.metadata::jsonb->>'preview' IS NOT NULL)
        ORDER BY s.turn_index LIMIT ?`)
      .all(original.conversation_id, original.turn_index, original.input_key, indexed ? 8 : 3);
    for (const candidate of candidates) {
      const source = await requestMedia(store, candidate.request_id, original.input_key);
      const images = source.items.filter((a) => a.preview);
      if (images.length)
        return {
          ...source,
          items: images,
          laterTurn: candidate.turn_index,
          laterRequestKind: candidate.request_kind,
        };
    }
  }
  return own;
}

export async function attachmentExcerpt(store: Ledger, id: number, ordinal: number) {
  const { items } = await listAttachments(store.db, id);
  const item = items.find((a) => a.ordinal === ordinal && a.storedHash);
  if (!item) throw new LedgerError(404, 'attachment_not_found');
  if (item.origin !== 'egress') return { text: '' };
  const aligned = await locate(store, id, items);
  const message = aligned?.messages.find((m) => matches(m, item));
  const text =
    message?.kind === 'media'
      ? (message.mediaCaption ?? '')
      : message?.readerText.join(' ').trim() || message?.userText || '';
  return { text: text.length > 240 ? text.slice(0, 240).toWellFormed() + '…' : text };
}

// The overview selects one representative per original. Fetch all positions
// of a selected original separately. Do not load any payloads to draw the list.
export async function conversationAttachments(
  store: Ledger,
  id: number,
  offset: number,
  digest: string | null,
): Promise<AttachmentPage> {
  const limit = 16;
  const rows = await store.db
    .query<{
      request_id: number;
      turn_index: number;
      compaction: boolean;
      metadata: string;
      uses: number;
      first_turn: number | null;
      last_turn: number | null;
      compactions: number;
      has_input: boolean;
      has_output: boolean;
    }>(`WITH occurrences AS (
    SELECT s.request_id,s.turn_index,r.request_kind,a.ordinal,a.original_hash, row_number() OVER(PARTITION BY a.original_hash ORDER BY (r.request_kind='compaction'),s.turn_index DESC,a.ordinal) AS position,
      a.metadata::jsonb->>'direction' AS direction
    FROM interaction_steps s JOIN requests r ON r.id=s.request_id JOIN request_attachments a ON a.request_id=s.request_id
    WHERE s.conversation_id=? AND a.original_hash IS NOT NULL
    ${digest ? 'AND a.original_hash=?' : ''}
  ), grouped AS (
    SELECT original_hash,count(distinct request_id) FILTER (WHERE request_kind!='compaction') AS uses,
      min(turn_index) FILTER (WHERE request_kind!='compaction') first_turn,
      max(turn_index) FILTER (WHERE request_kind!='compaction') last_turn,
      count(distinct request_id) FILTER (WHERE request_kind='compaction') compactions,
      bool_or(direction='input') has_input,bool_or(direction='output') has_output
    FROM occurrences GROUP BY original_hash
  ), page AS (
    SELECT o.request_id,o.turn_index,(o.request_kind='compaction') AS compaction,o.ordinal,g.* FROM grouped g
    JOIN occurrences o USING(original_hash)
    ${digest ? '' : 'WHERE o.position=1'}
    ORDER BY o.turn_index DESC,o.ordinal LIMIT ? OFFSET ?
  )
  SELECT page.*,a.metadata FROM page JOIN request_attachments a USING(request_id,ordinal)
  ORDER BY turn_index DESC,ordinal`)
    .all(id, ...(digest ? [digest] : []), limit + 1, offset);
  return {
    next: rows.length > limit ? offset + limit : null,
    entries: rows.slice(0, limit).map((row) => ({
      recordId: row.request_id,
      turn: row.turn_index,
      compaction: row.compaction,
      item: JSON.parse(row.metadata),
      count: row.uses,
      firstTurn: row.first_turn,
      lastTurn: row.last_turn,
      compactions: row.compactions,
      input: row.has_input,
      output: row.has_output,
    })),
  };
}
