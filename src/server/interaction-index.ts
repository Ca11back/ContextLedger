import type { Database } from 'bun:sqlite';
import type { Envelope } from '../contracts';
import { LedgerError } from './errors';
import { normalizeEnvelope, trailingToolResultsStart } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';

export const interactionTables = [
  'interaction_groups',
  'interaction_steps',
  'interaction_messages',
];
const previewLimit = 2048;
const backfillBatch = 16;

export function installInteractionSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS interaction_groups (
      id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      group_key TEXT NOT NULL, first_turn INTEGER NOT NULL, UNIQUE(conversation_id, group_key)
    );
    CREATE INDEX IF NOT EXISTS interaction_groups_order ON interaction_groups(conversation_id,first_turn,id);
    CREATE TABLE IF NOT EXISTS interaction_steps (
      request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
      group_id INTEGER NOT NULL REFERENCES interaction_groups(id) ON DELETE CASCADE,
      conversation_id INTEGER NOT NULL, turn_index INTEGER NOT NULL, UNIQUE(conversation_id,turn_index)
    );
    CREATE INDEX IF NOT EXISTS interaction_steps_order ON interaction_steps(group_id,turn_index);
    CREATE TABLE IF NOT EXISTS interaction_messages (
      request_id INTEGER NOT NULL REFERENCES interaction_steps(request_id) ON DELETE CASCADE,
      side TEXT NOT NULL CHECK(side IN ('input','output')), message_index INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('prompt','answer','refusal')), preview_json TEXT NOT NULL,
      explicit_final INTEGER NOT NULL DEFAULT 0 CHECK(explicit_final IN (0,1)),
      PRIMARY KEY(request_id,side,message_index)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS interaction_steps_prune_group AFTER DELETE ON interaction_steps
    WHEN NOT EXISTS (SELECT 1 FROM interaction_steps WHERE group_id=OLD.group_id)
    BEGIN
      DELETE FROM interaction_groups WHERE id=OLD.group_id;
    END;
  `);
}

type ReadingKind = 'prompt' | 'answer' | 'refusal';
export interface InteractionPreview {
  text: string;
  truncated: boolean;
  media?: { label: string };
}

export function interactionText(message: NormalizedMessage): string {
  return message.kind === 'media' ? '' : message.readerText.join('\n');
}

function preview(message: NormalizedMessage): InteractionPreview {
  const text = interactionText(message);
  const truncated = text.length > previewLimit;
  const end =
    truncated && /[\uD800-\uDBFF]/.test(text[previewLimit - 1]!) ? previewLimit - 1 : previewLimit;
  return {
    text: text.slice(0, end),
    truncated,
    ...(message.media && { media: message.media }),
  };
}

function prompt(message: NormalizedMessage): boolean {
  return (
    (message.kind === 'user' || (message.kind === 'media' && message.role === 'user')) &&
    (Boolean(message.media) || message.readerText.some((text) => text.trim().length > 0))
  );
}

function replyKind(message: NormalizedMessage, ordinaryAnswer: boolean): ReadingKind | null {
  if (
    !message.completed ||
    message.responsePhase === 'commentary' ||
    message.responsePhase === 'unknown' ||
    !message.readerText.some((text) => text.trim().length > 0)
  )
    return null;
  if (message.kind === 'refusal' || (message.kind === 'assistant' && message.refusal))
    return 'refusal';
  return message.kind === 'assistant' &&
    (message.responsePhase === 'final_answer' || ordinaryAnswer)
    ? 'answer'
    : null;
}

function ordinaryAnswerStart(normalized: NormalizedRequest): number {
  const { output, protocol, stopReason, completeness } = normalized;
  if (
    completeness !== 'complete' ||
    output.some((message) => message.responsePhase !== undefined) ||
    ['tool_use', 'tool_calls', 'function_call', 'pause_turn'].includes(stopReason ?? '')
  )
    return output.length;
  if (!output.some((message) => message.kind === 'tool_call')) return 0;
  if (protocol !== 'claude' || stopReason !== 'end_turn') return output.length;

  // Claude can finish server-side calls within the same assistant response.
  const pending = new Set<string>();
  let start = 0;
  for (const message of output) {
    const { kind, serverToolId } = message;
    if (kind === 'tool_call') {
      if (!serverToolId || pending.has(serverToolId)) return output.length;
      pending.add(serverToolId);
    } else if (kind === 'tool_result') {
      if (!serverToolId || !pending.delete(serverToolId)) return output.length;
      start = message.index + 1;
    }
  }
  return pending.size === 0 ? start : output.length;
}

/** Reserve pessimistically before the exact anti-replay boundary is known. */
export function interactionProjectionCost(normalized: NormalizedRequest): number {
  if (!normalized.chat) return 0;
  let bytes = 768;
  const estimate = (message: NormalizedMessage) => {
    const textLength = message.readerText.reduce((sum, text) => sum + text.length + 1, 0);
    // A control character may take six UTF-8 bytes in JSON.
    bytes += 256 + Math.min(textLength, previewLimit) * 6;
  };
  for (const message of normalized.input) if (prompt(message)) estimate(message);
  const answerStart = ordinaryAnswerStart(normalized);
  for (const message of normalized.output)
    if (replyKind(message, message.index >= answerStart)) estimate(message);
  return bytes;
}

function latestPromptRun(input: readonly NormalizedMessage[]): number {
  if (trailingToolResultsStart(input) !== null) return input.length;
  let start = input.length - 1;
  while (start >= 0 && !prompt(input[start]!)) start--;
  if (start < 0) return input.length;
  // Adjacent user items can represent one multimodal prompt or multiple supplied messages.
  while (
    start > 0 &&
    (input[start - 1]!.kind === 'user' ||
      (input[start - 1]!.kind === 'media' && input[start - 1]!.role === 'user'))
  )
    start--;
  return start;
}

interface InteractionRequest {
  id: number;
  conversation_id: number;
  turn_index: number;
  parent_id: number | null;
  parent_coverage: number;
  retry_of: number | null;
}

export class InteractionIndex {
  constructor(readonly db: Database) {}

  /** Caller owns the root transaction. Use the resolved membership and parent coverage. */
  insert(request: InteractionRequest, normalized: NormalizedRequest) {
    const { id, conversation_id: conversationId, turn_index: turn } = request;
    const groupKey = normalized.identity?.turnKey ?? `request:${id}`;
    const groupId = this.db
      .query<{ id: number }, [number, number, string, number]>(
        `INSERT INTO interaction_groups(id,conversation_id,group_key,first_turn) VALUES(?,?,?,?)
         ON CONFLICT(conversation_id,group_key) DO UPDATE SET first_turn=min(first_turn,excluded.first_turn)
         RETURNING id`,
      )
      .get(id, conversationId, groupKey, turn)!.id;
    const retryInGroup =
      request.retry_of !== null &&
      this.db
        .query('SELECT 1 FROM interaction_steps WHERE group_id=? AND request_id=?')
        .get(groupId, request.retry_of);
    let boundary = normalized.input.length;
    if (!retryInGroup) {
      if (normalized.previousResponseId) boundary = 0;
      else if (request.parent_id !== null) boundary = request.parent_coverage;
      else boundary = latestPromptRun(normalized.input);
      // Context resets can still carry the same full request-input prefix. Match
      // the normalized identity chain, keeping every new suffix item in order.
      if (normalized.identity?.turnKey && !normalized.previousResponseId) {
        const previous = this.db
          .query<{ input_count: number; retry_input_chain: string | null }, [number, number]>(
            `SELECT r.input_count,r.retry_input_chain FROM interaction_steps s
             JOIN requests r ON r.id=s.request_id WHERE s.group_id=? AND s.turn_index<?
             AND r.previous_response_id IS NULL
             ORDER BY s.turn_index DESC LIMIT 1`,
          )
          .get(groupId, turn);
        if (
          previous?.input_count &&
          normalized.inputPrefixes[previous.input_count - 1] === previous.retry_input_chain
        )
          boundary =
            request.parent_id === null
              ? previous.input_count
              : Math.max(boundary, previous.input_count);
      }
    }
    this.db
      .query('INSERT INTO interaction_steps VALUES(?,?,?,?)')
      .run(id, groupId, conversationId, turn);
    const insert = this.db.query('INSERT INTO interaction_messages VALUES(?,?,?,?,?,?)');
    const write = (message: NormalizedMessage, kind: ReadingKind) =>
      insert.run(
        id,
        message.side,
        message.index,
        kind,
        JSON.stringify(preview(message)),
        kind === 'refusal' || message.responsePhase === 'final_answer' ? 1 : 0,
      );
    for (const message of normalized.input.slice(boundary))
      if (prompt(message)) write(message, 'prompt');
    const answerStart = ordinaryAnswerStart(normalized);
    for (const message of normalized.output) {
      const kind = replyKind(message, message.index >= answerStart);
      if (kind) write(message, kind);
    }
  }
}

export function dropRetiredReadingColumns(db: Database) {
  for (const [table, retired] of [
    ['requests', ['incomplete_reason']],
    ['conversations', ['has_partial', 'partial_turns']],
  ] as const) {
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    for (const column of retired)
      if (columns.some(({ name }) => name === column))
        db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

export function assertInteractions(db: Database) {
  if (
    db
      .query(`SELECT 1 FROM requests r LEFT JOIN interaction_steps s ON s.request_id=r.id
      WHERE r.conversation_id IS NOT NULL AND
      (s.request_id IS NULL OR s.conversation_id IS NOT r.conversation_id OR s.turn_index IS NOT r.turn_index)
      LIMIT 1`)
      .get() ||
    db
      .query(`SELECT 1 FROM interaction_steps s LEFT JOIN interaction_groups g ON g.id=s.group_id
      LEFT JOIN requests r ON r.id=s.request_id WHERE r.conversation_id IS NOT s.conversation_id OR
      g.conversation_id IS NOT s.conversation_id OR s.turn_index<g.first_turn LIMIT 1`)
      .get() ||
    db
      .query(`SELECT 1 FROM interaction_groups g WHERE NOT EXISTS
      (SELECT 1 FROM interaction_steps s WHERE s.group_id=g.id) LIMIT 1`)
      .get() ||
    db
      .query(`SELECT 1 FROM interaction_messages m LEFT JOIN interaction_steps s ON s.request_id=m.request_id
      WHERE s.request_id IS NULL OR (m.side='input')!=(m.kind='prompt')
      OR (m.kind='prompt' AND m.explicit_final!=0)
      OR (m.kind='refusal' AND m.explicit_final!=1) LIMIT 1`)
      .get()
  )
    throw new LedgerError(500, 'interaction_index_integrity_error');
}

/** Reuse completed steps on restart. Each batch publishes step and positions together. */
export function backfillInteractions(db: Database, restore: (id: number) => Uint8Array) {
  installInteractionSchema(db);
  const index = new InteractionIndex(db);
  const decode = new TextDecoder('utf-8', { fatal: true });
  const select = db.query<InteractionRequest, [number, number, number]>(
    `SELECT r.id,r.conversation_id,r.turn_index,r.parent_id,r.parent_coverage,r.retry_of
     FROM requests r WHERE r.conversation_id IS NOT NULL
     AND (r.conversation_id,r.turn_index,r.id)>(?,?,?)
     AND NOT EXISTS (SELECT 1 FROM interaction_steps s WHERE s.request_id=r.id)
     ORDER BY r.conversation_id,r.turn_index,r.id LIMIT ${backfillBatch}`,
  );
  let position: [number, number, number] = [0, 0, 0];
  for (;;) {
    const rows = select.all(...position);
    const last = rows.at(-1);
    if (!last) return;
    db.transaction(() => {
      for (const row of rows) {
        const envelope = JSON.parse(decode.decode(restore(row.id))) as Envelope;
        index.insert(row, normalizeEnvelope(envelope));
      }
    }).immediate();
    position = [last.conversation_id, last.turn_index, last.id];
  }
}
