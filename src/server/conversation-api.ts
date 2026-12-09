import { type ArchivedCost, safeArchivedAmount } from '../archived-cost-contracts';
import { type Envelope, object, type RecordMeta } from '../contracts';
import type {
  ConversationActivity,
  ConversationActivityTurns,
  ConversationDetail,
  ConversationList,
  ConversationRow,
  Fragment,
  FragmentPage,
  LookupResult,
  ReadingLocation,
  RequestList,
  RequestRow,
  SearchSummary,
  TextChunk,
  TurnList,
  TurnSummary,
} from '../conversation-contracts';
import { TEXT_CHUNK_CHARS } from '../conversation-contracts';
import { activityBucket, activityDays, activityRange, DAY_MS } from './activity-time';
import { archivedCostUnit, readArchivedConversationCost } from './archived-cost';
import { hash } from './codec';
import { LedgerError } from './errors';
import { adminHttp } from './http';
import {
  existingInteraction,
  type InteractionPresentation,
  interactionAnchor,
  interactionMessages,
  interactionPresentation,
  interactions,
  isProcessInputVisible,
  timelineMessageIds,
} from './interaction-api';
import { type Completeness, normalizeEnvelope } from './normalize';
import type { NormalizedMessage } from './normalize/types';
import { processInputs, replayKey, requestHistoryBoundary } from './process-index';
import {
  bad,
  boundedJson,
  bytes,
  CONTENT_BUDGET,
  decode,
  encode,
  inputContextId,
  integer,
  numbers,
  page,
  type TextPosition,
} from './read-api';
import { safeEnd, splitsSurrogate } from './record-view';
import { interactionText } from './reply-reading';
import { replyReplaySource } from './reply-replay';
import type { Statistics } from './statistics';
import type { Ledger } from './storage';

export { boundedJson } from './read-api';

type Args = (string | number | null)[];
interface RequestDb extends RecordMeta, Statistics {
  protocol: string;
  completeness: Completeness;
  input_tokens: number | null;
  output_tokens: number | null;
  charge_quota: number | null;
  conversation_id: number | null;
  turn_index: number | null;
  link_rule: TurnSummary['linkRule'];
  parent_id: number | null;
  context_reset: TurnSummary['contextReset'];
  evidence_count: number;
  parent_coverage: number;
  stop_reason: string | null;
  retry_of_turn: number | null;
  superseded: number;
  search_summary: string | null;
}
interface ConversationDb extends Statistics {
  id: number;
  title: string;
  first_at: number;
  last_at: number;
  own_turns: number;
  inherited_turns: number;
  models: string;
  more_models: number;
  input_tokens: number | null;
  output_tokens: number | null;
  charge_quota: number | null;
  charge_partial: number;
  known_charge: number;
  unknown_charge: number;
  known_charge_usd: number;
  unknown_charge_usd: number;
  search_known_charge: number;
  search_unknown_charge: number;
  search_known_charge_usd: number;
  search_unknown_charge_usd: number;
  has_error: number;
  forked_from_conversation: number | null;
  forked_from_turn: number | null;
  forked_from_thread: number | null;
  branch_count: number;
  declared_branch_count: number;
  subagent_of: number | null;
  agent_name: string | null;
  subagent_kind: string | null;
  subagent_count: number;
  user_label: string | null;
  token_label: string | null;
  search_count: number;
}
const requestColumns = `id,received_at,source,host_request_id,model,user_label,token_label,truncated,media,duration_ms,
  protocol,completeness,input_tokens,output_tokens,charge_quota,cache_read_tokens,cache_write_tokens,input_total_tokens,charge_usd,conversation_id,turn_index,link_rule,parent_id,
  context_reset,evidence_count,parent_coverage,stop_reason,retry_of_turn,superseded,search_summary`;
const scopedRequestColumns = requestColumns
  .split(',')
  .map((c) => `r.${c.trim()}`)
  .join(',');
const conversationSelect = `SELECT c.*, t.subagent_of, t.agent_name, t.subagent_kind,
  CASE WHEN c.id=t.primary_conversation_id THEN coalesce(t.subagent_count,0) ELSE 0 END AS subagent_count,
  origin.primary_conversation_id AS forked_from_thread,
  CASE WHEN c.id=t.primary_conversation_id THEN (
    SELECT count(*) FROM threads child JOIN conversations branch ON branch.id=child.primary_conversation_id
    WHERE child.forked_thread_key=t.thread_key AND child.fork_conflict=0
      AND branch.forked_from_conversation IS NOT c.id
  ) ELSE 0 END AS declared_branch_count,
  (SELECT user_label FROM requests WHERE conversation_id=c.id ORDER BY turn_index LIMIT 1) AS user_label,
  (SELECT token_label FROM requests WHERE conversation_id=c.id ORDER BY turn_index LIMIT 1) AS token_label
  FROM conversations c LEFT JOIN threads t ON t.thread_key=c.thread_key
  LEFT JOIN threads origin ON origin.thread_key=t.forked_thread_key AND t.fork_conflict=0
    AND c.id=t.primary_conversation_id`;
function id(value: string) {
  return integer(value, 0, 1);
}
function cap(value: string, limit = 128) {
  return value.slice(0, safeEnd(value, limit));
}
function existingConversation(store: Ledger, value: number): ConversationDb {
  const row = store.db
    .query<ConversationDb, [number]>(`${conversationSelect} WHERE c.id=?`)
    .get(value);
  if (!row) throw new LedgerError(404, 'conversation_not_found');
  return row;
}
function existingRequest(store: Ledger, value: number): RequestDb {
  const row = store.db
    .query<RequestDb, [number]>(`SELECT ${requestColumns} FROM requests WHERE id=?`)
    .get(value);
  if (!row) throw new LedgerError(404, 'record_not_found');
  return row;
}
function title(store: Ledger, value: number): string | null {
  return (
    store.db
      .query<{ title: string }, [number]>('SELECT title FROM conversations WHERE id=?')
      .get(value)?.title ?? null
  );
}
function conversationCost(store: Ledger, row: ConversationDb): ArchivedCost {
  const requestCount = row.own_turns + row.search_count;
  const quotaKnown = requestCount - row.unknown_charge - row.search_unknown_charge;
  const usdKnown = requestCount - row.unknown_charge_usd - row.search_unknown_charge_usd;
  const quota = addArchivedSubtotals(row.known_charge, row.search_known_charge);
  const usd = addArchivedSubtotals(row.known_charge_usd, row.search_known_charge_usd);
  if (quota === null || usd === null) {
    const verified = readArchivedConversationCost(store.db, row.id, requestCount);
    if (verified) return verified;
  }
  const unavailable = { total: null, knownCount: null, missingCount: null };
  return {
    requestCount,
    quota: quota === null ? unavailable : archivedCostUnit(requestCount, quotaKnown, quota),
    usd: usd === null ? unavailable : archivedCostUnit(requestCount, usdKnown, usd),
  };
}

function rowView(store: Ledger, row: ConversationDb): ConversationRow {
  return {
    ...statisticsView(row),
    id: row.id,
    title: cap(row.title, 120),
    user: cap(row.user_label ?? '', 256),
    token: cap(row.token_label ?? '', 256),
    models: (JSON.parse(row.models) as string[]).slice(0, 4).map((m) => cap(m, 256)),
    moreModels: !!row.more_models,
    ownTurns: row.own_turns,
    inheritedTurns: row.inherited_turns,
    firstAt: row.first_at,
    lastAt: row.last_at,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    charge: row.charge_quota,
    chargePartial: !!row.charge_partial,
    archivedCost: conversationCost(store, row),
    hasError: !!row.has_error,
    forkedFrom:
      row.forked_from_conversation === null
        ? null
        : { id: row.forked_from_conversation, turn: row.forked_from_turn! },
    ...(row.forked_from_thread !== null && { forkedFromThread: { id: row.forked_from_thread } }),
    branchCount: row.branch_count + row.declared_branch_count,
    subagentOf:
      row.subagent_of === null
        ? null
        : { id: row.subagent_of, title: title(store, row.subagent_of) ?? '来源已被容量清理删除' },
    agentName: row.agent_name,
    subagentKind: row.subagent_kind,
    subagentCount: row.subagent_count,
    searchCount: row.search_count,
  };
}

function addArchivedSubtotals(own: number, search: number) {
  return safeArchivedAmount(own) === null || safeArchivedAmount(search) === null
    ? null
    : own + search;
}
function turnView(row: RequestDb): TurnSummary {
  return {
    ...statisticsView(row),
    turnIndex: row.turn_index!,
    recordId: row.id,
    requestId: row.host_request_id,
    receivedAt: row.received_at,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    charge: row.charge_quota,
    durationMs: row.duration_ms,
    failed: row.completeness === 'error',
    truncated: !!row.truncated,
    linkRule: row.link_rule,
    contextReset: row.context_reset,
    media: !!row.media,
    stopReason: row.stop_reason,
    retryOf: row.retry_of_turn,
    superseded: !!row.superseded,
  };
}
function requestView(store: Ledger, row: RequestDb): RequestRow {
  const search = searchSummary(row.search_summary);
  // One indexed lookup per search row, bounded by the list's maximum of 50 rows.
  const linked = search
    ? store.db
        .query<{ conversationId: number; turnIndex: number }, [number]>(
          `SELECT r.conversation_id AS conversationId,r.turn_index AS turnIndex
           FROM search_links l JOIN requests r ON r.id=l.consumer_record_id
           WHERE l.search_record_id=?`,
        )
        .get(row.id)
    : null;
  return {
    ...statisticsView(row),
    recordId: row.id,
    requestId: row.host_request_id,
    receivedAt: row.received_at,
    source: row.source,
    user: row.user_label,
    token: row.token_label,
    model: row.model,
    protocol: row.protocol,
    failed: row.completeness === 'error',
    truncated: !!row.truncated,
    media: !!row.media,
    durationMs: row.duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    charge: row.charge_quota,
    conversationId: row.conversation_id,
    turnIndex: row.turn_index,
    search: search ? { ...search, linked: linked ?? null } : null,
  };
}
function searchSummary(value: string | null): Omit<SearchSummary, 'recordId'> | null {
  return value === null ? null : JSON.parse(value);
}
function messageSearches(store: Ledger, recordId: number, itemIndex: number): SearchSummary[] {
  const result: SearchSummary[] = [];
  const rows = store.db
    .query<{ id: number; search_summary: string }, [number, number]>(
      `SELECT r.id,r.search_summary FROM search_links l
       JOIN requests r ON r.id=l.search_record_id
       WHERE l.consumer_record_id=? AND l.item_index=? ORDER BY l.part_index`,
    )
    .iterate(recordId, itemIndex);
  for (const row of rows) {
    const summary = searchSummary(row.search_summary);
    if (summary) result.push({ recordId: row.id, ...summary });
    // Stop reading once a single message header cannot fit; never silently drop a search.
    if (bytes(result) > CONTENT_BUDGET) throw new LedgerError(413, 'response_too_large');
  }
  return result;
}
function statisticsView(row: Statistics) {
  return {
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    inputTotalTokens: row.input_total_tokens,
    chargeUsd: row.charge_usd,
  };
}
function filters(params: URLSearchParams, conversation: boolean) {
  const where: string[] = [];
  const args: Args = [];
  const scope: string[] = [];
  for (const key of ['request', 'user', 'token', 'model', 'status', 'kind', 'from', 'to']) {
    const value = params.get(key);
    if (value === null) continue;
    if (value.length === 0 || value.length > 512) bad();
    if (key === 'request' && conversation) bad();
    scope.push(key, value);
    if (key === 'kind') {
      if (!conversation || !['main', 'subagent', 'all'].includes(value)) bad();
      if (value !== 'all') where.push(`t.subagent_of IS ${value === 'main' ? '' : 'NOT '}NULL`);
    } else if (key === 'from' || key === 'to') {
      const number = integer(value, 0);
      where.push(
        `${conversation ? (key === 'from' ? 'c.last_at' : 'c.first_at') : 'r.received_at'} ${key === 'from' ? '>=' : '<='} ?`,
      );
      args.push(number);
    } else if (key === 'status') {
      if (value !== 'error') bad();
      where.push(conversation ? 'c.has_error=1' : "r.completeness='error'");
    } else {
      const column = {
        request: 'host_request_id',
        user: 'user_label',
        token: 'token_label',
        model: 'model',
      }[key]!;
      if (conversation)
        where.push(
          `EXISTS(SELECT 1 FROM requests f WHERE f.conversation_id=c.id AND f.${column}=?)`,
        );
      else where.push(`r.${column}=?`);
      args.push(value);
    }
  }
  const title = params.get('title');
  if (title !== null) {
    if (!conversation || title.length > 512 || !title.trim()) bad();
    // Literal substring match. SQLite lower() folds ASCII and leaves other scripts as written.
    where.push('instr(lower(c.title),lower(?))>0');
    args.push(title.trim());
    scope.push('title', hash(title.trim()));
  }
  if (
    params.has('from') &&
    params.has('to') &&
    Number(params.get('from')) > Number(params.get('to'))
  )
    bad();
  return { where, args, scope: JSON.stringify(scope) };
}
export function conversations(store: Ledger, params: URLSearchParams): ConversationList {
  const { where, args, scope: filter } = filters(params, true);
  const sort = params.get('sort') ?? 'recent';
  if (sort !== 'recent' && sort !== 'cost') bad();
  // Preserve the existing/default recent scope across upgrades.
  const scope = sort === 'recent' ? `conversations:${filter}` : `conversations:cost:${filter}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  if (params.has('cursor')) {
    const pos = decode<unknown>(store, params.get('cursor')!, scope);
    if (sort === 'cost') {
      if (
        !Array.isArray(pos) ||
        pos.length !== 2 ||
        (pos[0] !== null && (typeof pos[0] !== 'number' || !Number.isFinite(pos[0]))) ||
        !Number.isSafeInteger(pos[1]) ||
        pos[1] < 1
      )
        bad('invalid_cursor');
      existingConversation(store, pos[1]);
      if (pos[0] === null) {
        where.push('(c.charge_quota IS NULL AND c.id<?)');
        args.push(pos[1]);
      } else {
        where.push('(c.charge_quota<? OR (c.charge_quota=? AND c.id<?) OR c.charge_quota IS NULL)');
        args.push(pos[0], pos[0], pos[1]);
      }
    } else {
      numbers(pos, 2);
      existingConversation(store, pos[1]!);
      where.push('(c.last_at<? OR (c.last_at=? AND c.id<?))');
      args.push(pos[0]!, pos[0]!, pos[1]!);
    }
  }
  const order =
    sort === 'cost' ? 'c.charge_quota DESC NULLS LAST,c.id DESC' : 'c.last_at DESC,c.id DESC';
  const rows = store.db
    .query<ConversationDb, Args>(
      `${conversationSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`,
    )
    .all(...args, limit + 1);
  return page(
    store,
    rows,
    limit,
    scope,
    (r) => rowView(store, r),
    (r) => [sort === 'cost' ? r.charge_quota : r.last_at, r.id],
  );
}
export function requests(store: Ledger, params: URLSearchParams): RequestList {
  const { where, args, scope: filter } = filters(params, false);
  const scope = `requests:${filter}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  if (params.has('cursor')) {
    const pos = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(pos, 2);
    existingRequest(store, pos[1]!);
    where.push('(r.received_at<? OR (r.received_at=? AND r.id<?))');
    args.push(pos[0]!, pos[0]!, pos[1]!);
  }
  const rows = store.db
    .query<RequestDb, Args>(
      `SELECT ${scopedRequestColumns} FROM requests r
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.received_at DESC,r.id DESC LIMIT ?`,
    )
    .all(...args, limit + 1);
  return page(
    store,
    rows,
    limit,
    scope,
    (r) => requestView(store, r),
    (r) => [r.received_at, r.id],
  );
}
export function requestDetail(store: Ledger, recordId: number): RequestRow {
  return boundedJson(requestView(store, existingRequest(store, recordId))) as RequestRow;
}
export function lookup(store: Ledger, params: URLSearchParams): LookupResult {
  const q = params.get('q');
  if (q === null || q.length === 0 || q.length > 512) bad();
  const candidates = store.db
    .query<LookupResult['candidates'][number], [string]>(
      `SELECT r.id AS recordId,r.conversation_id AS conversationId,r.turn_index AS turnIndex,
       s.group_id AS interactionId,r.source,r.received_at AS receivedAt
       FROM requests r LEFT JOIN interaction_steps s ON s.request_id=r.id
       WHERE r.host_request_id=? ORDER BY r.received_at DESC,r.id DESC LIMIT 10`,
    )
    .all(q);
  return { candidates };
}
export function readingLocation(
  store: Ledger,
  conversationId: number,
  turnIndex: number | null,
): ReadingLocation | null {
  if (turnIndex !== null) {
    if (
      store.db
        .query('SELECT 1 FROM requests WHERE conversation_id=? AND turn_index=?')
        .get(conversationId, turnIndex)
    )
      return null;
    return store.db
      .query<ReadingLocation, [number, number]>(
        `SELECT r.id AS recordId,r.conversation_id AS conversationId,r.turn_index AS turnIndex
         FROM reading_locations l JOIN requests r ON r.id=l.request_id
         WHERE l.conversation_id=? AND l.turn_index=?`,
      )
      .get(conversationId, turnIndex);
  }
  if (store.db.query('SELECT 1 FROM conversations WHERE id=?').get(conversationId)) return null;
  const candidates = store.db
    .query<ReadingLocation & { requests: number }, [number]>(
      `SELECT min(r.id) AS recordId,r.conversation_id AS conversationId,
        NULL AS turnIndex,count(*) AS requests FROM reading_locations l
       JOIN requests r ON r.id=l.request_id WHERE l.conversation_id=?
       GROUP BY r.conversation_id LIMIT 2`,
    )
    .all(conversationId);
  if (candidates.length !== 1) return null;
  const { requests, ...location } = candidates[0];
  return location.conversationId !== null || requests === 1 ? location : null;
}
export function relations(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
  kind: 'branches' | 'subagents',
) {
  existingConversation(store, conversationId);
  const scope = `${kind}:${conversationId}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  const args: Args = [conversationId];
  let cursorWhere = '';
  if (params.has('cursor')) {
    const p = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(p, 1);
    existingConversation(store, p[0]!);
    cursorWhere = ' AND c.id>?';
    args.push(p[0]!);
  }
  const condition =
    kind === 'branches'
      ? `c.id IN (
          SELECT id FROM conversations WHERE forked_from_conversation=?1
          UNION
          SELECT child.primary_conversation_id FROM threads parent JOIN threads child
          ON child.forked_thread_key=parent.thread_key AND child.fork_conflict=0
          WHERE parent.primary_conversation_id=?1
        )`
      : 't.subagent_of=? AND c.id=t.primary_conversation_id';
  const rows = store.db
    .query<ConversationDb, Args>(
      `${conversationSelect} WHERE ${condition}${cursorWhere} ORDER BY c.id LIMIT ?`,
    )
    .all(...args, limit + 1);
  return page(
    store,
    rows,
    limit,
    scope,
    (r) => rowView(store, r),
    (r) => [r.id],
  );
}
export function conversationDetail(store: Ledger, conversationId: number): ConversationDetail {
  const row = existingConversation(store, conversationId);
  const conversation = rowView(store, row);
  const branches = relations(
    store,
    conversationId,
    new URLSearchParams({ limit: '20' }),
    'branches',
  ).rows;
  const subagents = relations(
    store,
    conversationId,
    new URLSearchParams({ limit: '20' }),
    'subagents',
  ).rows;
  const forkTitle =
    row.forked_from_conversation === null ? null : title(store, row.forked_from_conversation);
  const forkExists =
    row.forked_from_conversation !== null &&
    !!store.db
      .query('SELECT id FROM requests WHERE conversation_id=? AND turn_index=?')
      .get(row.forked_from_conversation, row.forked_from_turn);
  const parentTitle = row.subagent_of === null ? null : title(store, row.subagent_of);
  const declaredForkTitle =
    row.forked_from_thread === null ? null : title(store, row.forked_from_thread);
  const result: ConversationDetail = {
    conversation,
    forkedFrom:
      row.forked_from_conversation === null
        ? null
        : {
            id: row.forked_from_conversation,
            turn: row.forked_from_turn!,
            title: forkTitle,
            removed: !forkExists,
          },
    ...(row.forked_from_thread !== null && {
      forkedFromThread: {
        id: row.forked_from_thread,
        title: declaredForkTitle,
        removed: declaredForkTitle === null,
      },
    }),
    branchesPreview: branches.map((r) => {
      const atTurn = r.forkedFrom?.id === conversationId ? r.forkedFrom.turn : null;
      const interaction =
        atTurn === null
          ? null
          : store.db
              .query<{ group_id: number }, [number, number]>(
                'SELECT group_id FROM interaction_steps WHERE conversation_id=? AND turn_index=?',
              )
              .get(conversationId, atTurn);
      return {
        atTurn,
        ...(interaction && { interactionId: interaction.group_id }),
        id: r.id,
        title: r.title,
      };
    }),
    branchCount: conversation.branchCount,
    subagentOf:
      row.subagent_of === null
        ? null
        : { id: row.subagent_of, title: parentTitle, removed: parentTitle === null },
    subagentsPreview: subagents.map((r) => ({ id: r.id, title: r.title, agentName: r.agentName })),
    subagentCount: row.subagent_count,
    lastTurnIndex:
      store.db
        .query<{ last: number | null }, [number]>(
          'SELECT max(turn_index) AS last FROM requests WHERE conversation_id=?',
        )
        .get(conversationId)?.last ?? null,
  };
  while (
    bytes(result) > CONTENT_BUDGET &&
    (result.branchesPreview.length || result.subagentsPreview.length)
  ) {
    if (result.branchesPreview.length >= result.subagentsPreview.length)
      result.branchesPreview.pop();
    else result.subagentsPreview.pop();
  }
  return boundedJson(result) as ConversationDetail;
}
function start(store: Ledger, conversationId: number, params: URLSearchParams) {
  existingConversation(store, conversationId);
  if (params.has('cursor') && (params.has('startTurn') || params.has('fromTurn'))) bad();
  if (params.has('startTurn') && params.has('fromTurn')) bad();
  // fromTurn: the first existing turn at or after n (retention can leave gaps); no 404.
  if (params.has('fromTurn')) return integer(params.get('fromTurn'), 0, 1);
  if (!params.has('startTurn')) return 0;
  const turn = integer(params.get('startTurn'), 0, 1);
  if (
    !store.db
      .query('SELECT id FROM requests WHERE conversation_id=? AND turn_index=?')
      .get(conversationId, turn)
  )
    throw new LedgerError(404, 'turn_not_found');
  return turn;
}
export function turns(store: Ledger, conversationId: number, params: URLSearchParams): TurnList {
  let after = start(store, conversationId, params);
  const scope = `turns:${conversationId}`;
  let inclusive = after !== 0;
  const limit = integer(params.get('limit'), 50, 1, 100);
  if (params.has('cursor')) {
    const p = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(p, 2);
    const record = existingRequest(store, p[1]!);
    if (record.conversation_id !== conversationId || record.turn_index !== p[0])
      bad('invalid_cursor');
    after = p[0]!;
    inclusive = false;
  }
  const rows = store.db
    .query<RequestDb, [number, number, number]>(
      `SELECT ${requestColumns} FROM requests WHERE conversation_id=? AND turn_index${inclusive ? '>=' : '>'}? ORDER BY turn_index LIMIT ?`,
    )
    .all(conversationId, after, limit + 1);
  const result = page(store, rows, limit, scope, turnView, (r) => [r.turn_index, r.id]);
  return { turns: result.rows, cursor: result.cursor };
}

interface ActivityTurnDb {
  id: number;
  received_at: number;
  turn_index: number;
}

export function conversationActivity(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): ConversationActivity | ConversationActivityTurns {
  const { from, to, zone, clock } = activityRange(params);
  const date = params.get('date');
  const hour = integer(params.get('hour'), -1, 0, 23);
  const cursor = params.get('cursor');
  const ownRange = 'conversation_id=? AND received_at BETWEEN ? AND ? AND turn_index IS NOT NULL';
  existingConversation(store, conversationId);

  if (date === null && hour === -1) {
    if (cursor !== null || params.has('limit')) bad();
    const rows = store.db.query<{ received_at: number }, [number, number, number]>(
      `SELECT received_at FROM requests WHERE ${ownRange}`,
    );
    return activityDays(clock, rows.iterate(conversationId, from, to));
  }

  if (date === null || hour === -1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) bad();
  const midnight = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) bad();
  const limit = integer(params.get('limit'), 50, 1, 100);
  const scope = JSON.stringify(['activity', conversationId, from, to, zone, date, hour]);
  // A local hour can map to multiple UTC intervals. Prefilter by the maximum possible
  // offset in either direction and verify the wall-clock bucket for every candidate.
  const wallTime = midnight + hour * 3_600_000;
  const startAt = Math.max(from, wallTime - DAY_MS);
  const endAt = Math.min(to, wallTime + DAY_MS + 3_600_000 - 1);
  let afterAt = startAt;
  let afterId = 0;
  if (cursor !== null) {
    const position = decode<unknown>(store, cursor, scope);
    numbers(position, 2);
    [afterAt, afterId] = position as [number, number];
    const row = existingRequest(store, afterId);
    if (row.conversation_id !== conversationId || row.received_at !== afterAt || !row.turn_index)
      bad('invalid_cursor');
  }
  const candidates = store.db.query<ActivityTurnDb, [number, number, number, number, number]>(
    `SELECT id, received_at, turn_index FROM requests WHERE ${ownRange}
      AND (received_at,id)>(?,?) ORDER BY received_at,id`,
  );
  const rows: ActivityTurnDb[] = [];
  for (const row of candidates.iterate(conversationId, startAt, endAt, afterAt, afterId)) {
    const bucket = activityBucket(clock, row.received_at);
    if (bucket.date !== date || bucket.hour !== hour) continue;
    rows.push(row);
    if (rows.length > limit) break;
  }
  const result = page(
    store,
    rows,
    limit,
    scope,
    (row) => ({ turnIndex: row.turn_index, receivedAt: row.received_at }),
    (row) => [row.received_at, row.id],
  );
  return { turns: result.rows, cursor: result.cursor };
}

interface DisplayMessage {
  message: NormalizedMessage;
  leadingHistory: boolean;
}
function normalizeRecord(store: Ledger, recordId: number) {
  let envelope: Envelope;
  try {
    envelope = JSON.parse(new TextDecoder().decode(store.restore(recordId)));
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(500, 'invalid_stored_json');
  }
  return normalizeEnvelope(envelope);
}
function messages(store: Ledger, row: RequestDb): DisplayMessage[] {
  const normalized = normalizeRecord(store, row.id);
  const coverage = row.parent_coverage ?? 0;
  return [
    ...normalized.input.slice(coverage).map((message) => ({
      message,
      leadingHistory: row.parent_id === null && message.index < normalized.leadingHistoryCount,
    })),
    ...normalized.output.map((message) => ({ message, leadingHistory: false })),
  ];
}

function processMessages(
  store: Ledger,
  row: RequestDb,
  presentation: InteractionPresentation,
): DisplayMessage[] {
  const normalized = normalizeRecord(store, row.id);
  const visible = timelineMessageIds(store, presentation, row.id);
  const input = processInputs(store.db, normalized, row).filter((message) =>
    isProcessInputVisible(
      store,
      row.id,
      message.index,
      replayKey(message),
      visible,
      presentation.useStarts,
    ),
  );
  const output = normalized.output.filter((message) => !visible.has(`output:${message.index}`));
  return [...input, ...output].map((message) => ({ message, leadingHistory: false }));
}

function messageId(row: RequestDb, message: NormalizedMessage) {
  return `${row.id}:${message.side}:${message.index}`;
}
function renderTextChunk(
  store: Ledger,
  position: TextPosition,
  text: string,
  maxBytes: number,
): TextChunk {
  const [recordId, side, index, partIndex, offset] = position;
  if (offset > text.length || splitsSurrogate(text, offset)) bad('invalid_continuation');
  const result: TextChunk = {
    messageId:
      position[5] === 'input-context'
        ? inputContextId(recordId, index, partIndex)
        : `${recordId}:${side}:${index}`,
    partIndex,
    offset,
    text: '',
    nextOffset: null,
    partTotal: text.length,
    continuation: null,
  };
  const setEnd = (end: number) => {
    result.text = text.slice(offset, end);
    result.nextOffset = end < text.length ? end : null;
    const next = [...position] as TextPosition;
    next[4] = end;
    result.continuation = result.nextOffset === null ? null : encode(store, 'text', next);
  };
  let low = offset,
    high = Math.min(text.length, offset + TEXT_CHUNK_CHARS);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    setEnd(safeEnd(text, middle));
    if (bytes(result) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  const end = safeEnd(text, low);
  setEnd(end);
  if ((end === offset && offset < text.length) || bytes(result) > maxBytes)
    throw new LedgerError(413, 'response_too_large');
  return result;
}
export function textContinuation(store: Ledger, token: string): TextChunk {
  const p = decode<unknown>(store, token, 'text');
  if (
    !Array.isArray(p) ||
    !['input', 'output'].includes(p[1]) ||
    (p.length !== 5 &&
      !(
        p.length === 7 &&
        p[1] === 'input' &&
        p[5] === 'input-context' &&
        Number.isSafeInteger(p[6]) &&
        p[6] >= 0
      ) &&
      !(
        (p.length === 6 ||
          (p.length === 7 &&
            p[1] === 'output' &&
            typeof p[6] === 'string' &&
            /^[a-f0-9]{64}$/.test(p[6]))) &&
        p[5] === 'interaction' &&
        p[3] === 0
      ))
  )
    bad('invalid_continuation');
  for (const i of [0, 2, 3, 4])
    if (!Number.isSafeInteger(p[i]) || p[i] < 0) bad('invalid_continuation');
  const position = p as TextPosition;
  const [recordId, side, index, part, , view, viewEvidence] = position;
  const row = existingRequest(store, recordId);
  if (view === 'input-context' && typeof viewEvidence === 'number') {
    if (
      !store.db
        .query(`SELECT 1 FROM interaction_input_context
          WHERE request_id=? AND prompt_index=? AND message_index=? AND part_index=?`)
        .get(recordId, viewEvidence, index, part)
    )
      throw new LedgerError(404, 'message_not_found');
    const context = normalizeRecord(store, recordId).input[index]?.codexContext?.find(
      ({ partIndex }) => partIndex === part,
    );
    if (context === undefined) throw new LedgerError(404, 'message_not_found');
    return renderTextChunk(store, position, context.text, CONTENT_BUDGET);
  }
  if (view === 'interaction') {
    if (
      !store.db
        .query(
          'SELECT 1 FROM interaction_messages WHERE request_id=? AND side=? AND message_index=?',
        )
        .get(recordId, side, index)
    )
      throw new LedgerError(404, 'message_not_found');
    const replay = viewEvidence === undefined ? null : replyReplaySource(store.db, recordId, index);
    if (viewEvidence !== undefined && replay?.digest !== viewEvidence)
      throw new LedgerError(404, 'message_not_found');
    const message = replay
      ? normalizeRecord(store, replay.request_id).input[replay.message_index]
      : normalizeRecord(store, recordId)[side][index];
    if (!message) throw new LedgerError(404, 'message_not_found');
    return renderTextChunk(store, position, interactionText(message), CONTENT_BUDGET);
  }
  const message = normalizeRecord(store, row.id)[side][index];
  if (!message) throw new LedgerError(404, 'message_not_found');
  const text = message.parts[part]?.text;
  if (text === undefined) bad('invalid_continuation');
  return renderTextChunk(store, position, text, CONTENT_BUDGET);
}
// Cursor position describes the NEXT descriptor. stage: 0 reset, 1 turn,
// 2 message header, 3 first part chunk. A chunk always advances to the next part.
type FragmentPosition = [number, number, number, number, number]; // record,turn,stage,message,part
export function fragments(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): FragmentPage {
  const first = start(store, conversationId, params);
  return fragmentPage(store, conversationId, first, params.get('cursor'));
}
function interactionRequestList(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): TurnList {
  const groupId = integer(params.get('interaction'), 0, 1);
  if (!groupId || params.has('anchor') || params.has('turn')) bad();
  existingInteraction(store, conversationId, groupId);
  const limit = integer(params.get('limit'), 30, 1, 50);
  const scope = `interaction-requests:${conversationId}:${groupId}`;
  let after = 0;
  const cursor = params.get('cursor');
  if (cursor !== null) {
    const position = decode<unknown>(store, cursor, scope);
    numbers(position, 1);
    after = position[0]!;
  }
  const rows = store.db
    .query<RequestDb, [number, number, number]>(
      `SELECT ${scopedRequestColumns} FROM interaction_steps s JOIN requests r ON r.id=s.request_id
     WHERE s.group_id=? AND s.turn_index>? ORDER BY s.turn_index LIMIT ?`,
    )
    .all(groupId, after, limit + 1);
  const result = page(store, rows, limit, scope, turnView, (row) => [row.turn_index]);
  return { turns: result.rows, cursor: result.cursor };
}

type FragmentView = 'full' | 'process' | 'input' | 'history';

function requestInput(store: Ledger, row: RequestDb, history: boolean): DisplayMessage[] {
  const normalized = normalizeRecord(store, row.id);
  const boundary = requestHistoryBoundary(store.db, normalized, row);
  const items = history ? normalized.input.slice(0, boundary) : normalized.input.slice(boundary);
  return items.map((message) => ({ message, leadingHistory: history }));
}

export function interactionSteps(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): FragmentPage {
  const groupId = integer(params.get('interaction'), 0, 1);
  const view = params.get('view') ?? 'full';
  if (view !== 'full' && view !== 'process' && view !== 'input' && view !== 'history') bad();
  const single = view === 'input' || view === 'history';
  const first = integer(params.get(single ? 'turn' : 'anchor'), 0, 1);
  const cursor = params.get('cursor');
  if (
    !groupId ||
    (single ? !first || params.has('anchor') : params.has('turn') || (first && cursor !== null))
  )
    bad();
  existingInteraction(store, conversationId, groupId);
  if (first && interactionAnchor(store, conversationId, first).id !== groupId)
    throw new LedgerError(404, 'turn_not_found');
  return fragmentPage(store, conversationId, first, cursor, groupId, view);
}

function fragmentPage(
  store: Ledger,
  conversationId: number,
  first: number,
  cursor: string | null,
  groupId?: number,
  view: FragmentView = 'full',
): FragmentPage {
  const single = view === 'input' || view === 'history';
  const baseScope =
    groupId === undefined ? `fragments:${conversationId}` : `steps:${conversationId}:${groupId}`;
  const scope = view === 'full' ? baseScope : `${baseScope}:${view}:${single ? first : ''}`;
  let position: FragmentPosition | undefined;
  if (cursor !== null) {
    const p = decode<unknown>(store, cursor, scope);
    numbers(p, 5);
    const row = existingRequest(store, p[0]!);
    if (row.conversation_id !== conversationId || row.turn_index !== p[1]) bad('invalid_cursor');
    if (groupId !== undefined && interactionAnchor(store, conversationId, p[1]!).id !== groupId)
      bad('invalid_cursor');
    if (p[2]! > 3) bad('invalid_cursor');
    position = p as FragmentPosition;
  }
  const result: FragmentPage = { fragments: [], cursor: null };
  const lower = position?.[1] ?? first;
  const rows =
    groupId === undefined
      ? store.db
          .query<RequestDb, [number, number]>(
            `SELECT ${requestColumns} FROM requests WHERE conversation_id=? AND turn_index>=? ORDER BY turn_index`,
          )
          .iterate(conversationId, lower)
      : store.db
          .query<RequestDb, [number, number]>(
            `SELECT ${scopedRequestColumns} FROM interaction_steps s JOIN requests r ON r.id=s.request_id
             WHERE s.group_id=? AND s.turn_index${single ? '=' : '>='}? ORDER BY s.turn_index`,
          )
          .iterate(groupId, lower);
  const presentation = view === 'process' ? interactionPresentation(store, groupId!) : undefined;
  let restored = 0;
  for (const row of rows) {
    // Even a page of tiny requests has a fixed upper bound on archive restores.
    if (result.fragments.length >= 200 || (groupId !== undefined && restored >= 8)) {
      result.cursor = encode(store, scope, [row.id, row.turn_index!, 0, 0, 0]);
      return result;
    }
    let stage = position?.[0] === row.id ? position[2] : 0;
    let mi = position?.[0] === row.id ? position[3] : 0;
    let pi = position?.[0] === row.id ? position[4] : 0;
    const list = single
      ? requestInput(store, row, view === 'history')
      : presentation
        ? processMessages(store, row, presentation)
        : messages(store, row);
    restored++;
    while (true) {
      let fragment: Fragment;
      let nextStage = stage,
        nextMi = mi,
        nextPi = pi;
      if (stage === 0) {
        if (!row.context_reset) {
          stage = 1;
          continue;
        }
        fragment = { type: 'reset', turnIndex: row.turn_index!, reason: row.context_reset };
        nextStage = 1;
      } else if (stage === 1) {
        fragment = { type: 'turn', turn: turnView(row) };
        nextStage = 2;
      } else {
        const entry = list[mi];
        if (!entry) break;
        const m = entry.message;
        if (stage === 2) {
          const searches =
            m.side === 'input' && m.kind === 'tool_result'
              ? messageSearches(store, row.id, m.index)
              : [];
          fragment = {
            type: 'message',
            messageId: messageId(row, m),
            turnIndex: row.turn_index!,
            side: m.side,
            kind: m.kind,
            ...(m.responsePhase === 'commentary' ||
            m.responsePhase === 'partial_answer' ||
            m.responsePhase === 'final_answer'
              ? { phase: m.responsePhase }
              : {}),
            ...(m.role === undefined ? {} : { role: cap(m.role) }),
            ...(m.name === undefined ? {} : { name: cap(m.name) }),
            ...(m.callId === undefined ? {} : { callId: cap(m.callId) }),
            ...(m.media ? { media: { label: cap(m.media.label) } } : {}),
            ...(m.alternatives === undefined ? {} : { alternatives: m.alternatives }),
            partCount: m.parts.length,
            ...(entry.leadingHistory ? { leadingHistory: true } : {}),
            ...(searches.length ? { searches } : {}),
          };
          nextStage = m.parts.length ? 3 : 2;
          if (!m.parts.length) nextMi++;
        } else {
          if (!m.parts[pi]) {
            mi++;
            pi = 0;
            stage = 2;
            continue;
          }
          const remaining = CONTENT_BUDGET - bytes(result) - 256;
          try {
            fragment = {
              type: 'chunk',
              partKind: m.parts[pi]!.kind,
              ...renderTextChunk(
                store,
                [row.id, m.side, m.index, pi, 0],
                m.parts[pi]!.text,
                remaining,
              ),
            };
          } catch (error) {
            if (error instanceof LedgerError && error.status === 413 && result.fragments.length) {
              result.cursor = encode(store, scope, [row.id, row.turn_index!, stage, mi, pi]);
              return result;
            }
            throw error;
          }
          nextPi++;
          if (nextPi === m.parts.length) {
            nextMi++;
            nextPi = 0;
            nextStage = 2;
          }
        }
      }
      result.fragments.push(fragment);
      if (bytes(result) > CONTENT_BUDGET) {
        result.fragments.pop();
        if (!result.fragments.length) throw new LedgerError(413, 'response_too_large');
        result.cursor = encode(store, scope, [row.id, row.turn_index!, stage, mi, pi]);
        return result;
      }
      stage = nextStage;
      mi = nextMi;
      pi = nextPi;
      // Descriptor count also bounds headers-only pages and CPU per HTTP call.
      if (result.fragments.length >= 200) {
        if (stage === 2 && mi >= list.length) break;
        result.cursor = encode(store, scope, [row.id, row.turn_index!, stage, mi, pi]);
        return result;
      }
    }
    position = undefined;
  }
  return result;
}
export type ConversationEndpoint =
  | 'conversations'
  | 'detail'
  | 'branches'
  | 'subagents'
  | 'turns'
  | 'interactions'
  | 'steps'
  | 'activity'
  | 'fragments'
  | 'text'
  | 'requests'
  | 'request'
  | 'lookup';
export function conversationHttp(
  request: Request,
  store: Ledger,
  endpoint: ConversationEndpoint,
  target?: string,
): Response {
  return adminHttp(request, store, endpoint, () => {
    const params = new URL(request.url).searchParams;
    let result: unknown;
    switch (endpoint) {
      case 'conversations':
        result = conversations(store, params);
        break;
      case 'detail':
        result =
          params.get('view') === 'location'
            ? readingLocation(
                store,
                id(target ?? ''),
                params.has('turn') ? id(params.get('turn')!) : null,
              )
            : conversationDetail(store, id(target ?? ''));
        break;
      case 'branches':
      case 'subagents':
        result = relations(store, id(target ?? ''), params, endpoint);
        break;
      case 'turns':
        result = turns(store, id(target ?? ''), params);
        break;
      case 'interactions':
        result = params.has('messages')
          ? interactionMessages(store, id(target ?? ''), params)
          : interactions(store, id(target ?? ''), params);
        break;
      case 'steps':
        result =
          params.get('view') === 'requests'
            ? interactionRequestList(store, id(target ?? ''), params)
            : interactionSteps(store, id(target ?? ''), params);
        break;
      case 'activity':
        result = conversationActivity(store, id(target ?? ''), params);
        break;
      case 'fragments':
        result = fragments(store, id(target ?? ''), params);
        break;
      case 'text':
        result = textContinuation(store, target ?? '');
        break;
      case 'requests':
        result = requests(store, params);
        break;
      case 'request':
        result = requestDetail(store, id(target ?? ''));
        break;
      case 'lookup':
        result = lookup(store, params);
        break;
    }
    return boundedJson(result);
  });
}

/** Active uploads are kept visible; only oldest terminal UI receipts are omitted. */
export function boundedUploads(value: { uploads: Record<string, unknown>[] }) {
  const ordered = [
    ...value.uploads.filter((row) => row.state === 'partial'),
    ...value.uploads.filter((row) => row.state !== 'partial'),
  ];
  const result = { uploads: [] as Record<string, unknown>[], omitted: 0 };
  for (const row of ordered) {
    const hint = object(row.hint),
      context = object(hint.context);
    const label = (v: unknown) => (typeof v === 'string' ? cap(v, 128) : '');
    result.uploads.push({
      ...row,
      hint: {
        request_id: label(hint.request_id),
        context: { format: label(context.format), model: label(context.model) },
      },
      hint_truncated: [hint.request_id, context.format, context.model].some(
        (v) => typeof v === 'string' && v.length > 128,
      ),
    });
    if (bytes(result) > CONTENT_BUDGET) {
      result.uploads.pop();
      break;
    }
  }
  result.omitted = ordered.length - result.uploads.length;
  return boundedJson(result) as typeof result;
}
