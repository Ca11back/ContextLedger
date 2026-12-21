import { expect, test } from 'bun:test';
import { InfiniteQueryObserver } from '@tanstack/react-query';
import { appliedConversationFilters } from '../src/client/conversation-filters';
import { calendarDate, customDates, dateRangeLabel, recentDays } from '../src/client/dates';
import {
  conversationsQuery,
  createDashboardQueryClient,
  fragmentsQuery,
  interactionRequestEvidenceQuery,
  interactionRequestsQuery,
  interactionStepsQuery,
  interactionsQuery,
  requestsQuery,
} from '../src/client/queries';
import { initialStart } from '../src/client/reading';
import {
  appSearchSchema,
  closeReader,
  conversationFilterKeys,
  hasFilters,
  listParams,
  openAt,
  requestFilterKeys,
  validateAppSearch,
} from '../src/client/search';
import { appendChunk, buildTranscript, type MessageView } from '../src/client/transcript';
import type { Fragment, InteractionSummary, TurnSummary } from '../src/conversation-contracts';

test('URL state keeps conversation, turn and filters and rejects unsafe values', () => {
  expect(
    validateAppSearch({
      tab: 'requests',
      c: '12',
      t: '7',
      r: 'x',
      user: 'alice / 中文',
      status: 'error',
      kind: 'subagent',
      from: '100',
      to: '200',
      extra: 'ignored',
    }),
  ).toEqual({
    tab: 'requests',
    c: 12,
    t: 7,
    user: 'alice / 中文',
    status: 'error',
    kind: 'subagent',
    from: 100,
    to: 200,
  });
  expect(validateAppSearch({ tab: 'requests', status: 'media' })).toEqual({
    tab: 'requests',
  });
  expect(validateAppSearch({ t: '3' })).toEqual({});
  expect(validateAppSearch({ c: '0', status: 'weird', kind: 'x' })).toEqual({});
  expect(validateAppSearch({ from: '20', to: '10' })).toEqual({});
  expect(validateAppSearch({ user: 'a'.repeat(257) })).toEqual({});
});

test('background selection survives navigation and only filters conversations', () => {
  const search = validateAppSearch({ kind: 'background' });
  expect(appliedConversationFilters(search)[0]?.label).toBe('后台任务');
  expect(listParams(search, null, conversationFilterKeys).get('kind')).toBe('background');
  expect(listParams(search, null, requestFilterKeys).has('kind')).toBe(false);
});

test('URL search schema applies each field fallback on its own', () => {
  // Numbers arrive as numbers from the router's JSON-aware search parser, or as strings.
  expect(validateAppSearch({ c: 5, t: 2, r: 9 })).toEqual({ c: 5, t: 2, r: 9 });
  expect(validateAppSearch({ c: 123456789012345 })).toEqual({ c: 123456789012345 });
  for (const bad of ['1234567890123456', '-1', '1.5', 1.5, -3, '0x10', ' 7', '', null, true, {}])
    expect(validateAppSearch({ c: bad })).toEqual({});
  // One bad field never discards the others.
  expect(validateAppSearch({ c: 'x', r: '4', user: 7, token: 't', tab: 'other' })).toEqual({
    r: 4,
    token: 't',
  });
  expect(validateAppSearch({ user: '', model: 'a'.repeat(256) })).toEqual({
    model: 'a'.repeat(256),
  });
  // Equal bounds and a single bound are kept; only an inverted range is dropped.
  expect(validateAppSearch({ from: '10', to: '10' })).toEqual({ from: 10, to: 10 });
  expect(validateAppSearch({ from: '20' })).toEqual({ from: 20 });
  expect(validateAppSearch({ c: 'bad', t: '3' })).toEqual({});
  // Unknown keys are dropped and undefined values never reach the URL.
  const parsed = validateAppSearch({ c: '1', t: undefined, cursor: 'x' });
  expect(Object.keys(parsed)).toEqual(['c']);
  // The schema itself is what the route validates with, so it never throws.
  expect(appSearchSchema.safeParse({ status: 1, kind: [] }).success).toBe(true);
});

test('interaction focus needs an anchored conversation and exact step navigation clears it', () => {
  const search = validateAppSearch({ c: 1, t: 6, focus: 'interaction', model: 'model' });
  expect(search.focus).toBe('interaction');
  expect(validateAppSearch({ c: 1, focus: 'interaction' }).focus).toBeUndefined();
  expect(validateAppSearch({ t: 6, focus: 'interaction' }).focus).toBeUndefined();
  expect(validateAppSearch({ c: 1, t: 6, focus: 'invalid' }).focus).toBeUndefined();
  expect(openAt(search, 1, 6)).toEqual({ c: 1, t: 6, model: 'model' });
});

test('list parameters carry only the filters each list supports', () => {
  const search = validateAppSearch({
    tab: 'requests',
    c: '1',
    user: 'u',
    kind: 'main',
    status: 'error',
    title: ' 测试 100% ',
  });
  const conversations = listParams(search, 'cur', conversationFilterKeys);
  expect(conversations.get('kind')).toBe('main');
  expect(conversations.get('cursor')).toBe('cur');
  expect(conversations.has('c')).toBe(false);
  expect(conversations.has('status')).toBe(false);
  expect(conversations.get('title')).toBe('测试 100%');
  const requests = listParams(search, null, requestFilterKeys);
  expect(requests.has('kind')).toBe(false);
  expect(requests.get('status')).toBe('error');
  expect(requests.has('title')).toBe(false);
  expect(validateAppSearch({ status: 'error' })).toEqual({});
  expect(validateAppSearch({ tab: 'requests', status: 'partial', c: 1, r: 2, t: 3 })).toEqual({
    tab: 'requests',
    c: 1,
    r: 2,
    t: 3,
  });
});

test('date presets use local calendar days and custom ranges include the entire final day', () => {
  const now = new Date(2026, 0, 3, 12);
  const today = recentDays(1, now);
  const week = recentDays(7, now);
  expect(calendarDate(today.from)).toBe('2026-01-03');
  expect(calendarDate(week.from)).toBe('2025-12-28');
  expect(week.to).toBe(new Date(2026, 0, 4).getTime() - 1);
  expect(dateRangeLabel({})).toBe('全部时间');
  expect(dateRangeLabel(today)).toBe('2026-01-03');
  expect(dateRangeLabel(week)).toBe('2025-12-28 至 2026-01-03');
  expect(dateRangeLabel({ to: week.to })).toBe('不限开始 至 2026-01-03');
  expect(dateRangeLabel({ from: week.from })).toBe('2025-12-28 至 不限结束');
  expect(customDates('2025-12-28', '2026-01-03')).toEqual(week);
  expect(customDates('', '2026-01-03')).toEqual({ to: week.to, from: undefined });
  expect(customDates('2026-01-03', '2026-01-01')).toBeNull();
  expect(customDates('2026-02-29', '')).toBeNull();
});

test('conversation chips describe each criterion and remove only that criterion', () => {
  const now = new Date(2026, 0, 3, 12);
  const search = validateAppSearch({
    ...recentDays(7, now),
    kind: 'subagent',
    title: '部署记录',
    user: 'demo',
    token: 'audit',
    model: 'review',
    sort: 'cost',
    c: 12,
    t: 3,
  });
  const filters = appliedConversationFilters(search, now);
  expect(filters.map(({ label }) => label)).toEqual([
    '最近 7 天',
    '子代理',
    '用户：demo',
    'Key：audit',
    '模型：review',
    '标题：部署记录',
    '费用从高到低',
  ]);
  expect(filters[0]?.detail).toBe('2025-12-28 至 2026-01-03');
  for (const { key, remove } of filters) {
    const next = validateAppSearch({ ...search, ...remove });
    expect([next.c, next.t]).toEqual([12, 3]);
    expect(appliedConversationFilters(next, now)).toEqual(
      filters.filter((filter) => filter.key !== key),
    );
  }
  expect(appliedConversationFilters({ to: search.to }, now).map(({ label }) => label)).toEqual([
    '日期：不限开始 至 2026-01-03',
  ]);
  expect(appliedConversationFilters({ c: 12, t: 3 }, now)).toEqual([]);
});

test('a clock change at local midnight stays within each selected calendar day', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'America/Sao_Paulo';
  try {
    const from = Date.parse('2018-11-04T03:00:00Z');
    const to = Date.parse('2018-11-05T02:00:00Z') - 1;
    const now = new Date('2018-11-04T14:00:00Z');
    expect(customDates('2018-11-04', '2018-11-04')).toEqual({ from, to });
    expect(recentDays(1, now)).toEqual({ from, to });
    expect(recentDays(30, now)).toEqual({ from: Date.parse('2018-10-06T03:00:00Z'), to });
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

const turn = (turnIndex: number, extra: Partial<TurnSummary> = {}): TurnSummary => ({
  turnIndex,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  inputTotalTokens: null,
  chargeUsd: null,
  recordId: turnIndex,
  requestId: `req-${turnIndex}`,
  receivedAt: turnIndex * 1000,
  model: 'synthetic-model',
  inputTokens: 1,
  outputTokens: 1,
  charge: null,
  durationMs: null,
  failed: false,
  truncated: false,
  linkRule: null,
  contextReset: null,
  media: false,
  ...extra,
});

test('transcript folds fragments by turn, applies resets and never repeats or skips text', () => {
  const fragments: Fragment[] = [
    { type: 'turn', turn: turn(1) },
    {
      type: 'message',
      messageId: 'm1',
      turnIndex: 1,
      side: 'input',
      kind: 'user',
      partCount: 1,
    },
    {
      type: 'chunk',
      messageId: 'm1',
      partIndex: 0,
      partKind: 'text',
      offset: 0,
      text: 'hello ',
      nextOffset: 6,
      partTotal: 11,
      continuation: 'c1',
    },
    // A repeated page must not duplicate text.
    {
      type: 'chunk',
      messageId: 'm1',
      partIndex: 0,
      partKind: 'text',
      offset: 0,
      text: 'hello ',
      nextOffset: 6,
      partTotal: 11,
      continuation: 'c1',
    },
    { type: 'reset', turnIndex: 2, reason: 'window_changed' },
    { type: 'turn', turn: turn(2) },
    {
      type: 'message',
      messageId: 'm2',
      turnIndex: 2,
      side: 'input',
      kind: 'media',
      media: { label: 'image/png · 118 KB' },
      partCount: 0,
    },
  ];
  const turns = buildTranscript(fragments);
  expect(turns.map((view) => view.turn.turnIndex)).toEqual([1, 2]);
  expect(turns[1]?.reset).toBe('window_changed');
  const message = turns[0]?.messages[0] as MessageView;
  expect(message.parts[0]?.text).toBe('hello ');
  expect(message.parts[0]?.continuation).toBe('c1');
  // A gap is rejected; the exact continuation is accepted and ends the part.
  expect(
    appendChunk(message, {
      partIndex: 0,
      offset: 7,
      text: 'x',
      nextOffset: null,
      partTotal: 11,
      continuation: null,
    }),
  ).toBe(false);
  expect(
    appendChunk(message, {
      partIndex: 0,
      offset: 6,
      text: 'world',
      nextOffset: null,
      partTotal: 11,
      continuation: null,
    }),
  ).toBe(true);
  expect(message.parts[0]?.text).toBe('hello world');
  expect(message.parts[0]?.continuation).toBeNull();
});

test('request-scoped query clients do not share private data', () => {
  const first = createDashboardQueryClient();
  const second = createDashboardQueryClient();
  first.setQueryData(['metrics'], { records: 1 });
  expect(second.getQueryData(['metrics'])).toBeUndefined();
  first.clear();
  second.clear();
});

test('conversation sort is a URL param for the conversation list only', () => {
  expect(validateAppSearch({ sort: 'cost' })).toEqual({ sort: 'cost' });
  // Absent means most recent; any other value falls back to absent.
  expect(validateAppSearch({ sort: 'recent' })).toEqual({});
  expect(validateAppSearch({ sort: 1 })).toEqual({});
  const search = validateAppSearch({ sort: 'cost', user: 'u' });
  expect(listParams(search, null, conversationFilterKeys).get('sort')).toBe('cost');
  expect(listParams(search, null, requestFilterKeys).has('sort')).toBe(false);
  // Sorting is not a filter: it never turns on "clear filters" or the filtered empty state.
  expect(hasFilters(validateAppSearch({ sort: 'cost' }))).toBe(false);
});

test('list requests carry sort=cost only to the conversation endpoint', async () => {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ rows: [], cursor: null }), { status: 200 });
  }) as typeof fetch;
  const client = createDashboardQueryClient();
  try {
    const sorted = validateAppSearch({ sort: 'cost', user: 'u' });
    await client.fetchQuery(conversationsQuery(sorted));
    await client.fetchQuery(requestsQuery(sorted));
    await client.fetchQuery(conversationsQuery(sorted, 'older'));
    await client.fetchQuery(conversationsQuery(sorted));
    await client.fetchQuery(conversationsQuery(validateAppSearch({ user: 'u' })));
  } finally {
    globalThis.fetch = original;
    client.clear();
  }
  expect(urls).toEqual([
    '/api/conversations?user=u&sort=cost',
    '/api/requests?user=u',
    '/api/conversations?user=u&sort=cost&cursor=older',
    '/api/conversations?user=u',
  ]);
  // Distinct sort orders never share a cache entry.
  expect(conversationsQuery(validateAppSearch({ sort: 'cost' })).queryKey).not.toEqual(
    conversationsQuery(validateAppSearch({})).queryKey,
  );
});

test('interaction pages open directly at a request, the start or the latest group', async () => {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(
      JSON.stringify({
        interactions: [],
        cursor: null,
        nextCursor: null,
        anchor: null,
        fragments: [],
        turns: [],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const client = createDashboardQueryClient();
  try {
    await client.fetchInfiniteQuery(interactionsQuery(4, initialStart(undefined), 'latest'));
    await client.fetchInfiniteQuery(interactionsQuery(4, initialStart(12), 'anchor'));
    await client.fetchInfiniteQuery(interactionsQuery(4, { kind: 'top' }, 'start'));
    await client.fetchInfiniteQuery(interactionStepsQuery(4, 8, 12));
    await client.fetchInfiniteQuery(interactionStepsQuery(4, 8));
    await client.fetchInfiniteQuery(interactionRequestsQuery(4, 8));
    await client.fetchInfiniteQuery(interactionRequestEvidenceQuery(4, 8, 12, 'input'));
    await client.fetchInfiniteQuery(interactionRequestEvidenceQuery(4, 8, 12, 'history'));
    await client.fetchInfiniteQuery(fragmentsQuery(4));
  } finally {
    globalThis.fetch = original;
    client.clear();
  }
  expect(urls).toEqual([
    '/api/conversations/4/interactions?',
    '/api/conversations/4/interactions?anchor=12',
    '/api/conversations/4/interactions?start=first',
    '/api/conversations/4/steps?interaction=8&view=process&anchor=12',
    '/api/conversations/4/steps?interaction=8&view=process',
    '/api/conversations/4/steps?interaction=8&view=requests',
    '/api/conversations/4/steps?interaction=8&turn=12&view=input',
    '/api/conversations/4/steps?interaction=8&turn=12&view=history',
    '/api/conversations/4/fragments?',
  ]);
});

test('interaction pagination preserves both neighboring windows and the exact anchor', async () => {
  const summary = (id: number): InteractionSummary => ({
    id,
    firstTurn: id * 10,
    firstAt: 0,
    lastAt: 0,
    stepCount: 5,
    hasProcess: true,
    failed: false,
    messages: [],
    messageCursor: null,
  });
  const responses = {
    before: { interactions: [summary(1)], cursor: null, nextCursor: 'reopen-newer', anchor: null },
    after: { interactions: [summary(3)], cursor: 'reopen-older', nextCursor: null, anchor: null },
    anchor: {
      interactions: [summary(2)],
      cursor: 'before',
      nextCursor: 'after',
      anchor: { interactionId: 2, turnIndex: 24 },
    },
  };
  const original = globalThis.fetch;
  const client = createDashboardQueryClient();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const target = new URL(String(input), 'http://test').searchParams.get('cursor') ?? 'anchor';
    if (target in responses) return Response.json(responses[target as keyof typeof responses]);
    return new Response(null, { status: 400 });
  }) as typeof fetch;
  const observer = new InfiniteQueryObserver(
    client,
    interactionsQuery(4, initialStart(24), 'walk'),
  );
  try {
    const initial = await observer.refetch();
    expect(initial.data?.pages[0]?.anchor).toEqual({ interactionId: 2, turnIndex: 24 });
    await observer.fetchPreviousPage();
    const result = await observer.fetchNextPage();
    expect(
      result.data?.pages.flatMap((page) => page.interactions.map((group) => group.id)),
    ).toEqual([1, 2, 3]);
    expect(result.data?.pages[1]?.anchor).toEqual({ interactionId: 2, turnIndex: 24 });
    expect(result.hasPreviousPage).toBe(false);
    expect(result.hasNextPage).toBe(false);
  } finally {
    observer.destroy();
    client.clear();
    globalThis.fetch = original;
  }
});

test('closing either reader preserves the list and its page cache key', () => {
  const filters = { user: 'alice', model: 'test', sort: 'cost' as const, from: 100, to: 200 };
  const selected = { ...openAt(filters, 3, 4), focus: 'interaction' as const };
  expect(closeReader(selected)).toEqual(filters);
  expect(conversationsQuery(closeReader(selected), 'page2').queryKey).toEqual(
    conversationsQuery(selected, 'page2').queryKey,
  );
  const request = { tab: 'requests' as const, status: 'error' as const, token: 'key' };
  expect(closeReader({ ...request, r: 5 })).toEqual(request);
});
