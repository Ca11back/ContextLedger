import { expect, test } from 'bun:test';
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { overviewDates } from '../src/client/activity-overview';
import { calendarDate, recentDays } from '../src/client/dates';
import {
  activityOverviewHeatmapQuery,
  activityOverviewKeysQuery,
  activityOverviewUsersQuery,
  createDashboardQueryClient,
} from '../src/client/queries';
import { ActivityOverview } from '../src/components/ActivityOverview';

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

test('activity selectors and heatmap share the stable identity and date scope', () => {
  const range = { from: 40, to: 100, zone: 'Asia/Shanghai' };
  const user = { source: 'gateway-a', userId: '7' };
  const all = new URLSearchParams(activityOverviewHeatmapQuery(range, user).queryKey[1]);
  const scope = { ...user, tokenId: null };
  const keys = new URLSearchParams(activityOverviewKeysQuery(range, user).queryKey[1]);
  const heatmap = new URLSearchParams(activityOverviewHeatmapQuery(range, scope).queryKey[1]);
  for (const selector of ['from', 'to', 'zone', 'source', 'userId']) {
    expect(keys.get(selector)).toBe(all.get(selector));
    expect(heatmap.get(selector)).toBe(all.get(selector));
  }
  expect(all.has('tokenId')).toBe(false);
  expect(heatmap.get('tokenId')).toBe('');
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
    pages: [{ items: [], cursor: null }],
    pageParams: [null],
  });
  client.setQueryData(activityOverviewHeatmapQuery(range, user).queryKey, {
    days: [
      { date: earlier, hours: values(4) },
      { date: latest, hours: values(2) },
    ],
  });
  try {
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(ActivityOverview)),
    );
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
  } finally {
    client.clear();
  }
});
