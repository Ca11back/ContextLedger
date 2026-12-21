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
  RequestList,
  RequestRow,
  SearchSummary,
  TextChunk,
  TurnList,
  TurnSummary,
} from '../conversation-contracts';
import { TEXT_CHUNK_CHARS } from '../conversation-contracts';
import {
  type ActivityDb,
  activityBucket,
  activityDays,
  activityMetric,
  activityMetricColumns,
  activityRange,
  auditTimeSource,
  DAY_MS,
} from './activity-time';
import {
  archivedCostSql,
  archivedCostUnit,
  archivedCostView,
  type CostTotalsRow,
  readArchivedConversationCosts,
  safeAmountSql,
} from './archived-cost';
import { backgroundSql } from './background';
import { hash } from './codec';
import { conversationPreviews } from './conversation-previews';
import { LedgerError } from './errors';
import { adminHttp } from './http';
import { identityId } from './identity';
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
import { modelUsage } from './model-usage';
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
import { thinkingColumn, thinkingView } from './thinking-index';

export { boundedJson } from './read-api';

type Args = (string | number | null)[];
interface RequestDb extends RecordMeta, Statistics {
  audit_at: number;
  report_started_at: number | null;
  protocol: string;
  request_kind: string;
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
  thinking_json: string | null;
  search_summary: string | null;
}
interface ConversationDb extends Statistics {
  background: number;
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
  parent_title: string | null;
  agent_name: string | null;
  subagent_kind: string | null;
  subagent_count: number;
  user_label: string | null;
  token_label: string | null;
  search_count: number;
}
const requestFields = `id,received_at,audit_at,report_started_at,source,host_request_id,model,user_label,token_label,truncated,media,duration_ms,
  protocol,request_kind,completeness,input_tokens,output_tokens,charge_quota,cache_read_tokens,cache_write_tokens,input_total_tokens,charge_usd,conversation_id,turn_index,link_rule,parent_id,
  context_reset,evidence_count,parent_coverage,stop_reason,retry_of_turn,superseded,search_summary`;
const requestColumns = requestFields
  .split(',')
  .map((c) => `r.${c.trim()}`)
  .concat(thinkingColumn)
  .join(',');
const conversationFields = `c.*, ${backgroundSql('c.id')} AS background, t.subagent_of, parent.title AS parent_title, t.agent_name, t.subagent_kind,
  CASE WHEN c.id=t.primary_conversation_id THEN coalesce(t.subagent_count,0) ELSE 0 END AS subagent_count,
  origin.primary_conversation_id AS forked_from_thread,
  CASE WHEN c.id=t.primary_conversation_id THEN (
    SELECT count(*) FROM threads child JOIN conversations branch ON branch.id=child.primary_conversation_id
    WHERE child.forked_thread_key=t.thread_key AND child.fork_conflict=0
      AND branch.forked_from_conversation IS DISTINCT FROM c.id
  ) ELSE 0 END AS declared_branch_count,
  (SELECT user_label FROM requests WHERE conversation_id=c.id ORDER BY turn_index LIMIT 1) AS user_label,
  (SELECT token_label FROM requests WHERE conversation_id=c.id ORDER BY turn_index LIMIT 1) AS token_label`;
const conversationFrom = `FROM conversations c LEFT JOIN threads t ON t.thread_key=c.thread_key
  LEFT JOIN conversations parent ON parent.id=t.subagent_of
  LEFT JOIN threads origin ON origin.thread_key=t.forked_thread_key AND t.fork_conflict=0
    AND c.id=t.primary_conversation_id`;
const conversationSelect = `SELECT ${conversationFields} ${conversationFrom}`;
function id(value: string) {
  return integer(value, 0, 1);
}
function cap(value: string, limit = 128) {
  return value.slice(0, safeEnd(value, limit));
}
async function existingConversation(store: Ledger, value: number): Promise<ConversationDb> {
  const row = await store.db
    .query<ConversationDb, [number]>(`${conversationSelect} WHERE c.id=?`)
    .get(value);
  if (!row) throw new LedgerError(404, 'conversation_not_found');
  return row;
}
async function existingRequest(store: Ledger, value: number): Promise<RequestDb> {
  const row = await store.db
    .query<RequestDb, [number]>(`SELECT ${requestColumns} FROM requests r WHERE id=?`)
    .get(value);
  if (!row) throw new LedgerError(404, 'record_not_found');
  return row;
}
async function title(store: Ledger, value: number): Promise<string | null> {
  return (
    (
      await store.db
        .query<{ title: string }, [number]>('SELECT title FROM conversations WHERE id=?')
        .get(value)
    )?.title ?? null
  );
}
function conversationCost(row: ConversationDb): ArchivedCost {
  const requestCount = row.own_turns + row.search_count;
  const quotaKnown = requestCount - row.unknown_charge - row.search_unknown_charge;
  const usdKnown = requestCount - row.unknown_charge_usd - row.search_unknown_charge_usd;
  const quota = addArchivedSubtotals(row.known_charge, row.search_known_charge);
  const usd = addArchivedSubtotals(row.known_charge_usd, row.search_known_charge_usd);
  const unavailable = { total: null, knownCount: null, missingCount: null };
  return {
    requestCount,
    quota: quota === null ? unavailable : archivedCostUnit(requestCount, quotaKnown, quota),
    usd: usd === null ? unavailable : archivedCostUnit(requestCount, usdKnown, usd),
  };
}

async function prepareRowView(store: Ledger, rows: ConversationDb[]) {
  const costs = new Map<number, ArchivedCost>();
  const suspicious = new Map<number, number>();
  for (const row of rows) {
    const cost = conversationCost(row);
    costs.set(row.id, cost);
    if (cost.quota.knownCount === null || cost.usd.knownCount === null)
      suspicious.set(row.id, cost.requestCount);
  }
  for (const [id, cost] of await readArchivedConversationCosts(store.db, suspicious))
    costs.set(id, cost);
  return (row: ConversationDb) => rowView(row, costs.get(row.id)!);
}

function rowView(row: ConversationDb, archivedCost: ArchivedCost): ConversationRow {
  const models = (JSON.parse(row.models) as string[]).slice(0, 4).map((m) => cap(m, 256));
  return {
    ...statisticsView(row),
    id: row.id,
    ...(row.background && { background: true }),
    title: cap(row.title, 120),
    user: cap(row.user_label ?? '', 256),
    token: cap(row.token_label ?? '', 256),
    models,
    modelCount: models.length + row.more_models,
    ownTurns: row.own_turns,
    inheritedTurns: row.inherited_turns,
    firstAt: row.first_at,
    lastAt: row.last_at,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    charge: row.charge_quota,
    chargePartial: !!row.charge_partial,
    archivedCost,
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
        : {
            id: row.subagent_of,
            title: row.parent_title ?? '来源已被容量清理删除',
          },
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
function requestStatus(row: RequestDb) {
  return {
    ...(row.request_kind === 'memory' && { memory: true }),
    ...(row.completeness === 'partial' &&
      !row.truncated &&
      row.conversation_id !== null && { partial: true }),
    failed: row.completeness === 'error',
    truncated: !!row.truncated,
  };
}

function turnView(row: RequestDb): TurnSummary {
  return {
    ...statisticsView(row),
    turnIndex: row.turn_index!,
    recordId: row.id,
    requestId: row.host_request_id,
    receivedAt: row.received_at,
    auditAt: row.audit_at,
    timeSource: auditTimeSource(row.report_started_at),
    model: row.model,
    ...thinkingView(row),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    charge: row.charge_quota,
    durationMs: row.duration_ms,
    ...requestStatus(row),
    linkRule: row.link_rule,
    contextReset: row.context_reset,
    media: !!row.media,
    stopReason: row.stop_reason,
    retryOf: row.retry_of_turn,
    superseded: !!row.superseded,
  };
}
async function requestView(store: Ledger, row: RequestDb): Promise<RequestRow> {
  const search = searchSummary(row.search_summary);
  // One indexed lookup per search row, bounded by the list's maximum of 50 rows.
  const linked = search
    ? await store.db
        .query<{ conversationId: number; turnIndex: number }, [number]>(
          `SELECT r.conversation_id AS "conversationId",r.turn_index AS "turnIndex"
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
    auditAt: row.audit_at,
    timeSource: auditTimeSource(row.report_started_at),
    source: row.source,
    user: row.user_label,
    token: row.token_label,
    model: row.model,
    ...thinkingView(row),
    protocol: row.protocol,
    ...requestStatus(row),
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
async function messageSearches(
  store: Ledger,
  recordId: number,
  itemIndex: number,
): Promise<SearchSummary[]> {
  const result: SearchSummary[] = [];
  const rows = await store.db
    .query<{ id: number; search_summary: string }, [number, number]>(
      `SELECT r.id,r.search_summary FROM search_links l
       JOIN requests r ON r.id=l.search_record_id
       WHERE l.consumer_record_id=? AND l.item_index=? ORDER BY l.part_index`,
    )
    .all(recordId, itemIndex);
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
  const conversationWhere: string[] = [];
  const conversationArgs: Args = [];
  const scope: string[] = [];
  const columns = {
    request: 'host_request_id',
    source: 'source',
    user: 'user_label',
    userId: 'user_id',
    token: 'token_label',
    tokenId: 'token_id',
    model: 'model',
  } as const;
  for (const key of [
    'request',
    'source',
    'user',
    'userId',
    'token',
    'tokenId',
    'model',
    'status',
    'kind',
    'from',
    'to',
  ] as const) {
    const value = params.get(key);
    if (value === null) continue;
    if (value.length > 512 || (!value && key !== 'userId' && key !== 'tokenId')) bad();
    if (key === 'request' && conversation) bad();
    scope.push(key, value);
    if (key === 'kind') {
      if (!conversation || !['main', 'subagent', 'background', 'all'].includes(value)) bad();
      if (value === 'main' || value === 'subagent')
        conversationWhere.push(`t.subagent_of IS ${value === 'main' ? '' : 'NOT '}NULL`);
    } else if (key === 'from' || key === 'to') {
      where.push(`r.audit_at ${key === 'from' ? '>=' : '<='} ?`);
      args.push(integer(value, 0));
    } else if (key === 'status') {
      if (value !== 'error') bad();
      where.push(
        conversation ? "r.completeness='error' AND r.superseded=0" : "r.completeness='error'",
      );
    } else if (key === 'userId' || key === 'tokenId') {
      if (!params.has('source') || (value && identityId(value) === null)) bad();
      where.push(`r.${columns[key]} IS NOT DISTINCT FROM ?`);
      args.push(value || null);
    } else {
      where.push(`r.${columns[key]}=?`);
      args.push(value);
    }
  }
  if (conversation && params.get('kind') !== 'all')
    conversationWhere.push(
      params.get('kind') === 'background' ? backgroundSql('c.id') : `NOT ${backgroundSql('c.id')}`,
    );
  const title = params.get('title');
  if (title !== null) {
    if (!conversation || title.length > 512 || !title.trim()) bad();
    // Literal substring match. Use the database locale for case folding.
    conversationWhere.push('strpos(lower(c.title),lower(?))>0');
    conversationArgs.push(title.trim());
    scope.push('title', hash(title.trim()));
  }
  if (
    params.has('from') &&
    params.has('to') &&
    Number(params.get('from')) > Number(params.get('to'))
  )
    bad();
  return { where, args, conversationWhere, conversationArgs, scope: JSON.stringify(scope) };
}

interface ConversationAnchorDb {
  matchAt: number | null;
  turnIndex: number | null;
  searchRecordId: number | null;
  report_started_at: number | null;
}

interface ConversationMatchDb extends ConversationDb, ConversationAnchorDb, CostTotalsRow {}

async function listPage<T extends ConversationDb & ConversationAnchorDb>(
  store: Ledger,
  rows: T[],
  limit: number,
  scope: string,
  requestWhere: string,
  args: Args,
  position: (row: T) => unknown,
  matchedCost?: (row: T) => ArchivedCost,
) {
  const included = rows.slice(0, limit);
  const view = await prepareRowView(store, included);
  const ids = included
    .filter((row) => row.turnIndex !== null && row.searchRecordId === null)
    .map((row) => row.id);
  const previews = await conversationPreviews(store.db, ids, requestWhere, args);
  return page(
    store,
    rows,
    limit,
    scope,
    (row) => {
      const result = view(row);
      if (row.turnIndex !== null && row.matchAt !== null) {
        result.match = {
          at: row.matchAt,
          turnIndex: row.turnIndex,
          timeSource: auditTimeSource(row.report_started_at),
          ...(row.searchRecordId === null ? {} : { searchRecordId: row.searchRecordId }),
          preview: cap(previews.get(row.id) ?? '', 180) || null,
          cost: matchedCost?.(row) ?? result.archivedCost,
        };
      }
      return result;
    },
    position,
  );
}

export async function conversations(
  store: Ledger,
  params: URLSearchParams,
): Promise<ConversationList> {
  const { where, args, conversationWhere, conversationArgs, scope: filter } = filters(params, true);
  const sort = params.get('sort') ?? 'recent';
  if (sort !== 'recent' && sort !== 'cost') bad();
  const unscopedRecent = sort === 'recent' && where.length === 0;
  const recentColumn = unscopedRecent ? 'c.last_at' : 'rollups."matchAt"';
  const scope = `conversations:audit:${sort}:${hash(filter)}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  if (params.has('cursor')) {
    const pos = decode<unknown>(store, params.get('cursor')!, scope);
    if (sort === 'cost') {
      if (
        !Array.isArray(pos) ||
        pos.length !== 2 ||
        (pos[0] !== null && (typeof pos[0] !== 'number' || safeArchivedAmount(pos[0]) === null)) ||
        !Number.isSafeInteger(pos[1]) ||
        pos[1] < 1
      )
        bad('invalid_cursor');
      await existingConversation(store, pos[1]);
      if (pos[0] === null) {
        conversationWhere.push('(rollups."quotaTotal" IS NULL AND c.id<?)');
        conversationArgs.push(pos[1]);
      } else {
        conversationWhere.push(
          '(rollups."quotaTotal"<? OR (rollups."quotaTotal"=? AND c.id<?) OR rollups."quotaTotal" IS NULL)',
        );
        conversationArgs.push(pos[0], pos[0], pos[1]);
      }
    } else {
      numbers(pos, 2);
      await existingConversation(store, pos[1]!);
      conversationWhere.push(`(${recentColumn},c.id)<(?,?)`);
      conversationArgs.push(pos[0]!, pos[1]!);
    }
  }
  const requestWhere = where.length ? `AND ${where.join(' AND ')}` : '';
  const finalWhere = conversationWhere.length ? `WHERE ${conversationWhere.join(' AND ')}` : '';
  if (unscopedRecent) {
    const rows = await store.db
      .query<ConversationDb & ConversationAnchorDb, Args>(
        `SELECT ${conversationFields},anchor.*,NULL AS "searchRecordId" ${conversationFrom}
         LEFT JOIN LATERAL (
           SELECT audit_at AS "matchAt",turn_index AS "turnIndex",report_started_at
           FROM requests WHERE conversation_id=c.id AND turn_index IS NOT NULL
           ORDER BY audit_at DESC,id DESC LIMIT 1
         ) anchor ON true
         ${finalWhere} ORDER BY c.last_at DESC,c.id DESC LIMIT ?`,
        'recent_page',
      )
      .all(...conversationArgs, limit + 1);
    return listPage(store, rows, limit, scope, requestWhere, args, (row) => [row.last_at, row.id]);
  }
  const order =
    sort === 'cost'
      ? 'rollups."quotaTotal" DESC NULLS LAST,c.id DESC'
      : 'rollups."matchAt" DESC,c.id DESC';
  const matchColumns = `rollups."matchAt",rollups."turnIndex",rollups."searchRecordId",rollups.report_started_at,
    rollups."costCount",rollups."quotaTotal",rollups."quotaCount",rollups."usdTotal",rollups."usdCount"`;
  const rows = await store.db
    .query<ConversationMatchDb, Args>(
      `WITH matching AS (
        SELECT coalesce(r.conversation_id,consumer.conversation_id) AS "conversationId",
          coalesce(r.turn_index,consumer.turn_index) AS "turnIndex",
          CASE WHEN l.search_record_id IS NOT NULL THEN r.id END AS "searchRecordId",
          r.id AS "requestId",r.audit_at AS "matchAt",r.report_started_at,
          ${safeAmountSql('r.charge_quota')} AS quota,${safeAmountSql('r.charge_usd')} AS usd
        FROM requests r
        LEFT JOIN search_links l ON r.conversation_id IS NULL AND l.search_record_id=r.id
        LEFT JOIN requests consumer ON consumer.id=l.consumer_record_id
        WHERE coalesce(r.conversation_id,consumer.conversation_id) IS NOT NULL AND coalesce(r.turn_index,consumer.turn_index) IS NOT NULL ${requestWhere}
      ), ranked AS (
        SELECT *,
          ${archivedCostSql('quota', 'usd', 'TRUE', ' OVER conversation')},
          ROW_NUMBER() OVER conversation AS position
        FROM matching
        WINDOW conversation AS (
          PARTITION BY "conversationId" ORDER BY "searchRecordId" IS NOT NULL,"matchAt" DESC,"requestId" DESC
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
        )
      ), rollups AS (
        SELECT "conversationId","matchAt","turnIndex","searchRecordId",report_started_at,
          "costCount",${safeAmountSql('"quotaTotal"')} AS "quotaTotal","quotaCount","usdTotal","usdCount"
        FROM ranked WHERE position=1
      )
      SELECT ${conversationFields},${matchColumns} ${conversationFrom}
      JOIN rollups ON rollups."conversationId"=c.id
      ${finalWhere}
      ORDER BY ${order} LIMIT ?`,
      sort === 'cost' ? 'cost_page' : 'filtered_page',
    )
    .all(...args, ...conversationArgs, limit + 1);
  return listPage(
    store,
    rows,
    limit,
    scope,
    requestWhere,
    args,
    (row) => [sort === 'cost' ? row.quotaTotal : row.matchAt, row.id],
    archivedCostView,
  );
}
export async function requests(store: Ledger, params: URLSearchParams): Promise<RequestList> {
  const { where, args, scope: filter } = filters(params, false);
  const scope = `requests:audit:${hash(filter)}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  if (params.has('cursor')) {
    const pos = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(pos, 2);
    await existingRequest(store, pos[1]!);
    where.push('(r.audit_at,r.id)<(?,?)');
    args.push(pos[0]!, pos[1]!);
  }
  const rows = await store.db
    .query<RequestDb, Args>(
      `SELECT ${requestColumns} FROM requests r
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.audit_at DESC,r.id DESC LIMIT ?`,
    )
    .all(...args, limit + 1);
  return page(
    store,
    rows,
    limit,
    scope,
    async (r) => await requestView(store, r),
    (r) => [r.audit_at, r.id],
  );
}
export async function requestDetail(store: Ledger, recordId: number): Promise<RequestRow> {
  return boundedJson(
    await requestView(store, await existingRequest(store, recordId)),
  ) as RequestRow;
}
export async function lookup(store: Ledger, params: URLSearchParams): Promise<LookupResult> {
  const q = params.get('q');
  if (q === null || q.length === 0 || q.length > 512) bad();
  const candidates = await store.db
    .query<LookupResult['candidates'][number] & { report_started_at: number | null }, [string]>(
      `SELECT r.id AS "recordId",r.conversation_id AS "conversationId",r.turn_index AS "turnIndex",
       s.group_id AS "interactionId",r.source,r.received_at AS "receivedAt",r.audit_at AS "auditAt",r.report_started_at
       FROM requests r LEFT JOIN interaction_steps s ON s.request_id=r.id
       WHERE r.host_request_id=? ORDER BY r.audit_at DESC,r.id DESC LIMIT 10`,
    )
    .all(q);
  return {
    candidates: candidates.map(({ report_started_at, ...candidate }) => ({
      ...candidate,
      timeSource: auditTimeSource(report_started_at),
    })),
  };
}
export async function relations(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
  kind: 'branches' | 'subagents',
) {
  await existingConversation(store, conversationId);
  const scope = `${kind}:${conversationId}`;
  const limit = integer(params.get('limit'), 50, 1, 50);
  const args: Args = [conversationId];
  let cursorWhere = '';
  if (params.has('cursor')) {
    const p = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(p, 1);
    await existingConversation(store, p[0]!);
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
  const rows = await store.db
    .query<ConversationDb, Args>(
      `${conversationSelect} WHERE ${condition}${cursorWhere} ORDER BY c.id LIMIT ?`,
    )
    .all(...args, limit + 1);
  return page(store, rows, limit, scope, await prepareRowView(store, rows.slice(0, limit)), (r) => [
    r.id,
  ]);
}
export async function conversationDetail(
  store: Ledger,
  conversationId: number,
): Promise<ConversationDetail> {
  const row = await existingConversation(store, conversationId);
  const view = await prepareRowView(store, [row]);
  const conversation = view(row);
  // The activity window must also cover linked searches, including those with
  // a receipt fallback outside the first and last direct request times.
  if (conversation.searchCount) {
    const bounds = await store.db
      .query<{ first: number | null; last: number | null }, [number]>(
        `SELECT min(r.audit_at) AS first,max(r.audit_at) AS last
        FROM requests consumer JOIN search_links l ON l.consumer_record_id=consumer.id
        JOIN requests r ON r.id=l.search_record_id WHERE consumer.conversation_id=?`,
      )
      .get(conversationId);
    conversation.firstAt = Math.min(conversation.firstAt, bounds?.first ?? conversation.firstAt);
    conversation.lastAt = Math.max(conversation.lastAt, bounds?.last ?? conversation.lastAt);
  }
  const branches = (
    await relations(store, conversationId, new URLSearchParams({ limit: '20' }), 'branches')
  ).rows;
  const subagents = (
    await relations(store, conversationId, new URLSearchParams({ limit: '20' }), 'subagents')
  ).rows;
  const forkTitle =
    row.forked_from_conversation === null ? null : await title(store, row.forked_from_conversation);
  const forkExists =
    row.forked_from_conversation !== null &&
    !!(await store.db
      .query('SELECT id FROM requests WHERE conversation_id=? AND turn_index=?')
      .get(row.forked_from_conversation, row.forked_from_turn));
  const parentTitle = row.parent_title;
  const declaredForkTitle =
    row.forked_from_thread === null ? null : await title(store, row.forked_from_thread);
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
    branchesPreview: await Promise.all(
      branches.map(async (r) => {
        const atTurn = r.forkedFrom?.id === conversationId ? r.forkedFrom.turn : null;
        const interaction =
          atTurn === null
            ? null
            : await store.db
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
    ),
    branchCount: conversation.branchCount,
    subagentOf:
      row.subagent_of === null
        ? null
        : { id: row.subagent_of, title: parentTitle, removed: parentTitle === null },
    subagentsPreview: subagents.map((r) => ({ id: r.id, title: r.title, agentName: r.agentName })),
    subagentCount: row.subagent_count,
    lastTurnIndex:
      (
        await store.db
          .query<{ last: number | null }, [number]>(
            'SELECT max(turn_index) AS last FROM requests WHERE conversation_id=?',
          )
          .get(conversationId)
      )?.last ?? null,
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
async function start(store: Ledger, conversationId: number, params: URLSearchParams) {
  await existingConversation(store, conversationId);
  if (params.has('cursor') && (params.has('startTurn') || params.has('fromTurn'))) bad();
  if (params.has('startTurn') && params.has('fromTurn')) bad();
  // fromTurn: the first existing turn at or after n (retention can leave gaps); no 404.
  if (params.has('fromTurn')) return integer(params.get('fromTurn'), 0, 1);
  if (!params.has('startTurn')) return 0;
  const turn = integer(params.get('startTurn'), 0, 1);
  if (
    !(await store.db
      .query('SELECT id FROM requests WHERE conversation_id=? AND turn_index=?')
      .get(conversationId, turn))
  )
    throw new LedgerError(404, 'turn_not_found');
  return turn;
}
export async function turns(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<TurnList> {
  let after = await start(store, conversationId, params);
  const scope = `turns:${conversationId}`;
  let inclusive = after !== 0;
  const limit = integer(params.get('limit'), 50, 1, 100);
  if (params.has('cursor')) {
    const p = decode<unknown>(store, params.get('cursor')!, scope);
    numbers(p, 2);
    const record = await existingRequest(store, p[1]!);
    if (record.conversation_id !== conversationId || record.turn_index !== p[0])
      bad('invalid_cursor');
    after = p[0]!;
    inclusive = false;
  }
  const rows = await store.db
    .query<RequestDb, [number, number, number]>(
      `SELECT ${requestColumns} FROM requests r WHERE conversation_id=? AND turn_index${inclusive ? '>=' : '>'}? ORDER BY turn_index LIMIT ?`,
    )
    .all(conversationId, after, limit + 1);
  const result = await page(store, rows, limit, scope, turnView, (r) => [r.turn_index, r.id]);
  return { turns: result.rows, cursor: result.cursor };
}

interface ActivityTurnDb {
  model: string;
  thinking_json: string | null;
  id: number;
  audit_at: number;
  received_at: number;
  report_started_at: number | null;
  turn_index: number;
  search_record_id: number | null;
}

function activityRootsSql(fields: string) {
  return `SELECT ${fields},r.turn_index,NULL AS search_record_id
    FROM requests r WHERE r.conversation_id=?1 AND r.turn_index IS NOT NULL
      AND r.audit_at BETWEEN ?2 AND ?3
    UNION ALL
    SELECT ${fields},consumer.turn_index,r.id AS search_record_id
    FROM requests consumer JOIN search_links l ON l.consumer_record_id=consumer.id
    JOIN requests r ON r.id=l.search_record_id
    WHERE consumer.conversation_id=?1 AND consumer.turn_index IS NOT NULL
      AND r.audit_at BETWEEN ?2 AND ?3`;
}

export async function conversationActivity(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<ConversationActivity | ConversationActivityTurns> {
  const { from, to, zone, clock } = activityRange(params);
  const metric = activityMetric(params);
  const date = params.get('date');
  const hour = integer(params.get('hour'), -1, 0, 23);
  const cursor = params.get('cursor');
  await existingConversation(store, conversationId);

  if (date === null && hour === -1) {
    if (cursor !== null || params.has('limit')) bad();
    const rows = store.db.query<ActivityDb, [number, number, number]>(
      `SELECT audit_at,report_started_at,amount,missing FROM (
        ${activityRootsSql(`r.id,r.audit_at,r.report_started_at,${activityMetricColumns(metric, 'r.conversation_id IS NOT NULL')}`)}
      ) ORDER BY audit_at,id`,
    );
    return activityDays(clock, await rows.all(conversationId, from, to), metric);
  }

  if (date === null || hour === -1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) bad();
  const midnight = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) bad();
  const limit = integer(params.get('limit'), 50, 1, 100);
  const scope = JSON.stringify(['activity:audit', conversationId, from, to, zone, date, hour]);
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
    const row = await existingRequest(store, afterId);
    const linked =
      row.conversation_id === null &&
      (await store.db
        .query(`SELECT 1 FROM search_links l JOIN requests r ON r.id=l.consumer_record_id
        WHERE l.search_record_id=? AND r.conversation_id=?`)
        .get(afterId, conversationId));
    if (
      row.audit_at !== afterAt ||
      (!linked && (row.conversation_id !== conversationId || !row.turn_index))
    )
      bad('invalid_cursor');
  }
  const candidates = store.db.query<ActivityTurnDb, [number, number, number, number, number]>(
    `SELECT * FROM (
      ${activityRootsSql(`r.id,r.audit_at,r.received_at,r.report_started_at,r.model,${thinkingColumn}`)}
    ) WHERE (audit_at,id)>(?4,?5) ORDER BY audit_at,id`,
  );
  const rows: ActivityTurnDb[] = [];
  for (const row of await candidates.all(conversationId, startAt, endAt, afterAt, afterId)) {
    const bucket = activityBucket(clock, row.audit_at);
    if (bucket.date !== date || bucket.hour !== hour) continue;
    rows.push(row);
    if (rows.length > limit) break;
  }
  const result = await page(
    store,
    rows,
    limit,
    scope,
    (row) => ({
      turnIndex: row.turn_index,
      receivedAt: row.received_at,
      auditAt: row.audit_at,
      timeSource: auditTimeSource(row.report_started_at),
      model: row.model,
      ...thinkingView(row),
      ...(row.search_record_id !== null && { searchRecordId: row.search_record_id }),
    }),
    (row) => [row.audit_at, row.id],
  );
  return { turns: result.rows, cursor: result.cursor };
}

interface DisplayMessage {
  message: NormalizedMessage;
  leadingHistory: boolean;
}
export async function normalizeRecord(store: Ledger, recordId: number) {
  const bytes = await store.restore(recordId);
  let envelope: Envelope;
  try {
    envelope = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(500, 'invalid_stored_json');
  }
  return normalizeEnvelope(envelope);
}
async function messages(store: Ledger, row: RequestDb): Promise<DisplayMessage[]> {
  const normalized = await normalizeRecord(store, row.id);
  const coverage = row.parent_coverage ?? 0;
  return [
    ...normalized.input.slice(coverage).map((message) => ({
      message,
      leadingHistory: row.parent_id === null && message.index < normalized.leadingHistoryCount,
    })),
    ...normalized.output.map((message) => ({ message, leadingHistory: false })),
  ];
}

async function processMessages(
  store: Ledger,
  row: RequestDb,
  presentation: InteractionPresentation,
): Promise<DisplayMessage[]> {
  const normalized = await normalizeRecord(store, row.id);
  const visible = await timelineMessageIds(store, presentation, row.id);
  const input: NormalizedMessage[] = [];
  for (const message of await processInputs(store.db, normalized, row)) {
    if (
      await isProcessInputVisible(
        store,
        row.id,
        message.index,
        replayKey(message),
        visible,
        presentation.useStarts,
      )
    )
      input.push(message);
  }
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
export async function textContinuation(store: Ledger, token: string): Promise<TextChunk> {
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
  const row = await existingRequest(store, recordId);
  if (view === 'input-context' && typeof viewEvidence === 'number') {
    if (
      !(await store.db
        .query(`SELECT 1 FROM interaction_input_context
          WHERE request_id=? AND prompt_index=? AND message_index=? AND part_index=?`)
        .get(recordId, viewEvidence, index, part))
    )
      throw new LedgerError(404, 'message_not_found');
    const context = (await normalizeRecord(store, recordId)).input[index]?.inputContext?.find(
      ({ partIndex }) => partIndex === part,
    );
    if (context === undefined) throw new LedgerError(404, 'message_not_found');
    return renderTextChunk(store, position, context.text, CONTENT_BUDGET);
  }
  if (view === 'interaction') {
    if (
      !(await store.db
        .query(
          'SELECT 1 FROM interaction_messages WHERE request_id=? AND side=? AND message_index=?',
        )
        .get(recordId, side, index))
    )
      throw new LedgerError(404, 'message_not_found');
    const replay =
      viewEvidence === undefined ? null : await replyReplaySource(store.db, recordId, index);
    if (viewEvidence !== undefined && replay?.digest !== viewEvidence)
      throw new LedgerError(404, 'message_not_found');
    const message = replay
      ? (await normalizeRecord(store, replay.request_id)).input[replay.message_index]
      : (await normalizeRecord(store, recordId))[side][index];
    if (!message) throw new LedgerError(404, 'message_not_found');
    return renderTextChunk(store, position, interactionText(message), CONTENT_BUDGET);
  }
  const message = (await normalizeRecord(store, row.id))[side][index];
  if (!message) throw new LedgerError(404, 'message_not_found');
  const text = message.parts[part]?.text;
  if (text === undefined) bad('invalid_continuation');
  return renderTextChunk(store, position, text, CONTENT_BUDGET);
}
// Cursor position describes the NEXT descriptor. stage: 0 reset, 1 turn,
// 2 message header, 3 first part chunk. A chunk always advances to the next part.
type FragmentPosition = [number, number, number, number, number]; // record,turn,stage,message,part
export async function fragments(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<FragmentPage> {
  const first = await start(store, conversationId, params);
  return await fragmentPage(store, conversationId, first, params.get('cursor'));
}
async function interactionRequestList(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<TurnList> {
  const groupId = integer(params.get('interaction'), 0, 1);
  if (!groupId || params.has('anchor') || params.has('turn')) bad();
  await existingInteraction(store, conversationId, groupId);
  const limit = integer(params.get('limit'), 30, 1, 50);
  const scope = `interaction-requests:${conversationId}:${groupId}`;
  let after = 0;
  const cursor = params.get('cursor');
  if (cursor !== null) {
    const position = decode<unknown>(store, cursor, scope);
    numbers(position, 1);
    after = position[0]!;
  }
  const rows = await store.db
    .query<RequestDb, [number, number, number]>(
      `SELECT ${requestColumns} FROM interaction_steps s JOIN requests r ON r.id=s.request_id
     WHERE s.group_id=? AND s.turn_index>? ORDER BY s.turn_index LIMIT ?`,
    )
    .all(groupId, after, limit + 1);
  const result = await page(store, rows, limit, scope, turnView, (row) => [row.turn_index]);
  return { turns: result.rows, cursor: result.cursor };
}

type FragmentView = 'full' | 'process' | 'input' | 'history';

async function requestInput(
  store: Ledger,
  row: RequestDb,
  history: boolean,
): Promise<DisplayMessage[]> {
  const normalized = await normalizeRecord(store, row.id);
  const boundary = await requestHistoryBoundary(store.db, normalized, row);
  const items = history ? normalized.input.slice(0, boundary) : normalized.input.slice(boundary);
  return items.map((message) => ({ message, leadingHistory: history }));
}

export async function interactionSteps(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): Promise<FragmentPage> {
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
  await existingInteraction(store, conversationId, groupId);
  if (first && (await interactionAnchor(store, conversationId, first)).id !== groupId)
    throw new LedgerError(404, 'turn_not_found');
  return await fragmentPage(store, conversationId, first, cursor, groupId, view);
}

async function fragmentPage(
  store: Ledger,
  conversationId: number,
  first: number,
  cursor: string | null,
  groupId?: number,
  view: FragmentView = 'full',
): Promise<FragmentPage> {
  const single = view === 'input' || view === 'history';
  const baseScope =
    groupId === undefined ? `fragments:${conversationId}` : `steps:${conversationId}:${groupId}`;
  const scope = view === 'full' ? baseScope : `${baseScope}:${view}:${single ? first : ''}`;
  let position: FragmentPosition | undefined;
  if (cursor !== null) {
    const p = decode<unknown>(store, cursor, scope);
    numbers(p, 5);
    const row = await existingRequest(store, p[0]!);
    if (row.conversation_id !== conversationId || row.turn_index !== p[1]) bad('invalid_cursor');
    if (
      groupId !== undefined &&
      (await interactionAnchor(store, conversationId, p[1]!)).id !== groupId
    )
      bad('invalid_cursor');
    if (p[2]! > 3) bad('invalid_cursor');
    position = p as FragmentPosition;
  }
  const result: FragmentPage = { fragments: [], cursor: null };
  const lower = position?.[1] ?? first;
  const rows =
    groupId === undefined
      ? await store.db
          .query<RequestDb, [number, number]>(
            `SELECT ${requestColumns} FROM requests r WHERE conversation_id=? AND turn_index>=? ORDER BY turn_index LIMIT 201`,
          )
          .all(conversationId, lower)
      : await store.db
          .query<RequestDb, [number, number]>(
            `SELECT ${requestColumns} FROM interaction_steps s JOIN requests r ON r.id=s.request_id
             WHERE s.group_id=? AND s.turn_index${single ? '=' : '>='}? ORDER BY s.turn_index LIMIT 9`,
          )
          .all(groupId, lower);
  const presentation =
    view === 'process' ? await interactionPresentation(store, groupId!) : undefined;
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
      ? await requestInput(store, row, view === 'history')
      : presentation
        ? await processMessages(store, row, presentation)
        : await messages(store, row);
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
              ? await messageSearches(store, row.id, m.index)
              : [];
          fragment = {
            type: 'message',
            messageId: messageId(row, m),
            turnIndex: row.turn_index!,
            side: m.side,
            kind: m.kind,
            ...(m.kind === 'tool_call' && !m.completed && { partial: true }),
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
  | 'models'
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
export async function conversationHttp(
  request: Request,
  store: Ledger,
  endpoint: ConversationEndpoint,
  target?: string,
): Promise<Response> {
  return await adminHttp(request, store, endpoint, async () => {
    const params = new URL(request.url).searchParams;
    let result: unknown;
    switch (endpoint) {
      case 'conversations':
        result = await conversations(store, params);
        break;
      case 'models':
        result = await modelUsage(store, id(target ?? ''), params);
        break;
      case 'detail':
        result = await conversationDetail(store, id(target ?? ''));
        break;
      case 'branches':
      case 'subagents':
        result = await relations(store, id(target ?? ''), params, endpoint);
        break;
      case 'turns':
        result = await turns(store, id(target ?? ''), params);
        break;
      case 'interactions':
        result = params.has('messages')
          ? await interactionMessages(store, id(target ?? ''), params)
          : await interactions(store, id(target ?? ''), params);
        break;
      case 'steps':
        result =
          params.get('view') === 'requests'
            ? await interactionRequestList(store, id(target ?? ''), params)
            : await interactionSteps(store, id(target ?? ''), params);
        break;
      case 'activity':
        result = await conversationActivity(store, id(target ?? ''), params);
        break;
      case 'fragments':
        result = await fragments(store, id(target ?? ''), params);
        break;
      case 'text':
        result = await textContinuation(store, target ?? '');
        break;
      case 'requests':
        result = await requests(store, params);
        break;
      case 'request':
        result = await requestDetail(store, id(target ?? ''));
        break;
      case 'lookup':
        result = await lookup(store, params);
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
