import { infiniteQueryOptions, QueryClient, queryOptions } from '@tanstack/react-query';
import type {
  ActivityOverviewConversations,
  ActivityOverviewHeatmap,
  ActivityOverviewKeys,
  ActivityOverviewSort,
  ActivityOverviewUser,
  ActivityOverviewUsers,
} from '../activity-overview-contracts';
import type { StorageSummary, UploadList } from '../client-contracts';
import type {
  ActivityMetric,
  ConversationActivity,
  ConversationActivityTurns,
  ConversationDetail,
  ConversationList,
  FragmentPage,
  InteractionList,
  InteractionMessagePage,
  LookupResult,
  ModelUsagePage,
  RequestList,
  RequestRow,
  TextChunk,
  TurnList,
} from '../conversation-contracts';
import type { RecordView } from '../view-contracts';
import type { ReadingStart } from './reading';
import { type AppSearch, conversationFilterKeys, listParams, requestFilterKeys } from './search';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    code?: string,
  ) {
    super(
      status === 504 || code === 'query_timeout'
        ? '查询超时，请缩小筛选范围或稍后重试。'
        : status === 401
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
  if (!response.ok) {
    const detail = response.status === 503 ? await response.json().catch(() => null) : null;
    throw new ApiError(response.status, detail?.error);
  }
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

export function conversationsQuery(search: AppSearch, cursor?: string) {
  const key = listParams(search, null, conversationFilterKeys).toString();
  return queryOptions({
    queryKey: ['conversations', key, cursor ?? null],
    queryFn: ({ signal }) =>
      readJson<ConversationList>(
        `/api/conversations?${listParams(search, cursor, conversationFilterKeys)}`,
        signal,
      ),
  });
}

export function requestsQuery(search: AppSearch, cursor?: string) {
  const key = listParams(search, null, requestFilterKeys).toString();
  return queryOptions({
    queryKey: ['requests', key, cursor ?? null],
    queryFn: ({ signal }) =>
      readJson<RequestList>(
        `/api/requests?${listParams(search, cursor, requestFilterKeys)}`,
        signal,
      ),
  });
}

/** One request row, including its search projection and recorded failure flag. */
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

export function modelUsageQuery(id: number) {
  return infiniteQueryOptions({
    queryKey: ['model-usage', id],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => {
      const query = pageParam ? `?${new URLSearchParams({ cursor: pageParam })}` : '';
      return readJson<ModelUsagePage>(`/api/conversations/${id}/models${query}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export type ActivityRange = { from: number; to: number; zone: string; span?: 'all' };

function activityParams({ from, to, zone }: ActivityRange) {
  return new URLSearchParams({ from: String(from), to: String(to), zone });
}

export function conversationActivityQuery(
  id: number,
  range: ActivityRange,
  metric: ActivityMetric = 'requests',
) {
  const params = activityParams(range);
  if (metric !== 'requests') params.set('metric', metric);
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
export type ActivityScope = ActivityUser & { tokenId?: string | null };

function overviewParams(
  range: ActivityRange,
  view: 'users' | 'keys' | 'heatmap' | 'conversations',
  scope?: ActivityScope,
) {
  const params = range.span
    ? new URLSearchParams({ zone: range.zone, span: range.span })
    : activityParams(range);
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

export function activityOverviewKeysQuery(
  range: ActivityRange,
  user: ActivityUser | undefined,
  selectedTokenId?: string | null,
  costRange?: ActivityRange,
) {
  const params = overviewParams(range, 'keys', user);
  if (selectedTokenId !== undefined) params.set('selectedTokenId', selectedTokenId ?? '');
  if (costRange) {
    params.set('costFrom', String(costRange.from));
    params.set('costTo', String(costRange.to));
  }
  return {
    ...overviewPages<ActivityOverviewKeys>(params),
    enabled: user !== undefined,
  };
}

export function activityOverviewHeatmapQuery(
  range: ActivityRange,
  scope: ActivityScope,
  metric: ActivityMetric = 'requests',
) {
  const params = overviewParams(range, 'heatmap', scope);
  if (metric !== 'requests') params.set('metric', metric);
  return queryOptions({
    queryKey: [...activityOverviewQueryKey, params.toString()],
    queryFn: async ({ signal }) => {
      const page = new URLSearchParams(params);
      const pages: ActivityOverviewHeatmap['days'][] = [];
      for (;;) {
        const data = await readJson<ActivityOverviewHeatmap>(`/api/activity?${page}`, signal);
        pages.push(data.days);
        if (!data.before) return { days: pages.reverse().flat() };
        page.set('before', String(data.before));
      }
    },
  });
}

export function activityOverviewConversationsQuery(
  range: ActivityRange,
  scope: ActivityScope,
  sort: ActivityOverviewSort,
) {
  const params = overviewParams(range, 'conversations', scope);
  params.set('sort', sort);
  return queryOptions({
    queryKey: [...activityOverviewQueryKey, params.toString()],
    queryFn: ({ signal }) =>
      readJson<ActivityOverviewConversations>(`/api/activity?${params}`, signal),
  });
}

export function interactionsQuery(id: number, start: ReadingStart, revision: string) {
  return infiniteQueryOptions({
    queryKey: ['interactions', id, start, revision],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams();
      if (pageParam) params.set('cursor', pageParam);
      else if (start.kind === 'anchor') params.set('anchor', String(start.turn));
      else if (start.kind === 'top') params.set('start', 'first');
      return readJson<InteractionList>(`/api/conversations/${id}/interactions?${params}`, signal);
    },
    getPreviousPageParam: (page) => page.cursor,
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function interactionMessagesQuery(id: number, interaction: number, cursor: string | null) {
  return infiniteQueryOptions({
    queryKey: ['interaction-messages', id, interaction, cursor],
    initialPageParam: cursor,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({ interaction: String(interaction) });
      if (pageParam) params.set('messages', pageParam);
      return readJson<InteractionMessagePage>(
        `/api/conversations/${id}/interactions?${params}`,
        signal,
      );
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export function interactionStepsQuery(id: number, interaction: number, anchor?: number) {
  return infiniteQueryOptions({
    queryKey: ['interaction-steps', id, interaction, anchor ?? null],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({ interaction: String(interaction), view: 'process' });
      if (pageParam) params.set('cursor', pageParam);
      else if (anchor !== undefined) params.set('anchor', String(anchor));
      return readJson<FragmentPage>(`/api/conversations/${id}/steps?${params}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export function interactionRequestsQuery(id: number, interaction: number) {
  return infiniteQueryOptions({
    queryKey: ['interaction-requests', id, interaction],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({ interaction: String(interaction), view: 'requests' });
      if (pageParam) params.set('cursor', pageParam);
      return readJson<TurnList>(`/api/conversations/${id}/steps?${params}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

export function interactionRequestEvidenceQuery(
  id: number,
  interaction: number,
  turn: number,
  view: 'input' | 'history',
) {
  return infiniteQueryOptions({
    queryKey: ['interaction-request-evidence', id, interaction, turn, view],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams({
        interaction: String(interaction),
        turn: String(turn),
        view,
      });
      if (pageParam) params.set('cursor', pageParam);
      return readJson<FragmentPage>(`/api/conversations/${id}/steps?${params}`, signal);
    },
    getNextPageParam: (page) => page.cursor,
  });
}

/** The retained request stream is loaded on demand for a fork's inherited history. */
export function fragmentsQuery(id: number) {
  return infiniteQueryOptions({
    queryKey: ['fragments', id],
    initialPageParam: null as string | null,
    gcTime: 30_000,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams();
      if (pageParam) params.set('cursor', pageParam);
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
  queryFn: ({ signal }) =>
    readJson<StorageSummary & { partialUploads: number }>('/api/metrics?view=summary', signal),
});

export const storageDetailsQuery = queryOptions({
  queryKey: ['storage-details'],
  staleTime: 0,
  queryFn: ({ signal }) =>
    readJson<{ oldest: number | null; databaseBytes: number; maxAgeDays: number | null }>(
      '/api/metrics?view=storage',
      signal,
    ),
});

export const uploadsQuery = queryOptions({
  queryKey: ['uploads', 'partial'],
  staleTime: 0,
  queryFn: ({ signal }) => readJson<UploadList>('/api/uploads?state=partial', signal),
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
