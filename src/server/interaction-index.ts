import { indexBodySearchCandidate } from './body-search-index';
import { hash } from './codec';
import type { Database } from './database';
import { LedgerError } from './errors';
import { trailingToolResultsStart } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';
import { projectionJson } from './pg-text';
import { indexProcess } from './process-index';
import { interactionPreview, protocolAnswerStart, replyReading } from './reply-reading';
import { indexReplyReplay, removeReplyReplay } from './reply-replay';

function prompt(message: NormalizedMessage): boolean {
  return (
    (message.kind === 'user' || (message.kind === 'media' && message.role === 'user')) &&
    (Boolean(message.media) || message.readerText.some((text) => text.trim().length > 0))
  );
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

async function promptRange(
  db: Database,
  request: InteractionRequest,
  normalized: NormalizedRequest,
  groupId: number,
): Promise<{ start: number; covered: number }> {
  if (
    request.retry_of !== null &&
    (await db
      .query('SELECT 1 FROM interaction_steps WHERE group_id=? AND request_id=?')
      .get(groupId, request.retry_of))
  )
    return { start: normalized.input.length, covered: request.parent_coverage };
  if (normalized.previousResponseId) return { start: 0, covered: 0 };
  const start =
    request.parent_id !== null ? request.parent_coverage : latestPromptRun(normalized.input);
  if (!normalized.identity?.turnKey) return { start, covered: request.parent_coverage };
  // Context resets can still carry the same full request-input prefix.
  const previous = await db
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

async function indexInput(
  db: Database,
  request: InteractionRequest,
  normalized: NormalizedRequest,
  groupId: number,
) {
  const { start, covered } = await promptRange(db, request, normalized, groupId);
  const insert = db.query(`INSERT INTO interaction_messages
    (request_id,side,message_index,kind,preview_json,input_key) VALUES(?,'input',?,'prompt',?,?)`);
  for (const message of normalized.input.slice(start)) {
    if (!prompt(message)) continue;
    await insert.run(
      request.id,
      message.index,
      projectionJson(interactionPreview(message)),
      normalized.identity?.turnKey && message.itemIdHash && message.wireItemType === 'message'
        ? hash(message.itemIdHash + message.itemHash)
        : null,
    );
    await indexBodySearchCandidate(db, request.id, message);
    await indexPromptContext(db, request.id, message.index, normalized, covered);
  }
}

async function indexPromptContext(
  db: Database,
  id: number,
  promptIndex: number,
  normalized: NormalizedRequest,
  covered: number,
) {
  let start = promptIndex;
  while (start > covered && purePromptContext(normalized.input[start - 1]!)) start--;
  if (start === promptIndex && !normalized.input[start]!.inputContext) return;
  const attach = db.query(`INSERT INTO interaction_input_context
    (request_id,prompt_index,message_index,part_index,kind,label) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  for (let source = start; source <= promptIndex; source++) {
    const contexts = normalized.input[source]!.inputContext ?? [];
    for (const [index, context] of contexts.entries()) {
      if (context.partIndex !== index || !context.attachToPrompt) break;
      await attach.run(id, promptIndex, source, context.partIndex, context.kind, context.label);
    }
  }
}

/** Refresh retained prompts in place, including when their original parent has been pruned. */
export class InteractionIndex {
  constructor(
    readonly db: Database,
    readonly restore: (id: number) => Promise<Uint8Array>,
  ) {}

  async remove(id: number) {
    await removeReplyReplay(this.db, id, this.restore);
  }

  /** Caller owns the root transaction. Use the resolved membership and parent coverage. */
  async insert(request: InteractionRequest, normalized: NormalizedRequest) {
    const { id, conversation_id: conversationId, turn_index: turn } = request;
    const groupKey = normalized.identity?.turnKey ?? `request:${id}`;
    const groupId = (await this.db
      .query<{ id: number }, [number, number, string, number]>(
        `INSERT INTO interaction_groups(id,conversation_id,group_key,first_turn) VALUES(?,?,?,?)
         ON CONFLICT(conversation_id,group_key) DO UPDATE SET first_turn=least(interaction_groups.first_turn,excluded.first_turn)
         RETURNING id`,
      )
      .get(id, conversationId, groupKey, turn))!.id;
    await this.db
      .query('INSERT INTO interaction_steps VALUES(?,?,?,?)')
      .run(id, groupId, conversationId, turn);
    await indexReplyReplay(this.db, id, normalized, this.restore);
    if (normalized.requestKind !== 'compaction')
      await indexInput(this.db, request, normalized, groupId);
    await indexProcess(this.db, request, normalized);
    if (normalized.requestKind === 'compaction') return;
    const insert = this.db.query(`INSERT INTO interaction_messages
      (request_id,side,message_index,kind,preview_json,explicit_final) VALUES(?,?,?,?,?,?)`);
    const answerStart = protocolAnswerStart(normalized);
    for (const message of normalized.output) {
      const reading = replyReading(normalized, message, message.index >= answerStart);
      if (!reading) continue;
      await insert.run(
        id,
        message.side,
        message.index,
        reading.kind,
        projectionJson({
          ...interactionPreview(message),
          ...(reading.partial && { partial: true }),
          ...(reading.stage && { stage: true }),
        }),
        +reading.explicit,
      );
      await indexBodySearchCandidate(this.db, id, message, reading.partial);
    }
  }
}

export async function assertInteractions(db: Database) {
  if (
    (await db
      .query(`SELECT 1 FROM requests r LEFT JOIN interaction_steps s ON s.request_id=r.id
      WHERE r.conversation_id IS NOT NULL AND
      (s.request_id IS NULL OR s.conversation_id IS DISTINCT FROM r.conversation_id OR s.turn_index IS DISTINCT FROM r.turn_index)
      LIMIT 1`)
      .get()) ||
    (await db
      .query(`SELECT 1 FROM interaction_steps s LEFT JOIN interaction_groups g ON g.id=s.group_id
      LEFT JOIN requests r ON r.id=s.request_id WHERE r.conversation_id IS DISTINCT FROM s.conversation_id OR
      g.conversation_id IS DISTINCT FROM s.conversation_id OR s.turn_index<g.first_turn LIMIT 1`)
      .get()) ||
    (await db
      .query(`SELECT 1 FROM interaction_groups g WHERE NOT EXISTS
      (SELECT 1 FROM interaction_steps s WHERE s.group_id=g.id) LIMIT 1`)
      .get()) ||
    (await db
      .query(`SELECT 1 FROM interaction_messages m LEFT JOIN interaction_steps s ON s.request_id=m.request_id
      WHERE s.request_id IS NULL OR (m.side='input')!=(m.kind='prompt')
      OR (m.kind='prompt' AND m.explicit_final!=0)
      OR (m.kind='refusal' AND m.explicit_final!=1) LIMIT 1`)
      .get()) ||
    (await db
      .query(`SELECT 1 FROM interaction_messages m
      JOIN requests r ON r.id=m.request_id
      LEFT JOIN body_search_candidates b USING(request_id,side,message_index)
      WHERE (m.preview_json::json->>'text'<>'')!=(b.request_id IS NOT NULL)
      OR (b.request_id IS NOT NULL AND (b.audit_at IS DISTINCT FROM r.audit_at
        OR (b.signature IS NOT NULL AND length(b.signature) NOT IN (32,128,512))))
      LIMIT 1`)
      .get())
  )
    throw new LedgerError(500, 'interaction_index_integrity_error');
}
