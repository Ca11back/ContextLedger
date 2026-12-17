import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Envelope } from '../src/contracts';
import {
  API_RESPONSE_MAX_BYTES,
  type ConversationActivity,
  type ConversationActivityTurns,
} from '../src/conversation-contracts';
import { conversationDetail, conversationHttp } from '../src/server/conversation-api';
import { Ledger } from '../src/server/storage';

const fixtures: { store: Ledger; directory: string }[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-activity-'));
  const store = new Ledger({
    database: join(directory, 'ledger.sqlite'),
    maxStorageBytes: 128 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 32 * 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'synthetic',
    maintenanceMs: 30000,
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

const user = (content: string) => ({ role: 'user', content });
async function insert(
  store: Ledger,
  received: string,
  input: { role: string; content: string }[],
  thread = 'main',
  parent?: string,
  evidence?: { startedAt?: number; usage?: Record<string, number>; cost?: Record<string, number> },
) {
  const receivedAt = Date.parse(received);
  const envelope: Envelope = {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: { format: 'openai_responses', model: 'model' },
    report: {
      requestId: crypto.randomUUID(),
      ...evidence,
      user: { id: 1, username: 'user' },
      token: { id: 2, name: 'token' },
      request: {
        body: {
          input,
          reasoning: { effort: 'high' },
          client_metadata: {
            'x-codex-turn-metadata': JSON.stringify({
              thread_id: thread,
              session_id: 'activity-session',
              parent_thread_id: parent,
            }),
          },
        },
      },
      response: {
        status: 200,
        body: {
          id: crypto.randomUUID(),
          status: 'completed',
          output: [{ role: 'assistant', type: 'message', content: 'answer' }],
        },
      },
    },
  };
  const { id } = await store.ingest(Buffer.from(JSON.stringify(envelope)), { receivedAt });
  const row = store.db
    .query<{ conversation_id: number; turn_index: number }, [number]>(
      'SELECT conversation_id,turn_index FROM requests WHERE id=?',
    )
    .get(id)!;
  return { id, conversationId: row.conversation_id, turnIndex: row.turn_index, receivedAt };
}

const range = {
  from: String(Date.parse('2026-11-01T03:59:59.999Z')),
  to: String(Date.parse('2026-11-02T04:59:59.999Z')),
  zone: 'America/New_York',
};
function activity(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams | Record<string, string> = range,
  authenticated = true,
) {
  const headers = authenticated
    ? { authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}` }
    : undefined;
  const url = `http://local/api/conversations/${conversationId}/activity?${new URLSearchParams(params)}`;
  return conversationHttp(new Request(url, { headers }), store, 'activity', String(conversationId));
}

async function boundedResponse<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.text();
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(API_RESPONSE_MAX_BYTES);
  return JSON.parse(body) as T;
}

test('activity buckets inclusive UTC bounds into local days and counts only retained own turns', async () => {
  const store = fixture();
  const root = await insert(store, '2026-11-01T03:59:59.999Z', [user('root')]);
  const history = [user('root'), { role: 'assistant', content: 'answer' }];
  const midnight = await insert(store, '2026-11-01T04:00:00.000Z', [...history, user('continue')]);
  const branch = await insert(store, '2026-11-01T05:15:00.000Z', [...history, user('branch')]);
  const child = await insert(store, '2026-11-01T05:15:00.000Z', [user('child')], 'child', 'main');
  const first = await insert(store, '2026-11-01T05:15:00.000Z', [user('first occurrence')]);
  const tie = await insert(store, '2026-11-01T05:15:00.000Z', [user('same timestamp')]);
  const second = await insert(store, '2026-11-01T06:15:00.000Z', [user('second occurrence')]);
  const edge = await insert(store, '2026-11-02T04:59:59.999Z', [user('last in range')]);
  await insert(store, '2026-11-01T03:59:59.998Z', [user('out of range before')]);
  await insert(store, '2026-11-02T05:00:00.000Z', [user('out of range after')]);
  const { conversationId } = root;
  expect(
    [midnight, first, tie, second, edge].every((row) => row.conversationId === conversationId),
  ).toBe(true);
  expect(conversationDetail(store, branch.conversationId).conversation.inheritedTurns).toBe(1);
  expect(conversationDetail(store, child.conversationId).subagentOf?.id).toBe(conversationId);
  store.restore = () => {
    throw new Error('activity must not restore request bodies');
  };

  const summary = await boundedResponse<ConversationActivity>(activity(store, conversationId));
  const previousDay = Array<number>(24).fill(0);
  previousDay[23] = 1;
  const changeDay = Array<number>(24).fill(0);
  changeDay[0] = 1;
  changeDay[1] = 3;
  changeDay[23] = 1;
  expect(summary.days).toEqual([
    { date: '2026-10-31', hours: previousDay, fallbackHours: previousDay },
    { date: '2026-11-01', hours: changeDay, fallbackHours: changeDay },
  ]);

  const params = { ...range, date: '2026-11-01', hour: '1', limit: '1' };
  const options = [first, tie, second];
  let cursor: string | null = null;
  for (const [index, { turnIndex, receivedAt }] of options.entries()) {
    const page: ConversationActivityTurns = await boundedResponse<ConversationActivityTurns>(
      activity(store, conversationId, { ...params, ...(cursor ? { cursor } : {}) }),
    );
    expect(page.turns).toEqual([
      {
        turnIndex,
        receivedAt,
        auditAt: receivedAt,
        timeSource: 'received',
        model: 'model',
        thinking: { effort: 'high' },
      },
    ]);
    cursor = page.cursor;
    if (index === 0) {
      expect(cursor).toBeString();
      for (const filter of [
        { date: '2026-10-31' },
        { zone: 'UTC' },
        { from: String(first.receivedAt) },
      ])
        expect(
          activity(store, conversationId, { ...params, ...filter, cursor: cursor! }).status,
        ).toBe(400);
      expect(activity(store, branch.conversationId, { ...params, cursor: cursor! }).status).toBe(
        400,
      );
    }
  }
  expect(cursor).toBeNull();

  const branchSummary = await boundedResponse<ConversationActivity>(
    activity(store, branch.conversationId),
  );
  expect(
    branchSummary.days.flatMap(({ hours }) => hours).reduce((sum, count) => sum + count, 0),
  ).toBe(1);
});

test('activity authenticates and rejects malformed calendar, range and cursor inputs', async () => {
  const store = fixture();
  const root = await insert(store, '2026-11-01T06:15:00.000Z', [user('root')]);
  const { conversationId, receivedAt } = root;
  const unauthorized = activity(store, conversationId, {}, false);
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get('cache-control')).toBe('no-store');
  expect(activity(store, conversationId + 100).status).toBe(404);

  for (const changes of [
    { from: '' },
    { from: '41.5' },
    { to: '1' },
    { to: String(Number(range.from) + 94 * 86_400_000) },
    { zone: '' },
    { zone: 'Etc/Invalid' },
    { date: '2026-11-01' },
    { hour: '1' },
    { date: '2026-02-30', hour: '1' },
    { date: '2026-11-01', hour: '24' },
    { date: '2026-11-01', hour: '1', cursor: 'invalid' },
    { cursor: 'invalid' },
  ]) {
    const params = new URLSearchParams(range);
    for (const [key, value] of Object.entries(changes)) params.set(key, value);
    const response = activity(store, conversationId, params);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }

  const timezone = { from: String(receivedAt), to: String(receivedAt), zone: 'Asia/Kathmandu' };
  const summary = await boundedResponse<ConversationActivity>(
    activity(store, conversationId, timezone),
  );
  expect(summary.days.map(({ date }) => date)).toEqual(['2026-11-01']);
  expect(summary.days[0]?.hours[12]).toBe(1);
  const empty = await boundedResponse<ConversationActivityTurns>(
    activity(store, conversationId, { ...timezone, date: '2026-11-01', hour: '13' }),
  );
  expect(empty).toEqual({ turns: [], cursor: null });
});

test('selected conversation metrics use request starts and retain incomplete hour evidence', async () => {
  const store = fixture();
  const startedAt = Date.parse('2026-11-01T05:15:00.000Z');
  const root = await insert(store, '2026-11-03T03:00:00.000Z', [user('root')], 'main', undefined, {
    startedAt,
    usage: { promptTokens: 0, completionTokens: 0 },
    cost: { quota: 0, usd: 0 },
  });
  const fallback = await insert(
    store,
    '2026-11-01T06:15:00.000Z',
    [user('follow-up')],
    'main',
    undefined,
    {
      usage: { promptTokens: 8 },
      cost: { usd: 0.25 },
    },
  );
  expect(fallback.conversationId).toBe(root.conversationId);
  const hour = (metric: string) =>
    boundedResponse<ConversationActivity>(
      activity(store, root.conversationId, { ...range, metric }),
    );
  const tokens = (await hour('tokens')).days[0]!;
  expect(tokens.hours[1]).toBe(2);
  expect(tokens.metricHours?.[1]).toBe(8);
  expect(tokens.missingHours?.[1]).toBe(1);
  expect(tokens.fallbackHours?.[1]).toBe(1);
  const quota = (await hour('quota')).days[0]!;
  expect(quota.metricHours?.[1]).toBe(0);
  expect(quota.missingHours?.[1]).toBe(1);
  const usd = (await hour('usd')).days[0]!;
  expect(usd.metricHours?.[1]).toBe(0.25);
  expect(usd.missingHours).toBeUndefined();
  const located = await boundedResponse<ConversationActivityTurns>(
    activity(store, root.conversationId, { ...range, date: '2026-11-01', hour: '1' }),
  );
  expect(located.turns).toMatchObject([
    {
      turnIndex: root.turnIndex,
      receivedAt: root.receivedAt,
      auditAt: startedAt,
      timeSource: 'started',
    },
    {
      turnIndex: fallback.turnIndex,
      receivedAt: fallback.receivedAt,
      auditAt: fallback.receivedAt,
      timeSource: 'received',
    },
  ]);
});
