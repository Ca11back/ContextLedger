import { expect, test } from 'bun:test';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ArchivedCost } from '../src/archived-cost-contracts';
import {
  overviewDates,
  overviewDayRange,
  validateOverviewSearch,
} from '../src/client/activity-overview';
import { calendarDate, recentDays } from '../src/client/dates';
import {
  activityOverviewConversationsQuery,
  activityOverviewHeatmapQuery,
  activityOverviewKeysQuery,
  activityOverviewUsersQuery,
  createDashboardQueryClient,
} from '../src/client/queries';
import { ActivityConversationRanking } from '../src/components/ActivityConversationRanking';
import { ActivityOverview } from '../src/components/ActivityOverview';
import { WithRouter } from './support/router';

function archive(requestCount: number, quota: number | null, usd: number | null): ArchivedCost {
  const unit = (total: number | null) => ({
    total,
    knownCount: total === null ? 0 : requestCount,
    missingCount: total === null ? requestCount : 0,
  });
  return { requestCount, quota: unit(quota), usd: unit(usd) };
}

function DayRanking({
  dayQuery,
  date,
}: {
  dayQuery: ReturnType<typeof activityOverviewConversationsQuery>;
  date: string;
}) {
  return createElement(ActivityConversationRanking, {
    query: useQuery(dayQuery),
    date,
    sort: 'cost',
    setSort: () => {},
    clearDate: () => {},
  });
}

test('overview dates include both complete local days and enforce a 92-calendar-day limit', () => {
  expect(overviewDates('2026-03-07', '2026-03-09')).toEqual({
    from: new Date(2026, 2, 7).getTime(),
    to: new Date(2026, 2, 10).getTime() - 1,
  });
  expect(overviewDates('2026-08-24', '2026-11-23')).not.toBeNull();
  expect(overviewDates('2026-08-24', '2026-11-24')).toBeNull();
  expect(overviewDates('2026-11-24', '2026-11-23')).toBeNull();
  expect(overviewDates('2026-02-30', '2026-03-02')).toBeNull();
  expect(overviewDates('', '2026-03-07')).toBeNull();
  expect(overviewDates('9999-12-29', '9999-12-29')).not.toBeNull();
  expect(overviewDates('10000-01-01', '10000-01-01')).toBeNull();
});

test('single-day ranking uses browser-local day bounds and clips to the selected range', () => {
  const previousZone = process.env.TZ;
  const zone = 'America/New_York';
  process.env.TZ = zone;
  try {
    const range = { from: Date.UTC(2026, 2, 7), to: Date.UTC(2026, 10, 3), zone };
    expect(overviewDayRange(range, '2026-03-08')).toEqual({
      from: Date.UTC(2026, 2, 8, 5),
      to: Date.UTC(2026, 2, 9, 4) - 1,
      zone,
    });
    expect(overviewDayRange(range, '2026-11-01')).toEqual({
      from: Date.UTC(2026, 10, 1, 4),
      to: Date.UTC(2026, 10, 2, 5) - 1,
      zone,
    });
    const clipped = { from: Date.UTC(2026, 2, 8, 10), to: Date.UTC(2026, 2, 8, 12), zone };
    expect(overviewDayRange(clipped, '2026-03-08')).toEqual(clipped);
    expect(overviewDayRange(clipped, '2026-03-09')).toBeNull();
    expect(overviewDayRange(clipped, '2026-02-30')).toBeNull();
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('activity selectors, heatmap and ranking share the stable identity and date scope', () => {
  const range = { from: 40, to: 100, zone: 'Asia/Shanghai' };
  const user = { source: 'gateway-a', userId: '7' };
  const all = new URLSearchParams(activityOverviewHeatmapQuery(range, user).queryKey[1]);
  const scope = { ...user, tokenId: null };
  const keys = new URLSearchParams(activityOverviewKeysQuery(range, user).queryKey[1]);
  const heatmap = new URLSearchParams(activityOverviewHeatmapQuery(range, scope).queryKey[1]);
  const allRecent = activityOverviewConversationsQuery(range, user, 'recent').queryKey;
  const nullRecent = activityOverviewConversationsQuery(range, scope, 'recent').queryKey;
  const nullTokens = activityOverviewConversationsQuery(range, scope, 'tokens').queryKey;
  const conversations = new URLSearchParams(nullTokens[1]);
  for (const selector of ['from', 'to', 'zone', 'source', 'userId']) {
    expect(keys.get(selector)).toBe(all.get(selector));
    expect(heatmap.get(selector)).toBe(all.get(selector));
    expect(conversations.get(selector)).toBe(all.get(selector));
  }
  expect(all.has('tokenId')).toBe(false);
  expect(heatmap.get('tokenId')).toBe('');
  expect(conversations.get('tokenId')).toBe('');
  expect(conversations.get('view')).toBe('conversations');
  expect(conversations.get('sort')).toBe('tokens');
  expect(allRecent).not.toEqual(nullRecent);
  expect(nullTokens).not.toEqual(nullRecent);
  expect(activityOverviewConversationsQuery(range, scope, 'cost').queryKey).not.toEqual(nullTokens);
  const dailyKeys = new URLSearchParams(
    activityOverviewKeysQuery(range, user, null, { ...range, from: 50, to: 70 }).queryKey[1],
  );
  expect(dailyKeys.get('selectedTokenId')).toBe('');
  expect(dailyKeys.get('from')).toBe('40');
  expect(dailyKeys.get('to')).toBe('100');
  expect(dailyKeys.get('costFrom')).toBe('50');
  expect(dailyKeys.get('costTo')).toBe('70');
  expect(activityOverviewKeysQuery(range, undefined).enabled).toBe(false);
});

test('overview shows every date, a 24-hour chart on the range scale, and a closed weekday summary', () => {
  const client = createDashboardQueryClient();
  const range = { ...recentDays(30), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const user = { source: 'demo-gateway', userId: '7', label: 'Demo' };
  const earlier = calendarDate(range.from);
  const latest = calendarDate(recentDays(2).from);
  const empty = calendarDate(range.to);
  const values = (count: number) =>
    Array.from({ length: 24 }, (_, hour) => (hour === 9 ? count : 0));
  client.setQueryData(activityOverviewUsersQuery(range).queryKey, {
    pages: [{ items: [user], cursor: null }],
    pageParams: [null],
  });
  client.setQueryData(activityOverviewKeysQuery(range, user).queryKey, {
    pages: [
      {
        items: [
          { tokenId: '3', label: 'Same Key', cost: archive(4, 0, 0) },
          { tokenId: '4', label: 'Same Key', cost: archive(2, 120, null) },
        ],
        cursor: null,
      },
    ],
    pageParams: [null],
  });
  client.setQueryData(activityOverviewHeatmapQuery(range, user).queryKey, {
    days: [
      { date: earlier, hours: values(4) },
      { date: latest, hours: values(2) },
    ],
  });
  client.setQueryData(activityOverviewConversationsQuery(range, user, 'recent').queryKey, {
    cost: { ...archive(6, 120, 0), usd: { total: 0, knownCount: 4, missingCount: 2 } },
    items: [
      {
        conversationId: 12,
        title: 'Review <latest>',
        lastAt: recentDays(2).from,
        turnIndex: 4,
        requestCount: 2,
        totalTokens: null,
        missingUsageRequests: 2,
        cost: archive(2, null, null),
      },
      {
        conversationId: 45,
        title: 'Known zero',
        lastAt: range.from,
        turnIndex: 1,
        requestCount: 4,
        totalTokens: 0,
        missingUsageRequests: 0,
        cost: archive(4, 0, 0),
      },
      {
        conversationId: 52,
        title: 'Partial',
        lastAt: range.from,
        turnIndex: 23,
        requestCount: 571,
        totalTokens: 132233469,
        missingUsageRequests: 5,
        cost: archive(571, null, 0.25),
        searchRecordId: 11,
      },
    ],
  });
  try {
    const html = renderToStaticMarkup(
      createElement(
        WithRouter,
        null,
        createElement(QueryClientProvider, { client }, createElement(ActivityOverview)),
      ),
    );
    expect(html).toContain('aria-pressed="false">全部</button>');
    expect(html).toContain('aria-pressed="true">最近 30 天</button>');
    expect(html).toContain('aria-pressed="false">最近 7 天</button>');
    expect(html).toContain('aria-pressed="false">今天</button>');
    expect(html).toContain('自定义日期</summary>');
    expect(html).toContain(`${earlier} 至 ${empty} · 本地时间 (${range.zone})`);
    expect(html.match(/type="radio"/g)).toHaveLength(30);
    expect(html).toContain(`aria-label="${empty} · 0 条请求"`);
    const selected = html.match(new RegExp(`<input[^>]*aria-label="${latest} · 2 条请求"[^>]*>`));
    expect(selected?.[0]).toContain('checked=""');
    const chart = html.match(/<table class="overview-hours">([\s\S]*?)<\/table>/)?.[1];
    expect(chart?.match(/scope="col"/g)).toHaveLength(24);
    expect(chart?.match(/class="overview-hour-zero"/g)).toHaveLength(23);
    expect(chart).toContain('style="block-size:50%"><span>2</span>');
    expect(html).toContain(
      '<details class="activity-weekdays"><summary>按星期和小时查看</summary>',
    );
    expect(html).toContain('本时段共 6 条请求');
    expect(html).toContain('已归档费用');
    expect(html).toContain('仅统计已收录请求');
    expect(html).toContain('最终结算以 New API 为准');
    expect(html).toContain('按请求开始时间，缺失时使用收录时间');
    expect(html).toContain('热力图指标');
    expect(html).toContain('已知合计 $0.00 · 120 quota，USD 有 2 条费用未知');
    expect(html).toContain('Same Key · ID 3 · $0.00 · 0 quota');
    expect(html).toContain('Same Key · ID 4 · 已知合计 120 quota，USD 有 2 条费用未知');
    const ranking = html.match(/<table class="overview-ranking">([\s\S]*?)<\/table>/)?.[1];
    expect(ranking?.match(/aria-sort="descending"/g)).toHaveLength(1);
    expect(ranking).toContain(
      'aria-sort="descending"><button type="button" aria-description="可排序">最近活跃',
    );
    expect(ranking).toContain('href="/?c=12&amp;t=4">Review &lt;latest&gt;</a>');
    expect(ranking).toContain('href="/?c=45&amp;t=1">Known zero</a>');
    expect(ranking).toContain('href="/?tab=requests&amp;r=11">Partial</a>');
    expect(ranking).toContain('归档费用');
    expect(ranking).toContain('>未知</span>');
    expect(ranking).toContain('2 条请求缺少用量。');
    expect(ranking).toContain('至少 132.23M');
    expect(ranking).toContain('已知合计 132,233,469 Token；5 条请求缺少用量。');
    expect(ranking?.match(/role="tooltip"/g)).toHaveLength(2);
    expect(ranking).toContain('popover="hint"');
    expect(ranking).toContain('<span title="0">0</span>');
    expect(html).toContain('整个时段');
    expect(html).not.toContain('返回整个时段');
  } finally {
    client.clear();
  }
});

test('an empty day uses its own cost order and does not render previous range results', () => {
  const client = createDashboardQueryClient();
  const range = { ...recentDays(30), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const scope = { source: 'demo-gateway', userId: '7' };
  const date = calendarDate(range.to);
  const day = overviewDayRange(range, date);
  if (!day) throw new Error('Expected the selected date to be inside the range');
  client.setQueryData(activityOverviewConversationsQuery(range, scope, 'cost').queryKey, {
    cost: archive(2, 2, 0.5),
    items: [
      {
        conversationId: 12,
        title: 'Outside selected day',
        lastAt: range.from,
        turnIndex: 4,
        requestCount: 2,
        totalTokens: 600,
        missingUsageRequests: 0,
        cost: archive(2, 2, 0.5),
      },
    ],
  });
  const dayQuery = activityOverviewConversationsQuery(day, scope, 'cost');
  client.setQueryData(dayQuery.queryKey, {
    items: [],
    cost: archive(0, null, null),
  });
  try {
    const html = renderToStaticMarkup(
      createElement(
        WithRouter,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(DayRanking, { dayQuery, date }),
        ),
      ),
    );
    expect(html).toContain(date);
    expect(html).toContain('返回整个时段');
    expect(html).toContain('当前筛选下没有会话。');
    expect(html).not.toContain('Outside selected day');
    expect(html.match(/aria-sort="descending"/g)).toHaveLength(1);
    expect(html).toContain(
      'aria-sort="descending"><button type="button" aria-description="可排序">归档费用',
    );
  } finally {
    client.clear();
  }
});

test('all history query omits custom bounds and only renders months with activity', async () => {
  const { activityCalendar } = await import('../src/client/activity');
  const range = { from: 0, to: Date.UTC(9999, 11, 30), zone: 'UTC', span: 'all' } as const;
  const params = new URLSearchParams(String(activityOverviewUsersQuery(range).queryKey.at(-1)));
  expect(params.get('span')).toBe('all');
  expect(params.has('from')).toBeFalse();
  const calendar = activityCalendar(
    range.from,
    range.to,
    {
      days: ['2001-01-01', '2026-06-05'].map((date) => ({
        date,
        hours: Array<number>(24).fill(1),
      })),
    },
    'requests',
    true,
  );
  expect([...calendar.months.keys()]).toEqual(['2001-01', '2026-06']);
  expect(calendar.days).toHaveLength(61);
  expect(calendar.total.requests).toBe(48);
});

test('activity return URL preserves scope, explicit unknown Key and exact ranking filters', () => {
  const filters = {
    source: 'demo',
    userId: '1',
    tokenId: '',
    span: 'all',
    day: '2026-10-31',
    sort: 'tokens',
    metric: 'quota',
  } as const;
  expect(
    validateOverviewSearch({ ...filters, userId: 1, start: '2026-10-01', end: '2026-10-30' }),
  ).toEqual(filters);
  expect(
    validateOverviewSearch({
      start: '2026-10-01',
      end: '2026-10-30',
      day: '2026-10-31',
      tokenId: 2,
      sort: 'bad',
    }),
  ).toEqual({ start: '2026-10-01', end: '2026-10-30' });
});

test('overview waits for a choice when multiple identities exist and honors explicit deep links', () => {
  const client = createDashboardQueryClient();
  const range = { ...recentDays(30), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const items = [
    { source: 'one', userId: '7', label: 'First' },
    { source: 'two', userId: '7', label: 'Second' },
  ];
  const render = (filters = {}) =>
    renderToStaticMarkup(
      createElement(
        WithRouter,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(ActivityOverview, { filters }),
        ),
      ),
    );
  try {
    const key = activityOverviewUsersQuery(range).queryKey;
    client.setQueryData(key, { pages: [{ items, cursor: null }], pageParams: [null] });
    const markup = render();
    expect(markup).toContain('请选择用户');
    expect(markup).toContain('Second · two');
    expect(markup).not.toContain('selected="">First');
    expect(
      client
        .getQueryCache()
        .getAll()
        .some((q) => String(q.queryKey[1]).includes('userId=')),
    ).toBe(false);
    expect(render({ source: 'two', userId: '7' })).toContain('selected="">Second');
    client.setQueryData(key, {
      pages: [{ items: items.slice(0, 1), cursor: 'more' }],
      pageParams: [null],
    });
    expect(render()).toContain('请选择用户');
    client.setQueryData(key, { pages: [{ items: [], cursor: null }], pageParams: [null] });
    expect(render()).toContain('没有用户');
    expect(render()).not.toContain('请选择用户');
  } finally {
    client.clear();
  }
});
