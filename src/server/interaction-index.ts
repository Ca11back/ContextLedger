import type { Database } from 'bun:sqlite';
import type { Envelope } from '../contracts';
import {
  bodySearchProjectionCost,
  indexBodySearchCandidate,
  installBodySearchSchema,
} from './body-search-index';
import { hash } from './codec';
import { LedgerError } from './errors';
import { normalizeEnvelope, trailingToolResultsStart } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';
import { indexProcess, installProcessSchema } from './process-index';
import {
  interactionPreview,
  protocolAnswerStart,
  readingPreviewLimit,
  replyReading,
} from './reply-reading';
import {
  indexReplyReplay,
  installReplyReplaySchema,
  removeReplyReplay,
  replyReplayProjectionCost,
  replyReplayTables,
} from './reply-replay';

export const interactionTables = [
  'interaction_groups',
  'interaction_steps',
  'interaction_messages',
  'body_search_candidates',
  'interaction_input_context',
  'interaction_process',
  ...replyReplayTables,
];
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
    CREATE TABLE IF NOT EXISTS interaction_input_context (
      request_id INTEGER NOT NULL, prompt_index INTEGER NOT NULL,
      message_index INTEGER NOT NULL CHECK(message_index BETWEEN 0 AND prompt_index),
      part_index INTEGER NOT NULL CHECK(part_index>=0),
      kind TEXT NOT NULL, label TEXT NOT NULL,
      prompt_side TEXT NOT NULL DEFAULT 'input' CHECK(prompt_side='input'),
      PRIMARY KEY(request_id,prompt_index,message_index,part_index),
      FOREIGN KEY(request_id,prompt_side,prompt_index)
        REFERENCES interaction_messages(request_id,side,message_index) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS interaction_steps_prune_group AFTER DELETE ON interaction_steps
    WHEN NOT EXISTS (SELECT 1 FROM interaction_steps WHERE group_id=OLD.group_id)
    BEGIN
      DELETE FROM interaction_groups WHERE id=OLD.group_id;
    END;
  `);
  installProcessSchema(db);
  installInteractionPromptIndex(db);
  installReplyReplaySchema(db);
  installBodySearchSchema(db);
}

/** Add the lookup to existing ledgers using their retained prompt projections. */
export function installInteractionPromptIndex(db: Database) {
  db.exec(`CREATE INDEX IF NOT EXISTS interaction_messages_input_key
    ON interaction_messages(json_extract(preview_json,'$.inputKey'))
    WHERE side='input' AND json_extract(preview_json,'$.inputKey') IS NOT NULL`);
}

function prompt(message: NormalizedMessage): boolean {
  return (
    (message.kind === 'user' || (message.kind === 'media' && message.role === 'user')) &&
    (Boolean(message.media) || message.readerText.some((text) => text.trim().length > 0))
  );
}

/** Reserve pessimistically before the exact anti-replay boundary is known. */
export function interactionProjectionCost(normalized: NormalizedRequest): number {
  if (!normalized.chat) return 0;
  let bytes = 768;
  const estimate = (message: NormalizedMessage) => {
    const textLength = message.readerText.reduce((sum, text) => sum + text.length + 1, 0);
    // A control character may take six UTF-8 bytes in JSON.
    bytes +=
      256 + Math.min(textLength, readingPreviewLimit) * 6 + bodySearchProjectionCost(message);
  };
  for (const message of normalized.input) {
    if (message.kind === 'user' || message.kind === 'media') bytes += 96;
    if (prompt(message)) estimate(message);
    for (const context of message.inputContext ?? []) if (context.attachToPrompt) bytes += 256;
  }
  const answerStart = protocolAnswerStart(normalized);
  for (const message of normalized.output)
    if (replyReading(normalized, message, message.index >= answerStart)) estimate(message);
  return bytes + replyReplayProjectionCost(normalized);
}

function purePromptContext(message: NormalizedMessage): boolean {
  return (
    message.kind === 'context' &&
    message.inputContext?.every((context) => context.attachToPrompt) === true
  );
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
      purePromptContext(input[start - 1]!) ||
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

function promptRange(
  db: Database,
  request: InteractionRequest,
  normalized: NormalizedRequest,
  groupId: number,
): { start: number; covered: number } {
  if (
    request.retry_of !== null &&
    db
      .query('SELECT 1 FROM interaction_steps WHERE group_id=? AND request_id=?')
      .get(groupId, request.retry_of)
  )
    return { start: normalized.input.length, covered: request.parent_coverage };
  if (normalized.previousResponseId) return { start: 0, covered: 0 };
  const start =
    request.parent_id !== null ? request.parent_coverage : latestPromptRun(normalized.input);
  if (!normalized.identity?.turnKey) return { start, covered: request.parent_coverage };
  // Context resets can still carry the same full request-input prefix.
  const previous = db
    .query<{ input_count: number; retry_input_chain: string | null }, [number, number]>(
      `SELECT r.input_count,r.retry_input_chain FROM interaction_steps s
       JOIN requests r ON r.id=s.request_id WHERE s.group_id=? AND s.turn_index<?
       AND r.previous_response_id IS NULL
       ORDER BY s.turn_index DESC LIMIT 1`,
    )
    .get(groupId, request.turn_index);
  if (
    previous?.input_count &&
    normalized.inputPrefixes[previous.input_count - 1] === previous.retry_input_chain
  )
    return {
      start:
        request.parent_id === null ? previous.input_count : Math.max(start, previous.input_count),
      covered: Math.max(request.parent_coverage, previous.input_count),
    };
  return { start, covered: request.parent_coverage };
}

function indexInput(
  db: Database,
  request: InteractionRequest,
  normalized: NormalizedRequest,
  groupId: number,
) {
  const { start, covered } = promptRange(db, request, normalized, groupId);
  const insert = db.query("INSERT INTO interaction_messages VALUES(?,'input',?,'prompt',?,0)");
  for (const message of normalized.input.slice(start)) {
    if (!prompt(message)) continue;
    insert.run(
      request.id,
      message.index,
      JSON.stringify({
        ...interactionPreview(message),
        ...(normalized.identity?.turnKey &&
          message.itemIdHash &&
          message.wireItemType === 'message' && {
            inputKey: hash(message.itemIdHash + message.itemHash),
          }),
      }),
    );
    indexBodySearchCandidate(db, request.id, message);
    indexPromptContext(db, request.id, message.index, normalized, covered);
  }
}

function indexPromptContext(
  db: Database,
  id: number,
  promptIndex: number,
  normalized: NormalizedRequest,
  covered: number,
) {
  let start = promptIndex;
  while (start > covered && purePromptContext(normalized.input[start - 1]!)) start--;
  if (start === promptIndex && !normalized.input[start]!.inputContext) return;
  const attach = db.query(`INSERT OR IGNORE INTO interaction_input_context
    (request_id,prompt_index,message_index,part_index,kind,label) VALUES(?,?,?,?,?,?)`);
  for (let source = start; source <= promptIndex; source++) {
    const contexts = normalized.input[source]!.inputContext ?? [];
    for (const [index, context] of contexts.entries()) {
      if (context.partIndex !== index || !context.attachToPrompt) break;
      attach.run(id, promptIndex, source, context.partIndex, context.kind, context.label);
    }
  }
}

/** Refresh retained prompts in place, including when their original parent has been pruned. */
export function backfillInteractionInput(
  db: Database,
  request: InteractionRequest,
  normalized: NormalizedRequest,
  groupId: number,
) {
  const { id } = request;
  const { covered } = promptRange(db, request, normalized, groupId);
  const rows = db
    .query<{ message_index: number; preview_json: string }, [number]>(
      "SELECT message_index,preview_json FROM interaction_messages WHERE request_id=? AND side='input'",
    )
    .all(id);
  const remove = db.query(
    "DELETE FROM interaction_messages WHERE request_id=? AND side='input' AND message_index=?",
  );
  const update = db.query(
    "UPDATE interaction_messages SET preview_json=? WHERE request_id=? AND side='input' AND message_index=?",
  );
  for (const { message_index: index, preview_json: preview } of rows) {
    const message = normalized.input[index];
    if (!message) throw new LedgerError(500, 'interaction_index_integrity_error');
    if (message.inputContext) {
      if (!prompt(message)) {
        remove.run(id, index);
        continue;
      }
      const { text, truncated } = interactionPreview(message);
      const refreshed = JSON.stringify({ ...JSON.parse(preview), text, truncated });
      if (refreshed !== preview) update.run(refreshed, id, index);
      db.query(
        "DELETE FROM body_search_candidates WHERE request_id=? AND side='input' AND message_index=?",
      ).run(id, index);
      indexBodySearchCandidate(db, id, message);
    }
    indexPromptContext(db, id, index, normalized, covered);
  }
  indexProcess(db, request, normalized);
}

export class InteractionIndex {
  constructor(
    readonly db: Database,
    readonly restore: (id: number) => Uint8Array,
  ) {}

  remove(id: number) {
    removeReplyReplay(this.db, id, this.restore);
  }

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
    this.db
      .query('INSERT INTO interaction_steps VALUES(?,?,?,?)')
      .run(id, groupId, conversationId, turn);
    indexReplyReplay(this.db, id, normalized, this.restore);
    if (normalized.requestKind !== 'compaction') indexInput(this.db, request, normalized, groupId);
    indexProcess(this.db, request, normalized);
    if (normalized.requestKind === 'compaction') return;
    const insert = this.db.query('INSERT INTO interaction_messages VALUES(?,?,?,?,?,?)');
    const answerStart = protocolAnswerStart(normalized);
    for (const message of normalized.output) {
      const reading = replyReading(normalized, message, message.index >= answerStart);
      if (!reading) continue;
      insert.run(
        id,
        message.side,
        message.index,
        reading.kind,
        JSON.stringify({
          ...interactionPreview(message),
          ...(reading.partial && { partial: true }),
          ...(reading.stage && { stage: true }),
        }),
        +reading.explicit,
      );
      indexBodySearchCandidate(this.db, id, message, reading.partial);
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
      .get() ||
    db
      .query(`SELECT 1 FROM interaction_messages m
      JOIN requests r ON r.id=m.request_id
      LEFT JOIN body_search_candidates b USING(request_id,side,message_index)
      WHERE (m.preview_json->'$.text'<>'""')!=(b.request_id IS NOT NULL)
      OR (b.request_id IS NOT NULL AND (b.audit_at IS NOT r.audit_at
        OR (b.signature IS NOT NULL AND length(b.signature) NOT IN (32,128,512))))
      LIMIT 1`)
      .get()
  )
    throw new LedgerError(500, 'interaction_index_integrity_error');
}

/** Reuse completed steps on restart. Each batch publishes step and positions together. */
export function backfillInteractions(db: Database, restore: (id: number) => Uint8Array) {
  installInteractionSchema(db);
  const index = new InteractionIndex(db, restore);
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
