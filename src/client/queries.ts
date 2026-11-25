import { infiniteQueryOptions, QueryClient, queryOptions } from '@tanstack/react-query';
import type {
  ActivityOverviewHeatmap,
  ActivityOverviewKeys,
  ActivityOverviewUser,
  ActivityOverviewUsers,
} from '../activity-overview-contracts';
import type { Metrics, UploadList } from '../client-contracts';
import type {
  ConversationActivity,
  ConversationActivityTurns,
  ConversationDetail,
  ConversationList,
  FragmentPage,
  LookupResult,
  RequestList,
  RequestRow,
  TextChunk,
} from '../conversation-contracts';
import type { RecordView } from '../view-contracts';
import { type AppSearch, conversationFilterKeys, listParams, requestFilterKeys } from './search';

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(
      status === 401
        ? '登录已失效，请刷新页面重新登录。'
        : status === 404
          ? '没有找到这条内容，它可能已被容量清理删除。'
          : status === 400
            ? '筛选条件或链接参数无效，请重置筛选后再试。'
            : `读取失败（HTTP ${status}），请稍后重试。`,
    );
  }
}

export async function readJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<T>;
}

export function createDashboardQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 60_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
}

export function conversationsQuery(search: AppSearch) {
  const key = listParams(search, null, conversationFilterKeys).toString();
  return infiniteQueryOptions({
    queryKey: ['conversations', key],
    initialPageParam: null as string | null,
    maxPages: 6,
    queryFn: ({ signal, pageParam }) =>
      readJson<ConversationList>(
        `/api/conversations?${listParams(search, pageParam, conversationFilterKeys)}`,
        signal,
      ),
    getNextPageParam: (page) => page.cursor,
  });
}

export function requestsQuery(search: AppSearch) {
  const key = listParams(search, null, requestFilterKeys).toString();
  return infiniteQueryOptions({
    queryKey: ['requests', key],
    initialPageParam: null as string | null,
    maxPages: 6,
    queryFn: ({ signal, pageParam }) =>
      readJson<RequestList>(
        `/api/requests?${listParams(search, pageParam, requestFilterKeys)}`,
        signal,
      ),
    getNextPageParam: (page) => page.cursor,
  });
}

/** One request row, including its search projection and incomplete reason. */
export function requestQuery(id: number) {
  return queryOptions({
    queryKey: ['request', id],
    queryFn: ({ signal }) => readJson<RequestRow>(`/api/requests/${id}`, signal),
  });
}

export function conversationQuery(id: number) {
  return queryOptions({
    queryKey: ['conversation', id],
    queryFn: ({ signal }) => readJson<ConversationDetail>(`/api/conversations/${id}`, signal),
  });
}

export type ActivityRange = { from: number; to: number; zone: string };

function activityParams({ from, to, zone }: ActivityRange) {
  return new URLSearchParams({ from: String(from), to: String(to), zone });
}

export function conversationActivityQuery(id: number, range: ActivityRange) {
  const params = activityParams(range);
  return queryOptions({
    queryKey: ['conversation-activity', id, params.toString()],
    queryFn: ({ signal }) =>
      readJson<ConversationActivity>(`/api/conversations/${id}/activity?${params}`, signal),
  });
}

export function conversationActivityTurnsQuery(
  id: number,
  range: ActivityRange,
  date: string,
  hour: number,
) {
  const params = activityParams(range);
  params.set('date', date);
  params.set('hour', String(hour));
  return infiniteQueryOptions({
    queryKey: ['conversation-activity-turns', id, params.toString()],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => {
      const page = new URLSearchParams(params);
      if (pageParam) page.set('cursor', pageParam);
      return readJson<ConversationActivityTurns>(
        `/api/conversations/${id}/activity?${page}`,
        signal,
      );
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export const activityOverviewQueryKey = ['activity-overview'] as const;

type ActivityUser = Pick<ActivityOverviewUser, 'source' | 'userId'>;
type ActivityScope = ActivityUser & { tokenId?: string | null };

function overviewParams(
  range: ActivityRange,
  view: 'users' | 'keys' | 'heatmap',
  scope?: ActivityScope,
) {
  const params = activityParams(range);
  params.set('view', view);
  if (scope) {
    params.set('source', scope.source);
    params.set('userId', scope.userId ?? '');
    if (scope.tokenId !== undefined) params.set('tokenId', scope.tokenId ?? '');
  }
  return params;
}

function overviewPages<T extends { cursor: string | null }>(params: URLSearchParams) {
  return infiniteQueryOptions({
    queryKey: [...activityOverviewQueryKey, params.toString()],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => {
      const page = new URLSearchParams(params);
      if (pageParam) page.set('cursor', pageParam);
      return readJson<T>(`/api/activity?${page}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export function activityOverviewUsersQuery(range: ActivityRange) {
  return overviewPages<ActivityOverviewUsers>(overviewParams(range, 'users'));
}

export function activityOverviewKeysQuery(range: ActivityRange, user: ActivityUser | undefined) {
  return {
    ...overviewPages<ActivityOverviewKeys>(overviewParams(range, 'keys', user)),
    enabled: user !== undefined,
  };
}

export function activityOverviewHeatmapQuery(range: ActivityRange, scope: ActivityScope) {
  const params = overviewParams(range, 'heatmap', scope);
  return queryOptions({
    queryKey: [...activityOverviewQueryKey, params.toString()],
    queryFn: ({ signal }) => readJson<ActivityOverviewHeatmap>(`/api/activity?${params}`, signal),
  });
}

/**
 * Fragment stream of a conversation. `at` starts exactly at `startTurn` (404 when that turn is
 * gone, for deep links); `from` starts at the first existing turn at or after it.
 */
export function fragmentsQuery(
  id: number,
  startTurn: number | undefined,
  mode: 'at' | 'from' = 'at',
) {
  // From turn 1 is the whole conversation; share its cache entry with the unanchored stream.
  const turn = mode === 'from' && startTurn !== undefined && startTurn <= 1 ? undefined : startTurn;
  return infiniteQueryOptions({
    queryKey: ['fragments', id, turn ?? 0, turn === undefined ? 'at' : mode],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams();
      if (pageParam) params.set('cursor', pageParam);
      else if (turn) params.set(mode === 'at' ? 'startTurn' : 'fromTurn', String(turn));
      return readJson<FragmentPage>(`/api/conversations/${id}/fragments?${params}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export function textQuery(continuation: string) {
  return queryOptions({
    queryKey: ['text', continuation],
    gcTime: 30_000,
    queryFn: ({ signal }) =>
      readJson<TextChunk>(`/api/text/${encodeURIComponent(continuation)}`, signal),
  });
}

export function lookupQuery(q: string) {
  return queryOptions({
    queryKey: ['lookup', q],
    queryFn: ({ signal }) =>
      readJson<LookupResult>(`/api/lookup?${new URLSearchParams({ q })}`, signal),
  });
}

export const metricsQuery = queryOptions({
  queryKey: ['metrics'],
  queryFn: ({ signal }) => readJson<Metrics>('/api/metrics', signal),
});

export const uploadsQuery = queryOptions({
  queryKey: ['uploads'],
  queryFn: ({ signal }) => readJson<UploadList>('/api/uploads', signal),
});

export function recordViewQuery(id: number, path: string[], offset: number) {
  const params = new URLSearchParams({
    path: JSON.stringify(path),
    offset: String(offset),
    limit: '20',
  });
  return queryOptions({
    queryKey: ['record-view', id, path, offset],
    gcTime: 0,
    queryFn: ({ signal }) => readJson<RecordView>(`/api/records/${id}/view?${params}`, signal),
  });
}
