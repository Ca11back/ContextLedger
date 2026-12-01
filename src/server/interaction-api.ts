import type {
  InteractionList,
  InteractionMessage,
  InteractionMessagePage,
  InteractionSummary,
} from '../conversation-contracts';
import { LedgerError } from './errors';
import type { InteractionPreview } from './interaction-index';
import { bad, bytes, CONTENT_BUDGET, decode, encode, integer, numbers, page } from './read-api';
import type { Ledger } from './storage';

interface Group {
  id: number;
  first_turn: number;
}

interface IndexedMessage {
  request_id: number;
  turn_index: number;
  side: 'input' | 'output';
  message_index: number;
  kind: 'prompt' | 'answer' | 'refusal';
  preview_json: string;
  capture_truncated: number;
}

type MessagePosition = [
  turnIndex: number,
  sideOrder: number,
  messageIndex: number,
  outcomeRecord: number,
  outcomeIndex: number,
  outcomeIsLatest: number,
];

const messageFields = 'm.*,s.turn_index,r.truncated AS capture_truncated';
const groupMessages = `FROM interaction_steps s
  CROSS JOIN interaction_messages m ON m.request_id=s.request_id
  JOIN requests r ON r.id=s.request_id WHERE s.group_id=?`;
const SUMMARY_MESSAGES = 3;

export function existingInteraction(store: Ledger, conversationId: number, groupId: number) {
  const row = store.db
    .query<Group, [number, number]>(
      'SELECT id,first_turn FROM interaction_groups WHERE conversation_id=? AND id=?',
    )
    .get(conversationId, groupId);
  if (!row) throw new LedgerError(404, 'interaction_not_found');
  return row;
}

export function interactionAnchor(store: Ledger, conversationId: number, turnIndex: number) {
  const row = store.db
    .query<Group, [number, number]>(
      `SELECT g.id,g.first_turn FROM interaction_steps s
       JOIN interaction_groups g ON g.id=s.group_id
       WHERE s.conversation_id=? AND s.turn_index=?`,
    )
    .get(conversationId, turnIndex);
  if (!row) throw new LedgerError(404, 'turn_not_found');
  return row;
}

function messageView(store: Ledger, row: IndexedMessage): InteractionMessage {
  const preview = JSON.parse(row.preview_json) as InteractionPreview;
  return {
    id: `${row.request_id}:${row.side}:${row.message_index}`,
    turnIndex: row.turn_index,
    order: row.message_index + (row.side === 'output' ? 2 ** 32 : 0),
    kind: row.kind === 'prompt' ? 'user' : row.kind === 'answer' ? 'assistant' : 'refusal',
    text: preview.text,
    truncated: row.side === 'output' && !!row.capture_truncated,
    ...(preview.media === undefined ? {} : { media: preview.media }),
    continuation: preview.truncated
      ? encode(store, 'text', [
          row.request_id,
          row.side,
          row.message_index,
          0,
          preview.text.length,
          'interaction',
        ])
      : null,
  };
}

function messageScope(groupId: number) {
  return `interaction-messages:${groupId}`;
}

function messagePage(
  store: Ledger,
  groupId: number,
  position: MessagePosition,
  limit: number,
): InteractionMessagePage {
  const [turnIndex, sideOrder, messageIndex, outcomeRecord, outcomeIndex, outcomeIsLatest] =
    position;
  const rows = store.db
    .query<
      IndexedMessage,
      [number, number, number, number, number, number, string, number, number]
    >(
      `SELECT ${messageFields} ${groupMessages} AND s.turn_index>=?
        AND (m.kind='prompt' OR (m.request_id=? AND m.side='output' AND m.message_index!=?
                                AND (m.explicit_final=1 OR ?=1)))
        AND (s.turn_index>? OR (m.side,m.message_index)>(?,?))
        ORDER BY s.turn_index,m.side,m.message_index LIMIT ?`,
    )
    .all(
      groupId,
      turnIndex,
      outcomeRecord,
      outcomeIndex,
      outcomeIsLatest,
      turnIndex,
      sideOrder ? 'output' : 'input',
      messageIndex,
      limit + 1,
    );
  const result = page(
    store,
    rows,
    limit,
    messageScope(groupId),
    (row) => messageView(store, row),
    (row) =>
      [
        row.turn_index,
        row.side === 'output' ? 1 : 0,
        row.message_index,
        outcomeRecord,
        outcomeIndex,
        outcomeIsLatest,
      ] satisfies MessagePosition,
  );
  return { messages: result.rows, cursor: result.cursor };
}

export function interactionMessages(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): InteractionMessagePage {
  const groupId = integer(params.get('interaction'), 0, 1);
  if (!groupId || params.has('anchor') || params.has('start') || params.has('cursor')) bad();
  existingInteraction(store, conversationId, groupId);
  const cursor = params.get('messages');
  if (cursor === null) bad();
  const position = decode<unknown>(store, cursor, messageScope(groupId));
  numbers(position, 6);
  if (!position[0] || position[1]! > 1 || position[5]! > 1) bad('invalid_cursor');
  return messagePage(
    store,
    groupId,
    position as MessagePosition,
    integer(params.get('limit'), 12, 1, 50),
  );
}

function summary(store: Ledger, group: Group): InteractionSummary {
  const { firstAt, lastAt, stepCount, lastTurn } = store.db
    .query<{ firstAt: number; lastAt: number; stepCount: number; lastTurn: number }, [number]>(
      `SELECT min(r.received_at) firstAt,max(r.received_at) lastAt,count(*) stepCount,max(s.turn_index) lastTurn
       FROM interaction_steps s JOIN requests r ON r.id=s.request_id WHERE s.group_id=?`,
    )
    .get(group.id)!;
  const lastStep = store.db
    .query<{ failed: number }, [number, number]>(
      `SELECT r.completeness='error' AS failed FROM interaction_steps s
       JOIN requests r ON r.id=s.request_id WHERE s.group_id=? AND s.turn_index=?`,
    )
    .get(group.id, lastTurn)!;
  const outcome = store.db
    .query<IndexedMessage, [number, number]>(
      `SELECT ${messageFields} ${groupMessages} AND m.side='output'
       AND m.kind IN ('answer','refusal')
       AND (m.explicit_final=1 OR s.turn_index=?)
       AND (r.superseded=0 OR NOT EXISTS (
         SELECT 1 FROM interaction_steps successor JOIN requests rr ON rr.id=successor.request_id
         WHERE successor.group_id=s.group_id AND successor.turn_index>s.turn_index
         AND rr.retry_of=r.id
       ))
       ORDER BY s.turn_index DESC,m.message_index DESC LIMIT 1`,
    )
    .get(group.id, lastTurn);
  // Pin the outcome independently of the number of prompts so it is visible on the first page.
  const { messages, cursor } = messagePage(
    store,
    group.id,
    [
      0,
      0,
      0,
      outcome?.request_id ?? 0,
      outcome?.message_index ?? 0,
      outcome?.turn_index === lastTurn ? 1 : 0,
    ],
    SUMMARY_MESSAGES,
  );
  if (outcome) messages.push(messageView(store, outcome));
  messages.sort((a, b) => a.turnIndex - b.turnIndex || a.order - b.order);
  return {
    id: group.id,
    firstTurn: group.first_turn,
    firstAt,
    lastAt,
    stepCount,
    failed: !!lastStep.failed,
    messages,
    messageCursor: cursor,
  };
}

export function interactions(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): InteractionList {
  if (!store.db.query('SELECT 1 FROM conversations WHERE id=?').get(conversationId))
    throw new LedgerError(404, 'conversation_not_found');
  if (params.has('messages') || params.has('interaction')) bad();
  const cursor = params.get('cursor');
  const anchorTurn = integer(params.get('anchor'), 0, 1);
  const start = params.get('start');
  if ((start !== null && start !== 'first') || (anchorTurn && (cursor !== null || start))) bad();
  const limit = integer(params.get('limit'), 6, 1, 50);
  const scope = `interactions:${conversationId}`;
  let increasing = start === 'first';
  let bound: number | null = null;
  let anchor: InteractionList['anchor'] = null;
  if (cursor !== null) {
    if (start !== null) bad();
    const position = decode<unknown>(store, cursor, scope);
    numbers(position, 3);
    const [groupId, firstTurn, direction] = position as [number, number, number];
    const group = existingInteraction(store, conversationId, groupId);
    if (firstTurn !== group.first_turn || direction > 1) bad('invalid_cursor');
    increasing = direction === 1;
    bound = firstTurn;
  } else if (anchorTurn) {
    const group = interactionAnchor(store, conversationId, anchorTurn);
    bound = group.first_turn;
    anchor = { interactionId: group.id, turnIndex: anchorTurn };
  }
  const rows = store.db
    .query<Group, [number, ...number[]]>(
      `SELECT id,first_turn FROM interaction_groups WHERE conversation_id=?
       ${bound === null ? '' : `AND first_turn${anchor ? '<=' : increasing ? '>' : '<'}?`}
       ORDER BY first_turn ${increasing ? 'ASC' : 'DESC'} LIMIT ?`,
    )
    .all(conversationId, ...(bound === null ? [] : [bound]), limit);
  const accepted: Group[] = [];
  const results: InteractionSummary[] = [];
  for (const row of rows) {
    results.push(summary(store, row));
    if (bytes(results) > CONTENT_BUDGET) {
      results.pop();
      break;
    }
    accepted.push(row);
  }
  if (!accepted.length && rows.length) throw new LedgerError(413, 'response_too_large');
  if (!increasing) {
    accepted.reverse();
    results.reverse();
  }
  const resume = (group: Group | undefined, newer: boolean) =>
    group &&
    store.db
      .query(
        `SELECT 1 FROM interaction_groups WHERE conversation_id=?
         AND first_turn${newer ? '>' : '<'}? LIMIT 1`,
      )
      .get(conversationId, group.first_turn)
      ? encode(store, scope, [group.id, group.first_turn, newer ? 1 : 0])
      : null;
  return {
    interactions: results,
    cursor: resume(accepted[0], false),
    nextCursor: resume(accepted.at(-1), true),
    anchor,
  };
}
