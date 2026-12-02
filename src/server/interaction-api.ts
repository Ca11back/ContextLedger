import type {
  InteractionList,
  InteractionMessage,
  InteractionMessagePage,
  InteractionSummary,
} from '../conversation-contracts';
import { sortInteractionMessages } from '../conversation-contracts';
import { LedgerError } from './errors';
import { bad, bytes, CONTENT_BUDGET, decode, encode, integer, numbers, page } from './read-api';
import type { InteractionPreview } from './reply-reading';
import { replyReplaySource } from './reply-replay';
import type { Ledger } from './storage';

interface Group {
  id: number;
  first_turn: number;
}

interface IndexedMessage {
  request_id: number;
  turn_index: number;
  step_at: number;
  side: 'input' | 'output';
  message_index: number;
  kind: 'prompt' | 'answer' | 'refusal';
  preview_json: string;
  capture_truncated: number;
  capture_failed: number;
  host_request_id: string;
}

type MessagePosition = [
  stepAt: number,
  turnIndex: number,
  sideOrder: number,
  messageIndex: number,
  outcomeRecord: number,
  outcomeIndex: number,
  outcomeIsLatest: number,
];

const messageFields =
  "m.*,s.turn_index,r.truncated AS capture_truncated,r.completeness='error' AS capture_failed,r.host_request_id";
const groupMessages = `FROM interaction_groups g
  CROSS JOIN interaction_steps s ON s.group_id=g.id
  CROSS JOIN interaction_messages m ON m.request_id=s.request_id
  JOIN requests r ON r.id=s.request_id WHERE g.id=?`;
const SUMMARY_MESSAGES = 3;
function stepOrder(useStarts: boolean, request = 'r', step = 's') {
  return useStarts ? `${request}.report_started_at,${step}.turn_index` : `0,${step}.turn_index`;
}
function retainedOutcome(useStarts: boolean) {
  return `(r.superseded=0 OR NOT EXISTS (
    SELECT 1 FROM interaction_steps successor JOIN requests rr ON rr.id=successor.request_id
    WHERE successor.group_id=s.group_id AND rr.retry_of=r.id
    AND (${stepOrder(useStarts, 'rr', 'successor')})>(${stepOrder(useStarts)})
  ))`;
}
function retainedPrompt(useStarts: boolean) {
  // Use conversation order across groups and the selected message order within a group.
  return `(m.kind='prompt' AND
    NOT EXISTS (
      SELECT 1 FROM interaction_messages seen
      CROSS JOIN interaction_steps earlier ON earlier.request_id=seen.request_id
      CROSS JOIN interaction_groups owner ON owner.id=earlier.group_id
      ${useStarts ? 'CROSS JOIN requests earlier_request ON earlier_request.id=earlier.request_id' : ''}
      WHERE seen.side='input'
      AND json_extract(seen.preview_json,'$.inputKey')=json_extract(m.preview_json,'$.inputKey')
      AND earlier.conversation_id=s.conversation_id
      AND ((owner.first_turn,owner.id)<(g.first_turn,g.id) OR (owner.id=g.id
        AND (${stepOrder(useStarts, 'earlier_request', 'earlier')},seen.message_index)
          <(${stepOrder(useStarts)},m.message_index)))
    ))`;
}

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
  const original = JSON.parse(row.preview_json) as InteractionPreview;
  const replay = original.partial
    ? replyReplaySource(store.db, row.request_id, row.message_index)
    : null;
  const preview = replay ? (JSON.parse(replay.preview_json) as InteractionPreview) : original;
  return {
    id: `${row.request_id}:${row.side}:${row.message_index}`,
    turnIndex: row.turn_index,
    ...(row.step_at > 0 && { stepAt: row.step_at }),
    order: row.message_index + (row.side === 'output' ? 2 ** 32 : 0),
    kind: row.kind === 'prompt' ? 'user' : row.kind === 'answer' ? 'assistant' : 'refusal',
    text: preview.text,
    truncated: row.side === 'output' && !!row.capture_truncated,
    ...(original.stage && { stage: true }),
    ...(original.partial && !replay && { partial: true }),
    ...(row.side === 'output' && row.capture_failed && { failed: true }),
    ...(row.side === 'output' &&
      (original.partial || row.capture_truncated || row.capture_failed) && {
        source: { recordId: row.request_id, requestId: row.host_request_id },
      }),
    ...(replay && {
      verifiedBy: { recordId: replay.request_id, requestId: replay.host_request_id },
    }),
    ...(preview.media === undefined ? {} : { media: preview.media }),
    continuation: preview.truncated
      ? encode(store, 'text', [
          row.request_id,
          row.side,
          row.message_index,
          0,
          preview.text.length,
          'interaction',
          ...(replay ? [replay.digest] : []),
        ])
      : null,
  };
}

function messageScope(groupId: number, useStarts: boolean) {
  return `interaction-messages:${groupId}:${useStarts ? 'start' : 'receipt'}`;
}

function messagePage(
  store: Ledger,
  groupId: number,
  useStarts: boolean,
  position: MessagePosition,
  limit: number,
): InteractionMessagePage {
  const [stepAt, turnIndex, sideOrder, messageIndex, outcomeRecord, outcomeIndex, outcomeIsLatest] =
    position;
  const order = stepOrder(useStarts);
  const rows = store.db
    .query<
      IndexedMessage,
      [number, number, number, number, number, number, number, number, string, number, number]
    >(
      `SELECT ${messageFields},${useStarts ? 'r.report_started_at' : '0'} AS step_at ${groupMessages}
        AND (${retainedPrompt(useStarts)} OR (m.side='output' AND ${retainedOutcome(useStarts)} AND (
          (m.request_id=? AND m.message_index!=? AND (m.explicit_final=1 OR ?=1))
          OR (json_extract(m.preview_json,'$.stage')=1 AND (m.request_id,m.message_index)!=(?,?))
        )))
        AND (${order},m.side,m.message_index)>(?,?,?,?)
        ORDER BY ${useStarts ? 'r.report_started_at,' : ''}s.turn_index,m.side,m.message_index LIMIT ?`,
    )
    .all(
      groupId,
      outcomeRecord,
      outcomeIndex,
      outcomeIsLatest,
      outcomeRecord,
      outcomeIndex,
      stepAt,
      turnIndex,
      sideOrder ? 'output' : 'input',
      messageIndex,
      limit + 1,
    );
  const result = page(
    store,
    rows,
    limit,
    messageScope(groupId, useStarts),
    (row) => messageView(store, row),
    (row) =>
      [
        row.step_at,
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
  const useStarts = !store.db
    .query(`SELECT 1 FROM interaction_steps s JOIN requests r ON r.id=s.request_id
      WHERE s.group_id=? AND r.report_started_at IS NULL LIMIT 1`)
    .get(groupId);
  const position = decode<unknown>(store, cursor, messageScope(groupId, useStarts));
  numbers(position, 7);
  if (!position[1] || position[2]! > 1 || position[6]! > 1) bad('invalid_cursor');
  return messagePage(
    store,
    groupId,
    useStarts,
    position as MessagePosition,
    integer(params.get('limit'), 12, 1, 50),
  );
}

function summary(store: Ledger, group: Group): InteractionSummary {
  const { firstAt, lastAt, stepCount, starts } = store.db
    .query<{ firstAt: number; lastAt: number; stepCount: number; starts: number }, [number]>(
      `SELECT min(r.received_at) firstAt,max(r.received_at) lastAt,count(*) stepCount,count(r.report_started_at) starts
       FROM interaction_steps s JOIN requests r ON r.id=s.request_id WHERE s.group_id=?`,
    )
    .get(group.id)!;
  const useStarts = starts === stepCount;
  const reverseOrder = `${useStarts ? 'r.report_started_at DESC,' : ''}s.turn_index DESC`;
  const lastStep = store.db
    .query<{ failed: number }, [number]>(
      `SELECT r.completeness='error' AS failed FROM interaction_steps s
       JOIN requests r ON r.id=s.request_id WHERE s.group_id=? ORDER BY ${reverseOrder} LIMIT 1`,
    )
    .get(group.id)!;
  const lastModel = store.db
    .query<{ turn_index: number }, [number]>(
      `SELECT s.turn_index FROM interaction_steps s JOIN requests r ON r.id=s.request_id
       WHERE s.group_id=? AND r.codex_compaction=0 ORDER BY ${reverseOrder} LIMIT 1`,
    )
    .get(group.id)?.turn_index;
  const outcome = store.db
    .query<IndexedMessage, [number, number]>(
      `SELECT ${messageFields},${useStarts ? 'r.report_started_at' : '0'} AS step_at ${groupMessages}
       AND m.side='output' AND m.kind IN ('answer','refusal')
       AND (m.explicit_final=1 OR s.turn_index=?)
       AND ${retainedOutcome(useStarts)}
       ORDER BY coalesce(json_extract(m.preview_json,'$.stage'),0),${reverseOrder},m.message_index DESC LIMIT 1`,
    )
    .get(group.id, lastModel ?? 0);
  // Pin the outcome independently of the number of prompts so it is visible on the first page.
  const { messages, cursor } = messagePage(
    store,
    group.id,
    useStarts,
    [
      0,
      0,
      0,
      0,
      outcome?.request_id ?? 0,
      outcome?.message_index ?? 0,
      outcome?.turn_index === lastModel ? 1 : 0,
    ],
    SUMMARY_MESSAGES,
  );
  if (outcome) messages.push(messageView(store, outcome));
  return {
    id: group.id,
    firstTurn: group.first_turn,
    firstAt,
    lastAt,
    stepCount,
    failed: !!lastStep.failed,
    messages: sortInteractionMessages(messages),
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
