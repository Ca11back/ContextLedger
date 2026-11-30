import type {
  ActivityOverviewHeatmap,
  ActivityOverviewKeys,
  ActivityOverviewUsers,
} from '../activity-overview-contracts';
import { activityDays, activityRange } from './activity-time';
import { hash } from './codec';
import { adminHttp } from './http';
import { identityId } from './identity';
import { bad, boundedJson, decode, numbers, page } from './read-api';
import type { Ledger } from './storage';

const PAGE_SIZE = 50;
const DATE_RANGE = 'received_at BETWEEN ? AND ?';
const USER_MATCH = 'source=? AND user_id IS ?';
const REQUESTS_IN_RANGE = 'requests INDEXED BY requests_time';
type Args = (number | string | null)[];

function overviewView(params: URLSearchParams) {
  const view = params.get('view');
  if (view !== 'users' && view !== 'keys' && view !== 'heatmap') bad();
  const allowed = ['view', 'from', 'to', 'zone'];
  if (view !== 'heatmap') allowed.push('cursor');
  if (view !== 'users') allowed.push('source', 'userId');
  if (view === 'heatmap') allowed.push('tokenId');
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

function overviewUsers(
  store: Ledger,
  args: Args,
  scope: string,
  cursor: string | null,
): ActivityOverviewUsers {
  const after = selectorPosition(store, scope, cursor);
  // A group's latest retained record supplies its label and unique position independently of labels.
  const rows = store.db
    .query<UserDb, Args>(
      `SELECT id, source, user_id, user_label FROM requests
      JOIN (
        SELECT MAX(id) AS latest_id FROM ${REQUESTS_IN_RANGE}
        WHERE ${DATE_RANGE} GROUP BY source,user_id
        ${after === null ? '' : 'HAVING latest_id<?'} ORDER BY latest_id DESC LIMIT ?
      ) ON id=latest_id ORDER BY id DESC`,
    )
    .all(...args, ...(after === null ? [] : [after]), PAGE_SIZE + 1);
  const result = page(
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

interface KeyDb {
  id: number;
  token_id: string | null;
  token_label: string;
}

function overviewKeys(
  store: Ledger,
  args: Args,
  scope: string,
  cursor: string | null,
): ActivityOverviewKeys {
  const after = selectorPosition(store, scope, cursor);
  const rows = store.db
    .query<KeyDb, Args>(
      `SELECT id, token_id, token_label FROM requests
      JOIN (
        SELECT MAX(id) AS latest_id FROM ${REQUESTS_IN_RANGE}
        WHERE ${DATE_RANGE} AND ${USER_MATCH} GROUP BY token_id
        ${after === null ? '' : 'HAVING latest_id<?'} ORDER BY latest_id DESC LIMIT ?
      ) ON id=latest_id ORDER BY id DESC`,
    )
    .all(...args, ...(after === null ? [] : [after]), PAGE_SIZE + 1);
  const result = page(
    store,
    rows,
    PAGE_SIZE,
    scope,
    (row) => ({
      tokenId: row.token_id,
      label: row.token_id === null ? '未知 Key' : row.token_label || '未命名 Key',
    }),
    (row) => [row.id],
  );
  return { items: result.rows, cursor: result.cursor };
}

function overviewHeatmap(
  store: Ledger,
  where: string,
  args: Args,
  clock: Intl.DateTimeFormat,
): ActivityOverviewHeatmap {
  const rows = store.db.query<{ received_at: number }, Args>(
    `SELECT received_at FROM ${REQUESTS_IN_RANGE} WHERE ${where}`,
  );
  return activityDays(clock, rows.iterate(...args));
}

function activityOverview(store: Ledger, params: URLSearchParams) {
  const view = overviewView(params);
  const { from, to, zone, clock } = activityRange(params);
  const cursor = params.get('cursor');
  const args: Args = [from, to];
  const scope = () => `activity-overview:${hash(JSON.stringify([view, zone, args]))}`;
  if (view === 'users') return overviewUsers(store, args, scope(), cursor);

  const source = params.get('source');
  if (!source) bad();
  args.push(source, gatewayId(params.get('userId')));
  if (view === 'keys') return overviewKeys(store, args, scope(), cursor);

  let where = `${DATE_RANGE} AND ${USER_MATCH}`;
  if (params.has('tokenId')) {
    where += ' AND token_id IS ?';
    args.push(gatewayId(params.get('tokenId')));
  }
  return overviewHeatmap(store, where, args, clock);
}

export function activityOverviewHttp(request: Request, store: Ledger) {
  return adminHttp(request, store, 'activity_overview', () =>
    boundedJson(activityOverview(store, new URL(request.url).searchParams)),
  );
}
