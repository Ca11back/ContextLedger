import type {
  InteractionInputContext,
  InteractionList,
  InteractionMessage,
  InteractionMessagePage,
  InteractionSummary,
} from '../conversation-contracts';
import { sortInteractionMessages } from '../conversation-contracts';
import {
  archivedCostSql,
  archivedCostView,
  type CostTotalsRow,
  safeAmountSql,
} from './archived-cost';
import { LedgerError } from './errors';
import {
  bad,
  bytes,
  CONTENT_BUDGET,
  decode,
  encode,
  inputContextId,
  integer,
  numbers,
  page,
} from './read-api';
import type { InteractionPreview } from './reply-reading';
import { replyReplaySource } from './reply-replay';
import type { Ledger } from './storage';
import { thinkingColumn, thinkingView } from './thinking-index';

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
  model: string;
  thinking_json: string | null;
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
  inclusive?: 1,
];

export interface InteractionPresentation {
  groupId: number;
  useStarts: boolean;
  outcome: IndexedMessage | null;
  outcomeIsLatest: number;
}

const messageFields = `m.*,s.turn_index,r.truncated AS capture_truncated,r.completeness='error' AS capture_failed,r.host_request_id,r.model,${thinkingColumn}`;
const groupMessages = `FROM interaction_groups g
  JOIN interaction_steps s ON s.group_id=g.id
  JOIN interaction_messages m ON m.request_id=s.request_id
  JOIN requests r ON r.id=s.request_id WHERE g.id=?`;
const SUMMARY_MESSAGES = 3;
const SUMMARY_CONTEXT_ITEMS = 8;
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
    (m.input_key IS NULL OR NOT EXISTS (
      ${earlierPrompt(useStarts, 'm.input_key', 'm.message_index')}
    )))`;
}

function earlierPrompt(useStarts: boolean, key: string, messageIndex: string) {
  return `SELECT 1 FROM interaction_messages seen
    JOIN interaction_steps earlier ON earlier.request_id=seen.request_id
    JOIN interaction_groups owner ON owner.id=earlier.group_id
    ${useStarts ? 'JOIN requests earlier_request ON earlier_request.id=earlier.request_id' : ''}
    WHERE seen.side='input'
    AND seen.input_key=${key}
    AND earlier.conversation_id=s.conversation_id
    AND ((owner.first_turn,owner.id)<(g.first_turn,g.id) OR (owner.id=g.id
      AND (${stepOrder(useStarts, 'earlier_request', 'earlier')},seen.message_index)
        <(${stepOrder(useStarts)},${messageIndex})))`;
}

async function isTimelinePromptReplay(
  store: Ledger,
  recordId: number,
  index: number,
  inputKey: string,
  useStarts: boolean,
) {
  return (
    (await store.db
      .query(`SELECT 1 FROM interaction_steps s JOIN interaction_groups g ON g.id=s.group_id
        ${useStarts ? 'JOIN requests r ON r.id=s.request_id' : ''}
        WHERE s.request_id=? AND EXISTS (${earlierPrompt(useStarts, '?', '?')})`)
      .get(recordId, inputKey, index)) !== null
  );
}

export async function isProcessInputVisible(
  store: Ledger,
  recordId: number,
  index: number,
  key: string | undefined,
  visible: Set<string>,
  useStarts: boolean,
) {
  return (
    !visible.has(`input:${index}`) &&
    (!key || !(await isTimelinePromptReplay(store, recordId, index, key, useStarts)))
  );
}

function visibleOutput(useStarts: boolean) {
  return `(m.side='output' AND ${retainedOutcome(useStarts)} AND (
    (m.request_id=? AND (m.explicit_final=1 OR ?=1))
    OR (m.preview_json::json->>'stage')::boolean::int=1
  ))`;
}

function visibleMessages(useStarts: boolean) {
  return `(${retainedPrompt(useStarts)} OR ${visibleOutput(useStarts)})`;
}

function timelineOutput(useStarts: boolean) {
  return `(${visibleOutput(useStarts)} OR (m.side='output' AND (m.request_id,m.message_index)=(?,?)))`;
}

/** The process view uses the same selection and exact source coordinates as the timeline. */
export async function timelineMessageIds(
  store: Ledger,
  presentation: InteractionPresentation,
  recordId: number,
) {
  const { groupId, useStarts, outcome, outcomeIsLatest } = presentation;
  const rows = await store.db
    .query<
      Pick<IndexedMessage, 'side' | 'message_index'>,
      [number, number, number, number, number, number]
    >(`
      SELECT m.side,m.message_index ${groupMessages} AND s.request_id=?
      AND (${retainedPrompt(useStarts)} OR ${timelineOutput(useStarts)})
    `)
    .all(
      groupId,
      recordId,
      outcome?.request_id ?? 0,
      outcomeIsLatest,
      outcome?.request_id ?? 0,
      outcome?.message_index ?? 0,
    );
  return new Set(rows.map(({ side, message_index }) => `${side}:${message_index}`));
}

export async function existingInteraction(store: Ledger, conversationId: number, groupId: number) {
  const row = await store.db
    .query<Group, [number, number]>(
      'SELECT id,first_turn FROM interaction_groups WHERE conversation_id=? AND id=?',
    )
    .get(conversationId, groupId);
  if (!row) throw new LedgerError(404, 'interaction_not_found');
  return row;
}

export async function interactionAnchor(store: Ledger, conversationId: number, turnIndex: number) {
  const row = await store.db
    .query<Group, [number, number]>(
      `SELECT g.id,g.first_turn FROM interaction_steps s
       JOIN interaction_groups g ON g.id=s.group_id
       WHERE s.conversation_id=? AND s.turn_index=?`,
    )
    .get(conversationId, turnIndex);
  if (!row) throw new LedgerError(404, 'turn_not_found');
  return row;
}

async function promptContext(store: Ledger, row: IndexedMessage) {
  const found = await store.db
    .query<
      { message_index: number; part_index: number; kind: string; label: string },
      [number, number, number]
    >(`SELECT message_index,part_index,kind,label FROM interaction_input_context
      WHERE request_id=? AND prompt_index=? ORDER BY message_index,part_index LIMIT ?`)
    .all(row.request_id, row.message_index, SUMMARY_CONTEXT_ITEMS + 1);
  const more = found.length > SUMMARY_CONTEXT_ITEMS;
  const items = found.slice(0, SUMMARY_CONTEXT_ITEMS).map(
    ({ message_index, part_index, kind, label }): InteractionInputContext => ({
      id: inputContextId(row.request_id, message_index, part_index),
      kind,
      label,
      source: {
        turnIndex: row.turn_index,
        recordId: row.request_id,
        messageIndex: message_index,
        partIndex: part_index,
      },
      continuation: encode(store, 'text', [
        row.request_id,
        'input',
        message_index,
        part_index,
        0,
        'input-context',
        row.message_index,
      ]),
    }),
  );
  return items.length ? { inputContext: items, ...(more && { inputContextMore: true }) } : {};
}

async function messageView(store: Ledger, row: IndexedMessage): Promise<InteractionMessage> {
  const original = JSON.parse(row.preview_json) as InteractionPreview;
  const replay = original.partial
    ? await replyReplaySource(store.db, row.request_id, row.message_index)
    : null;
  const preview = replay ? (JSON.parse(replay.preview_json) as InteractionPreview) : original;
  return {
    id: `${row.request_id}:${row.side}:${row.message_index}`,
    turnIndex: row.turn_index,
    ...(row.step_at > 0 && { stepAt: row.step_at }),
    order: row.message_index + (row.side === 'output' ? 2 ** 32 : 0),
    kind: row.kind === 'prompt' ? 'user' : row.kind === 'answer' ? 'assistant' : 'refusal',
    ...(row.side === 'output' && { model: row.model, ...thinkingView(row) }),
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
    ...(row.kind === 'prompt' && (await promptContext(store, row))),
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

/** Locate one visible source message without walking through every earlier message page. */
export async function locateInteractionMessage(
  store: Ledger,
  groupId: number,
  recordId: number,
  side: IndexedMessage['side'],
  index: number,
): Promise<{ messageCursor: string | null } | null> {
  const { useStarts, outcome, outcomeIsLatest } = await interactionPresentation(store, groupId);
  if (side === 'output' && outcome?.request_id === recordId && outcome.message_index === index)
    return { messageCursor: null };
  const row = await store.db
    .query<
      Pick<IndexedMessage, 'step_at' | 'turn_index'>,
      [number, number, number, number, string, number]
    >(
      `SELECT ${useStarts ? 'r.report_started_at' : '0'} AS step_at,s.turn_index
       ${groupMessages} AND ${visibleMessages(useStarts)}
       AND m.request_id=? AND m.side=? AND m.message_index=?`,
    )
    .get(groupId, outcome?.request_id ?? 0, outcomeIsLatest, recordId, side, index);
  if (!row) return null;
  const position: MessagePosition = [
    row.step_at,
    row.turn_index,
    side === 'output' ? 1 : 0,
    index,
    outcome?.request_id ?? 0,
    outcome?.message_index ?? 0,
    outcomeIsLatest,
    1,
  ];
  return { messageCursor: encode(store, messageScope(groupId, useStarts), position) };
}

async function messagePage(
  store: Ledger,
  groupId: number,
  useStarts: boolean,
  position: MessagePosition,
  limit: number,
): Promise<InteractionMessagePage> {
  const [
    stepAt,
    turnIndex,
    sideOrder,
    messageIndex,
    outcomeRecord,
    outcomeIndex,
    outcomeIsLatest,
    inclusive,
  ] = position;
  const order = stepOrder(useStarts);
  const rows = await store.db
    .query<
      IndexedMessage,
      [number, number, number, number, number, number, number, string, number, number]
    >(
      `SELECT ${messageFields},${useStarts ? 'r.report_started_at' : '0'} AS step_at ${groupMessages}
        AND ${visibleMessages(useStarts)}
        AND (m.side='input' OR (m.request_id,m.message_index)!=(?,?))
        AND (${order},m.side,m.message_index)${inclusive ? '>=' : '>'}(?,?,?,?)
        ORDER BY ${useStarts ? 'r.report_started_at,' : ''}s.turn_index,m.side,m.message_index LIMIT ?`,
    )
    .all(
      groupId,
      outcomeRecord,
      outcomeIsLatest,
      outcomeRecord,
      outcomeIndex,
      stepAt,
      turnIndex,
      sideOrder ? 'output' : 'input',
      messageIndex,
      limit + 1,
    );
  const result = await page(
    store,
    rows,
    limit,
    messageScope(groupId, useStarts),
    async (row) => await messageView(store, row),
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

export async function interactionMessages(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<InteractionMessagePage> {
  const groupId = integer(params.get('interaction'), 0, 1);
  if (!groupId || params.has('anchor') || params.has('start') || params.has('cursor')) bad();
  await existingInteraction(store, conversationId, groupId);
  const cursor = params.get('messages');
  if (cursor === null) bad();
  const useStarts = !(await store.db
    .query(`SELECT 1 FROM interaction_steps s JOIN requests r ON r.id=s.request_id
      WHERE s.group_id=? AND r.report_started_at IS NULL LIMIT 1`)
    .get(groupId));
  const position = decode<unknown>(store, cursor, messageScope(groupId, useStarts));
  if (Array.isArray(position) && position.length === 8) {
    numbers(position, 8);
    if (position[7] !== 1) bad('invalid_cursor');
  } else numbers(position, 7);
  if (!position[1] || position[2]! > 1 || position[6]! > 1) bad('invalid_cursor');
  return await messagePage(
    store,
    groupId,
    useStarts,
    position as MessagePosition,
    integer(params.get('limit'), 12, 1, 50),
  );
}

export async function interactionPresentation(
  store: Ledger,
  groupId: number,
  useStarts?: boolean,
): Promise<InteractionPresentation> {
  useStarts ??= !(await store.db
    .query(`SELECT 1 FROM interaction_steps s JOIN requests r ON r.id=s.request_id
      WHERE s.group_id=? AND r.report_started_at IS NULL LIMIT 1`)
    .get(groupId));
  const reverseOrder = `${useStarts ? 'r.report_started_at DESC,' : ''}s.turn_index DESC`;
  const lastModel = (
    await store.db
      .query<{ turn_index: number }, [number]>(
        `SELECT s.turn_index FROM interaction_steps s JOIN requests r ON r.id=s.request_id
       WHERE s.group_id=? AND r.request_kind != 'compaction' ORDER BY ${reverseOrder} LIMIT 1`,
      )
      .get(groupId)
  )?.turn_index;
  const outcome = await store.db
    .query<IndexedMessage, [number, number]>(
      `SELECT ${messageFields},${useStarts ? 'r.report_started_at' : '0'} AS step_at ${groupMessages}
       AND m.side='output' AND m.kind IN ('answer','refusal')
       AND (m.explicit_final=1 OR s.turn_index=?)
       AND ${retainedOutcome(useStarts)}
       ORDER BY coalesce((m.preview_json::json->>'stage')::boolean::int,0),${reverseOrder},m.message_index DESC LIMIT 1`,
    )
    .get(groupId, lastModel ?? 0);
  return {
    groupId,
    useStarts,
    outcome,
    outcomeIsLatest: outcome?.turn_index === lastModel ? 1 : 0,
  };
}

// Check the entire group in one round trip. Process inputs are [index, replayKey?].
// An input absent from the timeline can still be a replay of an earlier prompt.
async function hasProcess(store: Ledger, presentation: InteractionPresentation) {
  const { groupId, useStarts, outcome, outcomeIsLatest } = presentation;
  const index = '(item.value->>0)::integer';
  const key = '(item.value->>1)';
  const process = await store.db
    .query(`
    SELECT 1 FROM interaction_groups g JOIN interaction_steps s ON s.group_id=g.id
    JOIN requests r ON r.id=s.request_id JOIN interaction_process p ON p.request_id=s.request_id
    WHERE g.id=? AND (
      r.completeness!='complete' OR r.superseded=1 OR r.retry_of_turn IS NOT NULL
      OR r.truncated=1 OR r.context_reset IS NOT NULL OR p.inputs IS NULL
      OR p.output_count > (
        SELECT count(*) FROM interaction_messages m
        WHERE m.request_id=s.request_id AND m.message_index<p.output_count AND ${timelineOutput(useStarts)}
      )
      OR EXISTS (
        SELECT 1 FROM json_array_elements(p.inputs::json) item
        WHERE NOT EXISTS (
          SELECT 1 FROM interaction_messages m WHERE m.request_id=s.request_id
          AND m.side='input' AND m.message_index=${index}
          AND (m.input_key=${key} OR ${retainedPrompt(useStarts)})
        ) AND (${key} IS NULL OR NOT EXISTS (${earlierPrompt(useStarts, key, index)}))
      )
    ) LIMIT 1`)
    .get(
      groupId,
      outcome?.request_id ?? 0,
      outcomeIsLatest,
      outcome?.request_id ?? 0,
      outcome?.message_index ?? 0,
    );
  return process !== null;
}

async function summary(
  store: Ledger,
  group: Group,
  archivedCost: InteractionSummary['archivedCost'],
): Promise<InteractionSummary> {
  const { firstAt, lastAt, stepCount, starts } = (await store.db
    .query<{ firstAt: number; lastAt: number; stepCount: number; starts: number }, [number]>(
      `SELECT min(r.audit_at) "firstAt",max(r.audit_at) "lastAt",count(*) "stepCount",count(r.report_started_at) starts
       FROM interaction_steps s JOIN requests r ON r.id=s.request_id WHERE s.group_id=?`,
    )
    .get(group.id))!;
  const useStarts = starts === stepCount;
  const reverseOrder = `${useStarts ? 'r.report_started_at DESC,' : ''}s.turn_index DESC`;
  const lastStep = await store.db
    .query<{ failed: number; partial: number }, [number]>(
      `SELECT r.completeness='error' AS failed,r.completeness='partial' AND r.truncated=0 AS partial FROM interaction_steps s
       JOIN requests r ON r.id=s.request_id WHERE s.group_id=? ORDER BY ${reverseOrder} LIMIT 1`,
    )
    .get(group.id);
  if (!lastStep) throw new LedgerError(404, 'interaction_not_found');
  const presentation = await interactionPresentation(store, group.id, useStarts);
  const { outcome, outcomeIsLatest } = presentation;
  // Pin the outcome independently of the number of prompts so it is visible on the first page.
  const { messages, cursor } = await messagePage(
    store,
    group.id,
    useStarts,
    [0, 0, 0, 0, outcome?.request_id ?? 0, outcome?.message_index ?? 0, outcomeIsLatest],
    SUMMARY_MESSAGES,
  );
  if (outcome) messages.push(await messageView(store, outcome));
  return {
    id: group.id,
    firstTurn: group.first_turn,
    firstAt,
    lastAt,
    stepCount,
    archivedCost,
    hasProcess: await hasProcess(store, presentation),
    failed: !!lastStep.failed,
    ...(lastStep.partial && { partial: true }),
    messages: sortInteractionMessages(messages),
    messageCursor: cursor,
  };
}

async function interactionCosts(store: Ledger, groups: Group[]) {
  const costs = new Map<number, NonNullable<InteractionSummary['archivedCost']>>();
  if (!groups.length) return costs;
  const rows = await store.db
    .query<CostTotalsRow & { groupId: number }, number[]>(
      `WITH steps AS (
        SELECT group_id,request_id FROM interaction_steps WHERE group_id IN (${groups.map(() => '?').join(',')})
      ), roots AS (
        SELECT group_id,request_id AS id FROM steps
        UNION ALL
        SELECT s.group_id,l.search_record_id FROM steps s
        JOIN search_links l ON l.consumer_record_id=s.request_id
      )
      SELECT roots.group_id AS "groupId",
        ${archivedCostSql(safeAmountSql('r.charge_quota'), safeAmountSql('r.charge_usd'))}
      FROM roots JOIN requests r ON r.id=roots.id GROUP BY roots.group_id`,
    )
    .all(...groups.map(({ id }) => id));
  for (const row of rows) costs.set(row.groupId, archivedCostView(row));
  return costs;
}

export async function interactions(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<InteractionList> {
  if (!(await store.db.query('SELECT 1 FROM conversations WHERE id=?').get(conversationId)))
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
    const group = await existingInteraction(store, conversationId, groupId);
    if (firstTurn !== group.first_turn || direction > 1) bad('invalid_cursor');
    increasing = direction === 1;
    bound = firstTurn;
  } else if (anchorTurn) {
    const group = await interactionAnchor(store, conversationId, anchorTurn);
    bound = group.first_turn;
    anchor = { interactionId: group.id, turnIndex: anchorTurn };
  }
  const rows = await store.db
    .query<Group, [number, ...number[]]>(
      `SELECT id,first_turn FROM interaction_groups WHERE conversation_id=?
       ${bound === null ? '' : `AND first_turn${anchor ? '<=' : increasing ? '>' : '<'}?`}
       ORDER BY first_turn ${increasing ? 'ASC' : 'DESC'} LIMIT ?`,
    )
    .all(conversationId, ...(bound === null ? [] : [bound]), limit);
  const accepted: Group[] = [];
  const results: InteractionSummary[] = [];
  const costs = await interactionCosts(store, rows);
  for (const row of rows) {
    results.push(await summary(store, row, costs.get(row.id)));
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
  const resume = async (group: Group | undefined, newer: boolean) =>
    group &&
    (await store.db
      .query(
        `SELECT 1 FROM interaction_groups WHERE conversation_id=?
         AND first_turn${newer ? '>' : '<'}? LIMIT 1`,
      )
      .get(conversationId, group.first_turn))
      ? encode(store, scope, [group.id, group.first_turn, newer ? 1 : 0])
      : null;
  return {
    interactions: results,
    cursor: await resume(accepted[0], false),
    nextCursor: await resume(accepted.at(-1), true),
    anchor,
  };
}
