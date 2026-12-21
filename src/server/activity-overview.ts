import type {
  ActivityOverviewConversation,
  ActivityOverviewConversations,
  ActivityOverviewHeatmap,
  ActivityOverviewKey,
  ActivityOverviewKeys,
  ActivityOverviewSort,
  ActivityOverviewUsers,
} from '../activity-overview-contracts';
import type { ActivityMetric } from '../conversation-contracts';
import {
  type ActivityDb,
  activityDays,
  activityMetric,
  activityMetricColumns,
  activityRange,
  auditTimeSource,
} from './activity-time';
import {
  archivedCostSql,
  archivedCostView,
  type CostTotalsRow,
  safeAmountSql,
} from './archived-cost';
import { backgroundSql } from './background';
import { hash } from './codec';
import { adminHttp } from './http';
import { identityId } from './identity';
import { bad, boundedJson, decode, integer, numbers, page } from './read-api';
import { safeEnd } from './record-view';
import type { Ledger } from './storage';

const PAGE_SIZE = 50;
const CONVERSATION_LIMIT = 5;
const DATE_RANGE = 'audit_at BETWEEN ? AND ?';
type Args = (number | string | null)[];

function overviewView(params: URLSearchParams) {
  const view = params.get('view');
  if (view !== 'users' && view !== 'keys' && view !== 'heatmap' && view !== 'conversations') bad();
  const allowed = ['view', 'from', 'to', 'zone', 'span'];
  if (view === 'users' || view === 'keys') allowed.push('cursor');
  if (view === 'keys') allowed.push('costFrom', 'costTo', 'selectedTokenId');
  if (view !== 'users') allowed.push('source', 'userId');
  if (view === 'heatmap' || view === 'conversations') allowed.push('tokenId');
  if (view === 'heatmap') allowed.push('metric', 'before');
  if (view === 'conversations') allowed.push('sort');
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) bad();
  }
  return view;
}

function gatewayId(value: string | null): string | null {
  if (value === '') return null;
  if (identityId(value) === null) bad();
  return value;
}

function selectorPosition(store: Ledger, scope: string, cursor: string | null) {
  if (cursor === null) return null;
  const position = decode<unknown>(store, cursor, scope);
  numbers(position, 1);
  const id = position[0]!;
  if (id < 1) bad('invalid_cursor');
  return id;
}

interface UserDb {
  id: number;
  source: string;
  user_id: string | null;
  user_label: string;
}

async function overviewUsers(
  store: Ledger,
  args: Args,
  scope: string,
  cursor: string | null,
): Promise<ActivityOverviewUsers> {
  const after = selectorPosition(store, scope, cursor);
  // A group's latest retained record supplies its label and unique position independently of labels.
  const rows = await store.db
    .query<UserDb, Args>(
      `SELECT id, source, user_id, user_label FROM requests
      JOIN (
        SELECT MAX(id) AS latest_id FROM requests
        WHERE ${DATE_RANGE} GROUP BY source,user_id
        ${after === null ? '' : 'HAVING max(id)<?'} ORDER BY latest_id DESC LIMIT ?
      ) AS latest ON id=latest_id ORDER BY id DESC`,
    )
    .all(...args, ...(after === null ? [] : [after]), PAGE_SIZE + 1);
  const result = await page(
    store,
    rows,
    PAGE_SIZE,
    scope,
    (row) => ({
      source: row.source,
      userId: row.user_id,
      label: row.user_id === null ? '未知用户' : row.user_label || '未命名用户',
    }),
    (row) => [row.id],
  );
  return { items: result.rows, cursor: result.cursor };
}

interface KeyDb extends CostTotalsRow {
  id: number;
  token_id: string | null;
  token_label: string;
}

function keyView(row: KeyDb): ActivityOverviewKey {
  return {
    tokenId: row.token_id,
    label: row.token_id === null ? '未知 Key' : row.token_label || '未命名 Key',
    cost: archivedCostView(row),
  };
}

async function overviewKeys(
  store: Ledger,
  filter: string,
  args: Args,
  scope: string,
  cursor: string | null,
  costBounds: [number, number] | undefined,
  selectedToken: string | null | undefined,
): Promise<ActivityOverviewKeys> {
  const after = selectorPosition(store, scope, cursor);
  const costs = archivedCostSql(
    safeAmountSql('charge_quota'),
    safeAmountSql('charge_usd'),
    costBounds ? 'audit_at BETWEEN ?1 AND ?2' : 'TRUE',
  );
  const costArgs = costBounds ?? [];
  const keys = (where: string, having: string) => `SELECT id, token_id, token_label,
    "costCount", "quotaTotal", "quotaCount", "usdTotal", "usdCount" FROM requests
    JOIN (
      SELECT MAX(id) AS latest_id, ${costs} FROM requests
      WHERE ${filter}${where} GROUP BY token_id
      ${having} ORDER BY latest_id DESC LIMIT ?
    ) AS latest ON id=latest_id ORDER BY id DESC`;
  const rows = await store.db
    .query<KeyDb, Args>(keys('', after === null ? '' : 'HAVING max(id)<?'))
    .all(...costArgs, ...args, ...(after === null ? [] : [after]), PAGE_SIZE + 1);
  const result = await page(store, rows, PAGE_SIZE, scope, keyView, (row) => [row.id]);
  const selected =
    after === null &&
    selectedToken !== undefined &&
    !result.rows.some((row) => row.tokenId === selectedToken)
      ? await store.db
          .query<KeyDb, Args>(keys(' AND token_id IS NOT DISTINCT FROM ?', ''))
          .get(...costArgs, ...args, selectedToken, 1)
      : null;
  return {
    items: result.rows,
    cursor: result.cursor,
    ...(selected && { selected: keyView(selected) }),
  };
}

async function overviewHeatmap(
  store: Ledger,
  where: string,
  args: Args,
  clock: Intl.DateTimeFormat,
  metric: ActivityMetric,
  all: boolean,
): Promise<ActivityOverviewHeatmap> {
  const zone = clock.resolvedOptions().timeZone;
  // Seek to the latest remaining request. Page at local midnight, skipping idle years.
  let before: number | undefined;
  if (all) {
    const bounds = await store.db
      .query<{ first: number | null; start: number | null }>(
        `SELECT min(audit_at) AS first,
       (extract(epoch FROM (((to_timestamp(max(audit_at)/1000.0) AT TIME ZONE ?)::date-44)::timestamp AT TIME ZONE ?))*1000)::bigint AS start
       FROM requests WHERE ${where}`,
      )
      .get(zone, zone, ...args);
    if (bounds?.start == null || bounds.first === null) return { days: [] };
    if (bounds.first < bounds.start) {
      before = bounds.start;
      args[0] = before;
    }
  }
  // Only hourly aggregates cross the database connection, irrespective of request volume.
  const rows = await store.db
    .query<ActivityDb>(
      `WITH scoped AS (
      SELECT audit_at,report_started_at,
        date_trunc('hour',to_timestamp(audit_at/1000.0) AT TIME ZONE ?) AS bucket,
        ${activityMetricColumns(metric)}
      FROM requests r WHERE ${where}
    )
    SELECT min(audit_at) AS audit_at, count(*) AS requests,
      count(*) FILTER (WHERE report_started_at IS NULL) AS fallback,
      count(*) FILTER (WHERE missing) AS missing, sum(amount)::double precision AS amount
    FROM scoped GROUP BY bucket`,
    )
    .all(zone, ...args);
  return { ...activityDays(clock, rows, metric), ...(before !== undefined && { before }) };
}

async function overviewConversations(
  store: Ledger,
  where: string,
  args: Args,
  sort: ActivityOverviewSort,
): Promise<ActivityOverviewConversations> {
  const recentOrder = '"lastAt" DESC, "requestId" DESC';
  const order =
    sort === 'cost'
      ? `"quotaTotal" DESC NULLS LAST, ${recentOrder}`
      : sort === 'tokens'
        ? `"totalTokens" DESC NULLS LAST, ${recentOrder}`
        : recentOrder;
  const cost = (await store.db
    .query<CostTotalsRow, Args>(
      `SELECT ${archivedCostSql(safeAmountSql('charge_quota'), safeAmountSql('charge_usd'))}
       FROM requests WHERE ${where}`,
    )
    .get(...args))!;
  const items = await store.db
    .query<
      Omit<ActivityOverviewConversation, 'cost' | 'searchRecordId' | 'timeSource'> &
        CostTotalsRow & { searchRecordId: number | null; report_started_at: number | null },
      Args
    >(
      `WITH scoped AS (
        SELECT id, conversation_id, turn_index, audit_at, report_started_at, input_total_tokens, output_tokens,
          ${safeAmountSql('charge_quota')} AS quota, ${safeAmountSql('charge_usd')} AS usd
        FROM requests
        WHERE ${where}
      ), matching AS (
        SELECT COALESCE(r.conversation_id, consumer.conversation_id) AS "conversationId",
          r.id AS "requestId", r.audit_at AS "lastAt", r.report_started_at,
          COALESCE(r.turn_index, consumer.turn_index) AS "turnIndex",
          CASE WHEN r.turn_index IS NULL THEN r.id END AS "searchRecordId",
          CASE WHEN r.turn_index IS NOT NULL THEN r.input_total_tokens END AS "inputTokens",
          CASE WHEN r.turn_index IS NOT NULL AND r.output_tokens BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
            AND r.output_tokens=trunc(r.output_tokens)
            THEN r.output_tokens END AS "outputTokens",
          r.quota, r.usd
        FROM scoped r LEFT JOIN search_links l ON l.search_record_id=r.id AND r.conversation_id IS NULL
        LEFT JOIN requests consumer ON consumer.id=l.consumer_record_id
        WHERE COALESCE(r.conversation_id,consumer.conversation_id) IS NOT NULL AND COALESCE(r.turn_index,consumer.turn_index) IS NOT NULL
      ), ranked AS (
        SELECT "conversationId", "requestId", "lastAt", report_started_at, "turnIndex", "searchRecordId",
          COUNT(*) FILTER (WHERE "searchRecordId" IS NULL) OVER own AS "requestCount",
          COUNT(*) FILTER (WHERE "searchRecordId" IS NULL) OVER own
            - COUNT("inputTokens" + "outputTokens") OVER own AS "missingUsageRequests",
          SUM(CAST(COALESCE("inputTokens" + "outputTokens", "inputTokens", "outputTokens") AS DOUBLE PRECISION))
            OVER own AS "knownTokens",
          ${archivedCostSql('quota', 'usd', 'TRUE', ' OVER own')},
          ROW_NUMBER() OVER own AS position
        FROM matching
        WINDOW own AS (
          PARTITION BY "conversationId" ORDER BY "searchRecordId" IS NOT NULL, "lastAt" DESC, "requestId" DESC
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
        )
      ), leaders AS (
        SELECT "conversationId", "requestId", "lastAt", report_started_at, "turnIndex", "searchRecordId", "requestCount",
          "missingUsageRequests", "costCount", "quotaCount", "usdCount", "usdTotal",
          ${safeAmountSql('"quotaTotal"')} AS "quotaTotal",
          CASE WHEN "knownTokens"<=${Number.MAX_SAFE_INTEGER} THEN "knownTokens" END AS "totalTokens"
        FROM ranked WHERE position=1 AND NOT ${backgroundSql('ranked."conversationId"')}${sort === 'cost' ? '' : ' AND "requestCount">0'}
        ORDER BY ${order} LIMIT ?
      )
      SELECT "conversationId", title, "lastAt", report_started_at, "turnIndex", "searchRecordId", "requestCount",
        "missingUsageRequests", "totalTokens", "costCount", "quotaTotal", "quotaCount", "usdTotal", "usdCount"
      FROM leaders JOIN conversations ON conversations.id="conversationId" ORDER BY ${order}`,
    )
    .all(...args, CONVERSATION_LIMIT);
  return {
    items: items.map((item) => ({
      conversationId: item.conversationId,
      lastAt: item.lastAt,
      timeSource: auditTimeSource(item.report_started_at),
      turnIndex: item.turnIndex,
      ...(item.searchRecordId !== null && { searchRecordId: item.searchRecordId }),
      requestCount: item.requestCount,
      missingUsageRequests: item.missingUsageRequests,
      totalTokens: item.totalTokens,
      title: item.title.slice(0, safeEnd(item.title, 120)),
      cost: archivedCostView(item),
    })),
    cost: archivedCostView(cost),
  };
}

async function activityOverview(store: Ledger, params: URLSearchParams) {
  const view = overviewView(params);
  const { from, to, zone, clock } = activityRange(params, true);
  const cursor = params.get('cursor');
  const args: Args = [from, to];
  const scope = (...extra: unknown[]) =>
    `activity-overview:${hash(JSON.stringify([view, zone, args, ...extra]))}`;
  if (view === 'users') return await overviewUsers(store, args, scope(), cursor);

  const source = params.get('source');
  if (!source) bad();
  const userId = gatewayId(params.get('userId'));
  args.push(source);
  if (userId !== null) args.push(userId);
  let where = `${DATE_RANGE} AND source=? AND ${userId === null ? 'user_id IS NULL' : 'user_id=?'}`;
  if (view === 'keys') {
    let costBounds: [number, number] | undefined;
    if (params.has('costFrom') || params.has('costTo')) {
      const start = integer(params.get('costFrom'), -1, from, to);
      const end = integer(params.get('costTo'), -1, start, to);
      if (start < from || end < start) bad();
      costBounds = [start, end];
    }
    const selectedToken = params.has('selectedTokenId')
      ? gatewayId(params.get('selectedTokenId'))
      : undefined;
    return await overviewKeys(
      store,
      where,
      args,
      costBounds ? scope(costBounds) : scope(),
      cursor,
      costBounds,
      selectedToken,
    );
  }

  if (params.has('tokenId')) {
    const tokenId = gatewayId(params.get('tokenId'));
    if (tokenId === null) where += ' AND token_id IS NULL';
    else {
      where += ' AND token_id=?';
      args.push(tokenId);
    }
  }
  if (view === 'conversations') {
    const sort = params.get('sort') ?? 'recent';
    if (sort !== 'recent' && sort !== 'tokens' && sort !== 'cost') bad();
    return await overviewConversations(store, where, args, sort);
  }
  return await overviewHeatmap(
    store,
    where,
    args,
    clock,
    activityMetric(params),
    params.has('span'),
  );
}

export async function activityOverviewHttp(request: Request, store: Ledger) {
  return await adminHttp(request, store, 'activity_overview', async () =>
    boundedJson(await activityOverview(store, new URL(request.url).searchParams)),
  );
}
