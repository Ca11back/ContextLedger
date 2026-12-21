import { expect, test } from 'bun:test';
import type {
  ActivityOverviewConversations,
  ActivityOverviewHeatmap,
  ActivityOverviewKeys,
  ActivityOverviewUsers,
} from '../src/activity-overview-contracts';
import type { ArchivedCost } from '../src/archived-cost-contracts';
import type { Envelope, JsonObject } from '../src/contracts';
import {
  API_RESPONSE_MAX_BYTES,
  type InteractionList,
  MAX_ACTIVITY_TIMESTAMP,
} from '../src/conversation-contracts';
import { activityOverviewHttp } from '../src/server/activity-overview';
import { type ActivityDb, activityDays, activityRange } from '../src/server/activity-time';
import { conversationHttp } from '../src/server/conversation-api';
import { Ledger } from './support/postgres';

function fixture() {
  const store = new Ledger({
    database: crypto.randomUUID(),
    maxStorageBytes: 128 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'primary',
    maintenanceMs: 30_000,
  });
  return store;
}

interface RequestOptions {
  source?: string;
  userId?: string | null;
  username?: string;
  tokenId?: string | null;
  keyName?: string;
  thread?: string;
  trigger?: string;
  question?: string;
  usage?: JsonObject;
  cost?: JsonObject;
  format?: string;
  startedAt?: number | string;
}

async function insert(
  store: Ledger,
  iso: string,
  {
    source = 'primary',
    userId = '10',
    username = 'Same name',
    tokenId = '20',
    keyName = 'Same Key',
    thread,
    trigger,
    question = 'question',
    usage,
    cost,
    format = thread ? 'openai_responses' : 'openai',
    startedAt,
  }: RequestOptions = {},
) {
  const message = { role: 'user', content: question };
  const receivedAt = Date.parse(iso);
  const envelope: Envelope = {
    version: 2,
    upload_id: crypto.randomUUID(),
    source,
    context: { format, model: 'synthetic-model' },
    report: {
      requestId: crypto.randomUUID(),
      startedAt,
      user: { id: userId, username },
      token: { id: tokenId, name: keyName },
      usage,
      cost,
      request: {
        body: thread
          ? {
              input: [message],
              client_metadata: {
                'x-codex-turn-metadata': JSON.stringify({
                  thread_id: thread,
                  turn_trigger: trigger,
                  turn_id: crypto.randomUUID(),
                }),
              },
            }
          : { messages: [message] },
      },
      response: {
        status: 200,
        body: thread
          ? {
              id: crypto.randomUUID(),
              status: 'completed',
              output: [{ role: 'assistant', type: 'message', content: 'answer' }],
            }
          : {
              choices: [
                { message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' },
              ],
            },
      },
    },
  };
  store.config.source = source;
  const { id } = await store.ingest(Buffer.from(JSON.stringify(envelope)), { receivedAt });
  const row = (await store.db
    .query<{ conversationId: number | null; turnIndex: number | null }, [number]>(
      'SELECT conversation_id AS "conversationId",turn_index AS "turnIndex" FROM requests WHERE id=?',
    )
    .get(id))!;
  return { ...row, receivedAt };
}

async function insertConversation(store: Ledger, iso: string, options?: RequestOptions) {
  const { conversationId, turnIndex, receivedAt } = await insert(store, iso, options);
  if (conversationId === null || turnIndex === null) throw new Error('Expected a request step');
  return { conversationId, turnIndex, receivedAt };
}

const range = {
  from: String(Date.parse('2026-10-26T13:10:00.000Z')),
  to: String(Date.parse('2026-11-09T14:10:00.000Z')),
  zone: 'America/New_York',
};
const user = { source: 'primary', userId: '10' };
const adminHeaders = {
  authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
};

async function activity(
  store: Ledger,
  params: Record<string, string> | URLSearchParams,
  authenticated = true,
) {
  const query =
    params instanceof URLSearchParams ? params : new URLSearchParams({ ...range, ...params });
  return await activityOverviewHttp(
    new Request(`http://local/api/activity?${query}`, {
      headers: authenticated ? adminHeaders : undefined,
    }),
    store,
  );
}

async function boundedResponse<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.text();
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(API_RESPONSE_MAX_BYTES);
  expect(body).not.toContain('raw-gateway-key-must-not-appear');
  return JSON.parse(body) as T;
}

function activityDay(date: string, ...counts: [hour: number, count: number][]) {
  const hours = Array<number>(24).fill(0);
  for (const [hour, count] of counts) hours[hour] = count;
  return { date, hours, fallbackHours: [...hours] };
}

function archived(
  requestCount: number,
  quota: [total: number | null, known: number] = [null, 0],
  usd: [total: number | null, known: number] = [null, 0],
): ArchivedCost {
  return {
    requestCount,
    quota: { total: quota[0], knownCount: quota[1], missingCount: requestCount - quota[1] },
    usd: { total: usd[0], knownCount: usd[1], missingCount: requestCount - usd[1] },
  };
}

test('activity overview scopes users and Keys and tallies sparse local dates and repeated hours', async () => {
  const store = fixture();
  await insert(store, '2026-10-26T13:09:59.999Z', { tokenId: '22', keyName: 'Before range' });
  await insert(store, '2026-10-26T13:10:00.000Z');
  await insert(store, '2026-10-26T13:10:00.000Z');
  await insert(store, '2026-11-01T05:15:00.000Z');
  await insert(store, '2026-11-01T06:15:00.000Z');
  await insert(store, '2026-11-02T04:59:59.999Z');
  await insert(store, '2026-11-02T05:00:00.000Z');
  await insert(store, '2026-11-02T14:10:00.000Z', {
    tokenId: '21',
    format: 'image',
  });
  await insert(store, '2026-11-09T14:10:00.000Z');
  await insert(store, '2026-11-09T14:10:00.001Z', { tokenId: '22', keyName: 'Outside range' });
  await insert(store, '2026-11-02T14:10:00.000Z', { source: 'secondary' });
  await insert(store, '2026-11-02T14:10:00.000Z', { userId: '11' });
  await insert(store, '2026-11-02T14:10:00.000Z', { userId: null, username: 'Unverified A' });
  await insert(store, '2026-11-02T14:10:00.000Z', { userId: null, username: 'Unverified B' });
  await insert(store, '2026-11-02T14:10:00.000Z', { tokenId: null, keyName: 'Unverified A' });
  await insert(store, '2026-11-03T14:10:00.000Z', { tokenId: null, keyName: 'Unverified B' });
  store.restore = () => {
    throw new Error('overview must only read indexed request metadata');
  };

  expect(
    await boundedResponse<ActivityOverviewUsers>(await activity(store, { view: 'users' })),
  ).toEqual({
    items: [
      { source: 'primary', userId: '10', label: 'Same name' },
      { source: 'primary', userId: null, label: '未知用户' },
      { source: 'primary', userId: '11', label: 'Same name' },
      { source: 'secondary', userId: '10', label: 'Same name' },
    ],
    cursor: null,
  });
  expect(
    await boundedResponse<ActivityOverviewKeys>(await activity(store, { view: 'keys', ...user })),
  ).toEqual({
    items: [
      { tokenId: null, label: '未知 Key', cost: archived(2) },
      { tokenId: '20', label: 'Same Key', cost: archived(7) },
      { tokenId: '21', label: 'Same Key', cost: archived(1) },
    ],
    cursor: null,
  });

  const heatmap = async (scope: Record<string, string> = {}) =>
    boundedResponse<ActivityOverviewHeatmap>(
      await activity(store, { view: 'heatmap', ...user, ...scope }),
    );
  const beforeChange = activityDay('2026-10-26', [9, 2]);
  const changeDay = activityDay('2026-11-01', [1, 2], [23, 1]);
  const lastDay = activityDay('2026-11-09', [9, 1]);
  expect(await heatmap()).toEqual({
    days: [
      beforeChange,
      changeDay,
      activityDay('2026-11-02', [0, 1], [9, 2]),
      activityDay('2026-11-03', [9, 1]),
      lastDay,
    ],
  });
  expect(await heatmap({ tokenId: '20' })).toEqual({
    days: [beforeChange, changeDay, activityDay('2026-11-02', [0, 1]), lastDay],
  });
  expect(await heatmap({ tokenId: '21' })).toEqual({ days: [activityDay('2026-11-02', [9, 1])] });
  expect(await heatmap({ tokenId: '' })).toEqual({
    days: [activityDay('2026-11-02', [9, 1]), activityDay('2026-11-03', [9, 1])],
  });
  expect(await heatmap({ userId: '' })).toEqual({ days: [activityDay('2026-11-02', [9, 2])] });
  expect(await heatmap({ userId: '11' })).toEqual({ days: [activityDay('2026-11-02', [9, 1])] });
  expect(await heatmap({ source: 'secondary' })).toEqual({
    days: [activityDay('2026-11-02', [9, 1])],
  });
  expect(await heatmap({ tokenId: '22' })).toEqual({ days: [] });
  expect(await heatmap({ from: range.to, zone: 'Asia/Kathmandu' })).toEqual({
    days: [activityDay('2026-11-09', [19, 1])],
  });
});

test('overview selector pages stay within the JSON budget and retain exact positions', async () => {
  const store = fixture();
  const date = '2026-11-02T14:10:00.000Z';
  const keys = Array.from({ length: 51 }, (_, index) => `key${index}`);
  const users = Array.from({ length: 51 }, (_, index) => `user${index}`);
  for (const tokenId of keys) await insert(store, date, { tokenId, format: 'image' });
  for (const userId of users) await insert(store, date, { userId, format: 'image' });

  const userPage = await boundedResponse<ActivityOverviewUsers>(
    await activity(store, { view: 'users' }),
  );
  expect(userPage.items).toHaveLength(50);
  const userTail = await boundedResponse<ActivityOverviewUsers>(
    await activity(store, { view: 'users', cursor: userPage.cursor! }),
  );
  expect(userTail.cursor).toBeNull();
  expect([...userPage.items, ...userTail.items].map(({ userId }) => userId)).toEqual([
    ...[...users].reverse(),
    '10',
  ]);

  const keyPage = await boundedResponse<ActivityOverviewKeys>(
    await activity(store, { view: 'keys', ...user }),
  );
  expect(keyPage.items).toHaveLength(50);
  const keyTail = await boundedResponse<ActivityOverviewKeys>(
    await activity(store, { view: 'keys', ...user, cursor: keyPage.cursor! }),
  );
  expect(keyTail.cursor).toBeNull();
  expect([...keyPage.items, ...keyTail.items].map(({ tokenId }) => tokenId)).toEqual(
    [...keys].reverse(),
  );
  const selected = await boundedResponse<ActivityOverviewKeys>(
    await activity(store, { view: 'keys', ...user, selectedTokenId: keys[0]! }),
  );
  expect(selected.items).toEqual(keyPage.items);
  expect(selected.selected).toEqual(keyTail.items.at(-1));
  expect((await activity(store, { view: 'keys', ...user, cursor: userPage.cursor! })).status).toBe(
    400,
  );
  expect(
    (await activity(store, { view: 'keys', ...user, userId: 'user1', cursor: keyPage.cursor! }))
      .status,
  ).toBe(400);

  expect(
    (await activity(store, { view: 'users', zone: 'UTC', cursor: userPage.cursor! })).status,
  ).toBe(400);
});

test('overview authenticates all views and rejects invalid filters', async () => {
  const store = fixture();
  for (const view of ['users', 'keys', 'heatmap', 'conversations']) {
    const response = await activity(store, { view }, false);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }

  const invalidFilters: Record<string, string>[] = [
    {},
    { view: 'unknown' },
    { view: 'users', from: '' },
    { view: 'users', from: '-1' },
    { view: 'users', from: '4.5' },
    { view: 'users', to: '1' },
    { view: 'users', to: String(Number(range.from) + 94 * 86_400_000) },
    { view: 'users', zone: 'Etc/Invalid' },
    { view: 'users', source: 'primary' },
    { view: 'users', cursor: 'invalid' },
    { view: 'keys', source: 'primary' },
    { view: 'keys', ...user, tokenId: '20' },
    { view: 'keys', ...user, costFrom: range.from },
    { view: 'keys', ...user, costTo: range.to },
    { view: 'keys', ...user, costFrom: range.to, costTo: range.from },
    { view: 'keys', ...user, costFrom: '1', costTo: range.to },
    { view: 'keys', ...user, selectedTokenId: ' ' },
    { view: 'heatmap', ...user, userId: ' ' },
    { view: 'heatmap', ...user, cursor: 'invalid' },
    { view: 'heatmap', ...user, weekday: '0' },
    { view: 'heatmap', ...user, hour: '9' },
    { view: 'heatmap', ...user, limit: '2' },
    { view: 'heatmap', ...user, sort: 'recent' },
    { view: 'requests', ...user, weekday: '0', hour: '9' },
    { view: 'conversations', userId: '10' },
    { view: 'conversations', source: 'primary' },
    { view: 'conversations', ...user, userId: ' ' },
    { view: 'conversations', ...user, tokenId: ' ' },
    { view: 'conversations', ...user, sort: 'price' },
    { view: 'conversations', ...user, sort: '' },
    { view: 'conversations', ...user, cursor: 'invalid' },
    { view: 'conversations', ...user, limit: '1' },
    {
      view: 'heatmap',
      ...user,
      from: String(MAX_ACTIVITY_TIMESTAMP),
      to: String(MAX_ACTIVITY_TIMESTAMP + 1),
    },
  ];
  for (const filters of invalidFilters) {
    const response = await activity(store, filters);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const duplicateSort = new URLSearchParams({
    ...range,
    view: 'conversations',
    ...user,
    sort: 'recent',
  });
  duplicateSort.append('sort', 'tokens');
  expect((await activity(store, duplicateSort)).status).toBe(400);
  const empty = await boundedResponse<ActivityOverviewHeatmap>(
    await activity(store, {
      view: 'heatmap',
      ...user,
      from: String(MAX_ACTIVITY_TIMESTAMP),
      to: String(MAX_ACTIVITY_TIMESTAMP),
    }),
  );
  expect(empty).toEqual({ days: [] });
});

test('conversation rankings apply inclusive receipt bounds, identity and Key filters and locate the latest match', async () => {
  const store = fixture();
  const first = '2026-11-01T04:00:00.000Z';
  const last = '2026-11-02T04:59:59.999Z';
  const usage = { promptTokens: 2, completionTokens: 3 };
  const root = await insertConversation(store, '2026-11-01T03:59:59.999Z', {
    thread: 'main',
    question: 'Conversation title',
    usage,
  });
  await insert(store, first, {
    thread: 'main',
    usage: { ...usage, inputTokensTotal: 20 },
  });
  await insert(store, '2026-11-01T05:15:00.000Z', { thread: 'main', usage });
  await insert(store, '2026-11-01T06:15:00.000Z', { thread: 'main', usage });
  await insert(store, last, { thread: 'main', usage });
  const anchor = await insertConversation(store, last, { thread: 'main', usage });
  await insert(store, '2026-11-01T08:00:00.000Z', { thread: 'main', usage });
  const after = await insertConversation(store, '2026-11-02T05:00:00.000Z', { thread: 'main' });
  const otherKey = await insertConversation(store, last, { thread: 'main', tokenId: '21', usage });
  const otherUser = await insertConversation(store, last, { thread: 'main', userId: '11', usage });
  const otherSource = await insertConversation(store, last, {
    thread: 'main',
    source: 'secondary',
    usage,
  });
  const unknownUser = await insertConversation(store, last, { userId: null, usage });
  const unknownKey = await insertConversation(store, last, { tokenId: null, usage });
  const standalone = await insert(store, last, { tokenId: null, format: 'image', usage });
  expect(standalone).toMatchObject({ conversationId: null, turnIndex: null });
  store.restore = () => {
    throw new Error('rankings must only read indexed request metadata');
  };
  const date = { from: String(Date.parse(first)), to: String(Date.parse(last)) };
  const get = async (scope: Record<string, string> = {}) =>
    boundedResponse<ActivityOverviewConversations>(
      await activity(store, { view: 'conversations', ...user, ...date, ...scope }),
    );
  const keyScoped = await get({ tokenId: '20' });
  expect(keyScoped).toEqual({
    cost: archived(6),
    items: [
      {
        conversationId: root.conversationId,
        title: 'Conversation title',
        lastAt: anchor.receivedAt,
        timeSource: 'received',
        turnIndex: anchor.turnIndex,
        requestCount: 6,
        missingUsageRequests: 0,
        totalTokens: 48,
        cost: archived(6),
      },
    ],
  });
  const reading = keyScoped.items[0]!;
  const interactions = await boundedResponse<InteractionList>(
    await conversationHttp(
      new Request(
        `http://local/api/conversations/${reading.conversationId}/interactions?anchor=${reading.turnIndex}`,
        { headers: adminHeaders },
      ),
      store,
      'interactions',
      String(reading.conversationId),
    ),
  );
  expect(interactions.anchor?.turnIndex).toBe(anchor.turnIndex);
  expect((await get()).items.map(({ conversationId }) => conversationId)).toEqual([
    unknownKey.conversationId,
    otherKey.conversationId,
    root.conversationId,
  ]);
  expect((await get({ userId: '11' })).items[0]?.conversationId).toBe(otherUser.conversationId);
  expect((await get({ source: 'secondary' })).items[0]?.conversationId).toBe(
    otherSource.conversationId,
  );
  expect((await get({ userId: '' })).items.map(({ conversationId }) => conversationId)).toEqual([
    unknownUser.conversationId,
  ]);
  expect((await get({ tokenId: '' })).items.map(({ conversationId }) => conversationId)).toEqual([
    unknownKey.conversationId,
  ]);
  expect(await get({ tokenId: 'invalid' })).toEqual({ items: [], cost: archived(0) });
  expect(
    await boundedResponse<ActivityOverviewHeatmap>(
      await activity(store, { view: 'heatmap', ...user, ...date, tokenId: '' }),
    ),
  ).toEqual({ days: [activityDay('2026-11-01', [23, 2])] });
  const full = await get({ from: range.from, to: range.to, tokenId: '20' });
  expect(full.items).toEqual([
    {
      ...reading,
      lastAt: after.receivedAt,
      turnIndex: after.turnIndex,
      requestCount: 8,
      missingUsageRequests: 1,
      totalTokens: 53,
      cost: archived(8),
    },
  ]);
});

test('overview buckets reported starts and retains missing usage, known zero and receipt fallback', async () => {
  const store = fixture();
  const startedAt = Date.parse('2026-11-01T05:15:00.000Z');
  const delayed = await insertConversation(store, '2026-11-02T11:00:00.000Z', {
    startedAt,
    usage: { promptTokens: 5 },
    cost: { quota: 0, usd: 0 },
  });
  await insert(store, '2026-11-01T06:15:00.000Z', {
    startedAt: 'invalid',
    usage: { completionTokens: 3 },
    cost: { quota: 6 },
  });
  const selectedDay = {
    from: String(startedAt),
    to: String(Date.parse('2026-11-01T06:15:00.000Z')),
  };
  const heatmap = async (metric: string) =>
    boundedResponse<ActivityOverviewHeatmap>(
      await activity(store, { view: 'heatmap', ...user, ...selectedDay, metric }),
    );
  const tokens = (await heatmap('tokens')).days[0]!;
  expect(tokens.date).toBe('2026-11-01');
  expect(tokens.hours[1]).toBe(2);
  expect(tokens.metricHours?.[1]).toBe(8);
  expect(tokens.missingHours?.[1]).toBe(2);
  expect(tokens.fallbackHours?.[1]).toBe(1);
  const usd = (await heatmap('usd')).days[0]!;
  expect(usd.metricHours?.[1]).toBe(0);
  expect(usd.missingHours?.[1]).toBe(1);
  const matched = await boundedResponse<ActivityOverviewConversations>(
    await activity(store, { view: 'conversations', ...user, ...selectedDay, sort: 'cost' }),
  );
  expect(
    matched.items.find(({ conversationId }) => conversationId === delayed.conversationId),
  ).toMatchObject({ lastAt: startedAt, timeSource: 'started' });
  expect((await activity(store, { view: 'heatmap', ...user, metric: 'input' })).status).toBe(400);
});

test('94 dense days keep high-precision hourly USD responses within the response budget', () => {
  const first = Date.UTC(2026, 8, 1);
  const cost = Number('1.2345678901234567e-300');
  const { clock } = activityRange(
    new URLSearchParams({
      from: String(first),
      to: String(first + 94 * 86400000 - 1),
      zone: 'UTC',
    }),
  );
  function* rows(): Iterable<ActivityDb> {
    for (let hour = 0; hour < 94 * 24; hour++) {
      const audit_at = first + hour * 3600000;
      yield { audit_at, report_started_at: audit_at, amount: cost, missing: 0 };
      yield { audit_at, report_started_at: null, amount: null, missing: 1 };
    }
  }
  const result = activityDays(clock, rows(), 'usd');
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(API_RESPONSE_MAX_BYTES);
  expect(result.days).toHaveLength(94);
  expect(result.days.at(-1)).toMatchObject({
    hours: Array<number>(24).fill(2),
    fallbackHours: Array<number>(24).fill(1),
    missingHours: Array<number>(24).fill(1),
  });
  for (const value of result.days.at(-1)!.metricHours!) {
    expect((value ?? 0) / cost).toBeCloseTo(1, 8);
  }
});

test('conversation rankings cap results and titles and rank partial and complete token sums together', async () => {
  const store = fixture();
  const date = '2026-11-01T05:15:00.000Z';
  const known = { promptTokens: 900, completionTokens: 100 };
  const oldest = await insert(store, date, { thread: 'known-older', usage: known });
  const title = '"'.repeat(119);
  const newer = await insert(store, date, { thread: 'known-newer', usage: known });
  await store.db
    .query('UPDATE conversations SET title=? WHERE id=?')
    .run(`${title}🧪${'x'.repeat(100_000)}`, newer.conversationId);
  const zero = await insert(store, date, { usage: { promptTokens: 0, completionTokens: 0 } });
  const missingInput = await insert(store, date, { usage: { completionTokens: 1_001 } });
  const missingOutput = await insert(store, date, { usage: { promptTokens: 999 } });
  const invalidOutput = await insert(store, date, {
    usage: { promptTokens: 2_000, completionTokens: -1 },
  });
  const empty = await insert(store, date);
  const get = async (sort?: string) =>
    boundedResponse<ActivityOverviewConversations>(
      await activity(store, { view: 'conversations', ...user, ...(sort ? { sort } : {}) }),
    );
  const recent = await get();
  expect(await get('recent')).toEqual(recent);
  expect(
    recent.items.map(({ conversationId, totalTokens, missingUsageRequests }) => [
      conversationId,
      totalTokens,
      missingUsageRequests,
    ]),
  ).toEqual([
    [empty.conversationId, null, 1],
    [invalidOutput.conversationId, 2_000, 1],
    [missingOutput.conversationId, 999, 1],
    [missingInput.conversationId, 1_001, 1],
    [zero.conversationId, 0, 0],
  ]);
  const byTokens = await get('tokens');
  expect(
    byTokens.items.map(({ conversationId, totalTokens, missingUsageRequests }) => [
      conversationId,
      totalTokens,
      missingUsageRequests,
    ]),
  ).toEqual([
    [invalidOutput.conversationId, 2_000, 1],
    [missingInput.conversationId, 1_001, 1],
    [newer.conversationId, 1_000, 0],
    [oldest.conversationId, 1_000, 0],
    [missingOutput.conversationId, 999, 1],
  ]);
  expect(byTokens.items[2]?.title).toBe(title);
});

test('archived costs share the selected receipt day, keep same-name Keys separate, and rank known quota', async () => {
  const store = fixture();
  const first = '2026-11-01T04:00:00.000Z';
  const last = '2026-11-02T04:59:59.999Z';
  const older = await insertConversation(store, first, { cost: { quota: 12, usd: 0.125 } });
  const newer = await insertConversation(store, last, { cost: { quota: 12 } });
  const zero = await insertConversation(store, last, { cost: { quota: 0, usd: 0 } });
  const onlyUsd = await insertConversation(store, last, { cost: { usd: 0.25 } });
  const missing = await insertConversation(store, first);
  await insert(store, last, { format: 'image', cost: { quota: 4, usd: 0.5 } });
  await insert(store, last, { tokenId: '21', cost: { quota: 9 } });
  await insert(store, last, { userId: '11', cost: { quota: 99 } });
  await insert(store, last, { source: 'different', cost: { quota: 999 } });
  await insert(store, '2026-11-02T05:00:00.000Z', { tokenId: '21', cost: { quota: 2 } });
  await insert(store, '2026-11-02T05:00:00.001Z', { tokenId: '22', cost: { usd: 1 } });

  const day = { from: String(Date.parse(first)), to: String(Date.parse(last)) };
  const ranking = async (scope: Record<string, string>) =>
    boundedResponse<ActivityOverviewConversations>(
      await activity(store, { view: 'conversations', ...user, ...scope, sort: 'cost' }),
    );
  const dayKey = await ranking({ ...day, tokenId: '20' });
  expect(dayKey.cost).toEqual(archived(6, [28, 4], [0.875, 4]));
  expect(dayKey.items.map((item) => [item.conversationId, item.cost])).toEqual([
    [newer.conversationId, archived(1, [12, 1])],
    [older.conversationId, archived(1, [12, 1], [0.125, 1])],
    [zero.conversationId, archived(1, [0, 1], [0, 1])],
    [onlyUsd.conversationId, archived(1, [null, 0], [0.25, 1])],
    [missing.conversationId, archived(1)],
  ]);
  expect((await ranking(day)).cost).toEqual(archived(7, [37, 5], [0.875, 4]));
  expect((await ranking({})).cost).toEqual(archived(9, [39, 6], [1.875, 5]));

  const dayKeys = await boundedResponse<ActivityOverviewKeys>(
    await activity(store, { view: 'keys', ...user, costFrom: day.from, costTo: day.to }),
  );
  expect(dayKeys.items).toEqual([
    { tokenId: '22', label: 'Same Key', cost: archived(0) },
    { tokenId: '21', label: 'Same Key', cost: archived(1, [9, 1]) },
    { tokenId: '20', label: 'Same Key', cost: dayKey.cost },
  ]);
});

test('unsafe quota or USD totals remain unavailable and unsafe quota sorts after known zero', async () => {
  const store = fixture();
  const date = '2026-11-01T05:15:00.000Z';
  const huge = Number.MAX_SAFE_INTEGER;
  const zero = await insertConversation(store, date, { cost: { quota: 0, usd: 0 } });
  const overflow = await insertConversation(store, date, {
    thread: 'overflows',
    cost: { quota: huge, usd: huge },
  });
  await insertConversation(store, date, { thread: 'overflows', cost: { quota: 1, usd: 1 } });
  const result = await boundedResponse<ActivityOverviewConversations>(
    await activity(store, { view: 'conversations', ...user, sort: 'cost' }),
  );
  expect(result.cost).toEqual(archived(3, [null, 3], [null, 3]));
  expect(result.items.map(({ conversationId, cost }) => [conversationId, cost])).toEqual([
    [zero.conversationId, archived(1, [0, 1], [0, 1])],
    [overflow.conversationId, archived(2, [null, 2], [null, 2])],
  ]);
});

test('conversation token rankings put complete and partial zero ahead of entirely unknown usage', async () => {
  const store = fixture();
  const date = '2026-11-01T05:15:00.000Z';
  const complete = await insertConversation(store, date, {
    usage: { promptTokens: 0, completionTokens: 0 },
  });
  const partial = await insertConversation(store, date, {
    usage: { promptTokens: 0, completionTokens: 0.5 },
  });
  const unknown = await insertConversation(store, date, {
    usage: { promptTokens: -1, completionTokens: Number.MAX_SAFE_INTEGER + 1 },
  });
  const result = await boundedResponse<ActivityOverviewConversations>(
    await activity(store, { view: 'conversations', ...user, sort: 'tokens' }),
  );
  expect(
    result.items.map(({ conversationId, totalTokens, missingUsageRequests }) => [
      conversationId,
      totalTokens,
      missingUsageRequests,
    ]),
  ).toEqual([
    [partial.conversationId, 0, 1],
    [complete.conversationId, 0, 0],
    [unknown.conversationId, null, 1],
  ]);
});

test('conversation rankings keep safely representable token sums and mark larger totals unknown', async () => {
  const store = fixture();
  const date = '2026-11-01T05:15:00.000Z';
  const max = Number.MAX_SAFE_INTEGER;
  const boundary = await insertConversation(store, date, {
    thread: 'safe-boundary',
    usage: { inputTokensTotal: max - 1, completionTokens: 0 },
  });
  await insert(store, date, {
    thread: 'safe-boundary',
    usage: { inputTokensTotal: 0, completionTokens: 1 },
  });
  const cumulativeOverflow = await insertConversation(store, date, {
    thread: 'cumulative-overflow',
    usage: { inputTokensTotal: max - 1, completionTokens: 0 },
  });
  await insert(store, date, {
    thread: 'cumulative-overflow',
    usage: { inputTokensTotal: 0, completionTokens: 2 },
  });
  const singleOverflow = await insertConversation(store, date, {
    usage: { inputTokensTotal: max, completionTokens: max },
  });
  const partialOverflow = await insertConversation(store, date, {
    thread: 'partial-overflow',
    usage: { inputTokensTotal: max },
  });
  await insert(store, date, { thread: 'partial-overflow', usage: { completionTokens: 1 } });
  const result = await boundedResponse<ActivityOverviewConversations>(
    await activity(store, { view: 'conversations', ...user, sort: 'tokens' }),
  );
  expect(
    result.items.map(({ conversationId, requestCount, totalTokens, missingUsageRequests }) => [
      conversationId,
      requestCount,
      totalTokens,
      missingUsageRequests,
    ]),
  ).toEqual([
    [boundary.conversationId, 2, max, 0],
    [partialOverflow.conversationId, 2, null, 2],
    [singleOverflow.conversationId, 1, null, 0],
    [cumulativeOverflow.conversationId, 2, null, 0],
  ]);
});

test('background work counts toward heatmaps and Key costs but never occupies a ranking slot', async () => {
  const store = fixture();
  const when = '2026-11-01T05:15:00.000Z';
  const chat = await insertConversation(store, when, {
    cost: { quota: 2, usd: 0.5 },
    usage: { promptTokens: 2, completionTokens: 1 },
  });
  await insertConversation(store, when, {
    thread: 'background',
    trigger: 'memory_consolidation',
    cost: { quota: 15, usd: 1 },
    usage: { promptTokens: 11, completionTokens: 6 },
  });
  for (const sort of ['recent', 'tokens', 'cost']) {
    const result = await boundedResponse<ActivityOverviewConversations>(
      await activity(store, { view: 'conversations', ...user, sort }),
    );
    expect(result.items.map((item) => item.conversationId)).toEqual([chat.conversationId]);
  }
  const keys = await boundedResponse<ActivityOverviewKeys>(
    await activity(store, { view: 'keys', ...user }),
  );
  expect(keys.items[0]!.cost).toEqual(archived(2, [17, 2], [1.5, 2]));
  const heatmap = await boundedResponse<ActivityOverviewHeatmap>(
    await activity(store, { view: 'heatmap', ...user, metric: 'tokens' }),
  );
  expect(heatmap.days[0]?.hours[1]).toBe(2);
  expect(heatmap.days[0]?.metricHours?.[1]).toBe(20);
});

test('all retained history spans sparse years, paginates in local days and excludes expired items', async () => {
  const store = fixture();
  const all = (view: string, extra: Record<string, string> = {}) =>
    activity(
      store,
      new URLSearchParams({
        view,
        zone: range.zone,
        span: 'all',
        ...(view !== 'users' && user),
        ...extra,
      }),
    );
  await insert(store, '2022-02-03T00:00:00Z', { tokenId: '25' });
  await insert(store, '2026-11-01T05:15:00Z');
  await insert(store, '2026-11-01T06:15:00Z');
  expect((await boundedResponse<ActivityOverviewUsers>(await all('users'))).items.length).toBe(1);
  expect((await boundedResponse<ActivityOverviewKeys>(await all('keys'))).items.length).toBe(2);
  expect(
    (await boundedResponse<ActivityOverviewConversations>(await all('conversations'))).cost
      .requestCount,
  ).toBe(3);
  const first = await boundedResponse<ActivityOverviewHeatmap>(await all('heatmap'));
  expect(first.days).toHaveLength(1);
  expect(first.days[0]!.hours[1]).toBe(2);
  expect(first.before).toBeNumber();
  const next = await boundedResponse<ActivityOverviewHeatmap>(
    await all('heatmap', { before: String(first.before) }),
  );
  expect(next.days.map((d) => d.date)).toEqual(['2022-02-02']);
  expect(next.before).toBeUndefined();
  expect((await all('heatmap', { from: '0' })).status).toBe(400);
  expect((await all('users', { span: 'forever' })).status).toBe(400);
  store.config.maxAgeDays = 90;
  await store.maintain(Date.parse('2026-11-03T00:00:00Z'));
  expect(
    (await boundedResponse<ActivityOverviewHeatmap>(await all('heatmap'))).before,
  ).toBeUndefined();
});

test('overview always works with a metadata-only archive and never reads content tables', async () => {
  const store = fixture();
  await insertConversation(store, '2026-11-01T04:00:00.000Z', { thread: 'metadata-only' });
  // Make any accidental payload lookup or object scan fail at the SQL boundary.
  await store.db.exec(
    'ALTER TABLE request_payloads RENAME TO hidden_payloads; ALTER TABLE objects RENAME TO hidden_objects',
  );
  for (const view of ['users', 'keys', 'heatmap', 'conversations']) {
    const result = await activity(store, { view, ...(view !== 'users' && user) });
    expect(result.status).toBe(200);
  }
});
