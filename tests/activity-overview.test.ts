import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ActivityOverviewHeatmap,
  ActivityOverviewKeys,
  ActivityOverviewUsers,
} from '../src/activity-overview-contracts';
import type { Envelope } from '../src/contracts';
import { API_RESPONSE_MAX_BYTES, MAX_ACTIVITY_TIMESTAMP } from '../src/conversation-contracts';
import { activityOverviewHttp } from '../src/server/activity-overview';
import { Ledger } from '../src/server/storage';

const fixtures: { store: Ledger; directory: string }[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-activity-overview-'));
  const store = new Ledger({
    database: join(directory, 'ledger.sqlite'),
    maxStorageBytes: 128 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'primary',
    maintenanceMs: 30_000,
  });
  fixtures.push({ store, directory });
  return store;
}

afterEach(() => {
  for (const { store, directory } of fixtures.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

interface RequestOptions {
  source?: string;
  userId?: string | null;
  username?: string;
  tokenId?: string | null;
  keyName?: string;
  format?: string;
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
    format = 'openai',
  }: RequestOptions = {},
) {
  const envelope: Envelope = {
    version: 1,
    upload_id: crypto.randomUUID(),
    source,
    context: { format, model: 'synthetic-model' },
    report: {
      requestId: crypto.randomUUID(),
      user: { id: userId, username },
      token: { id: tokenId, name: keyName, key: 'raw-gateway-key-must-not-appear' },
      request: { body: { messages: [{ role: 'user', content: 'question' }] } },
      response: {
        status: 200,
        body: {
          choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
        },
      },
    },
  };
  store.config.source = source;
  await store.ingest(Buffer.from(JSON.stringify(envelope)), { receivedAt: Date.parse(iso) });
}

const range = {
  from: String(Date.parse('2026-10-26T13:10:00.000Z')),
  to: String(Date.parse('2026-11-09T14:10:00.000Z')),
  zone: 'America/New_York',
};
const user = { source: 'primary', userId: '10' };

function activity(store: Ledger, params: Record<string, string>, authenticated = true) {
  const headers = authenticated
    ? {
        authorization: `Basic ${Buffer.from(`${store.config.adminUser}:${store.config.adminPassword}`).toString('base64')}`,
      }
    : undefined;
  return activityOverviewHttp(
    new Request(`http://local/api/activity?${new URLSearchParams({ ...range, ...params })}`, {
      headers,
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
  return { date, hours };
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

  expect(await boundedResponse<ActivityOverviewUsers>(activity(store, { view: 'users' }))).toEqual({
    items: [
      { source: 'primary', userId: '10', label: 'Same name' },
      { source: 'primary', userId: null, label: '未知用户' },
      { source: 'primary', userId: '11', label: 'Same name' },
      { source: 'secondary', userId: '10', label: 'Same name' },
    ],
    cursor: null,
  });
  expect(
    await boundedResponse<ActivityOverviewKeys>(activity(store, { view: 'keys', ...user })),
  ).toEqual({
    items: [
      { tokenId: null, label: '未知 Key' },
      { tokenId: '20', label: 'Same Key' },
      { tokenId: '21', label: 'Same Key' },
    ],
    cursor: null,
  });

  const heatmap = (scope: Record<string, string> = {}) =>
    boundedResponse<ActivityOverviewHeatmap>(
      activity(store, { view: 'heatmap', ...user, ...scope }),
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

  const userPage = await boundedResponse<ActivityOverviewUsers>(activity(store, { view: 'users' }));
  expect(userPage.items).toHaveLength(50);
  const userTail = await boundedResponse<ActivityOverviewUsers>(
    activity(store, { view: 'users', cursor: userPage.cursor! }),
  );
  expect(userTail.cursor).toBeNull();
  expect([...userPage.items, ...userTail.items].map(({ userId }) => userId)).toEqual([
    ...[...users].reverse(),
    '10',
  ]);

  const keyPage = await boundedResponse<ActivityOverviewKeys>(
    activity(store, { view: 'keys', ...user }),
  );
  expect(keyPage.items).toHaveLength(50);
  const keyTail = await boundedResponse<ActivityOverviewKeys>(
    activity(store, { view: 'keys', ...user, cursor: keyPage.cursor! }),
  );
  expect(keyTail.cursor).toBeNull();
  expect([...keyPage.items, ...keyTail.items].map(({ tokenId }) => tokenId)).toEqual(
    [...keys].reverse(),
  );
  expect(activity(store, { view: 'keys', ...user, cursor: userPage.cursor! }).status).toBe(400);
  expect(
    activity(store, { view: 'keys', ...user, userId: 'user1', cursor: keyPage.cursor! }).status,
  ).toBe(400);

  expect(activity(store, { view: 'users', zone: 'UTC', cursor: userPage.cursor! }).status).toBe(
    400,
  );
});

test('overview authenticates all views and rejects invalid filters', async () => {
  const store = fixture();
  for (const view of ['users', 'keys', 'heatmap']) {
    const response = activity(store, { view }, false);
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
    { view: 'heatmap', ...user, userId: ' ' },
    { view: 'heatmap', ...user, cursor: 'invalid' },
    { view: 'heatmap', ...user, weekday: '0' },
    { view: 'heatmap', ...user, hour: '9' },
    { view: 'heatmap', ...user, limit: '2' },
    { view: 'requests', ...user, weekday: '0', hour: '9' },
    {
      view: 'heatmap',
      ...user,
      from: String(MAX_ACTIVITY_TIMESTAMP),
      to: String(MAX_ACTIVITY_TIMESTAMP + 1),
    },
  ];
  for (const filters of invalidFilters) {
    const response = activity(store, filters);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const empty = await boundedResponse<ActivityOverviewHeatmap>(
    activity(store, {
      view: 'heatmap',
      ...user,
      from: String(MAX_ACTIVITY_TIMESTAMP),
      to: String(MAX_ACTIVITY_TIMESTAMP),
    }),
  );
  expect(empty).toEqual({ days: [] });
});
