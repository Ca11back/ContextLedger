import { expect, spyOn, test } from 'bun:test';
import type { Envelope } from '../src/contracts';
import type { ConversationList, Fragment, FragmentPage } from '../src/conversation-contracts';
import type { Config } from '../src/server/config';
import {
  boundedJson,
  boundedUploads,
  conversationDetail,
  conversationHttp,
  conversations,
  fragments,
  interactionSteps,
  lookup,
  relations,
  requestDetail,
  requests,
  textContinuation,
  turns,
} from '../src/server/conversation-api';
import { retainedPromptsSql } from '../src/server/conversation-previews';
import { LedgerError } from '../src/server/errors';
import {
  interactionMessages,
  interactionPresentation,
  interactions,
  timelineMessageIds,
} from '../src/server/interaction-api';
import { canonicalJson } from '../src/server/normalize';
import { backfillProcess } from '../src/server/process-index';
import { partialLoopFixtures } from './support/partial-fixtures';
import { Ledger } from './support/postgres';

function fixture() {
  const config: Config = {
    database: crypto.randomUUID(),
    maxStorageBytes: 128 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 32 * 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'synthetic',
    maintenanceMs: 30000,
  };
  const store = new Ledger(config);
  return store;
}
function envelope(
  input: unknown = [{ role: 'user', content: 'hello' }],
  output: unknown = [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
  ],
  body: Record<string, unknown> = {},
  format = 'openai_responses',
): Envelope {
  return {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: { format, model: 'model' },
    report: {
      requestId: 'gateway-id',
      user: { id: 1, username: 'user' },
      token: { id: 2, name: 'token' },
      usage: { promptTokens: 0, completionTokens: 0 },
      cost: { quota: 0 },
      request: { body: { input, ...body } },
      response: { status: 200, body: { id: crypto.randomUUID(), status: 'completed', output } },
    },
  };
}
async function insert(store: Ledger, env = envelope(), receivedAt?: number) {
  const { id } = await store.ingest(Buffer.from(JSON.stringify(env)), { receivedAt });
  const row = (await store.db
    .query<{ conversation_id: number | null; turn_index: number | null }, [number]>(
      'SELECT conversation_id,turn_index FROM requests WHERE id=?',
    )
    .get(id))!;
  return { id, conversation: row.conversation_id!, turn: row.turn_index! };
}
function withUsage(env: Envelope, usage: unknown, cost: unknown) {
  env.report.usage = usage;
  env.report.cost = cost;
  return env;
}
function bounded(value: unknown) {
  expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(65536);
}
async function error(action: () => unknown, status: number) {
  try {
    await action();
    throw new Error('expected API error');
  } catch (e) {
    expect(e).toBeInstanceOf(LedgerError);
    expect((e as LedgerError).status).toBe(status);
  }
}
async function remove(store: Ledger, id: number) {
  await store.db.transaction(() =>
    (store as unknown as { deleteRoot(id: number): Promise<void> }).deleteRoot(id),
  );
}
async function collect(store: Ledger, conversation: number, startTurn?: number) {
  const pages: FragmentPage[] = [];
  const all: Fragment[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const p = new URLSearchParams(
      cursor ? { cursor } : startTurn ? { startTurn: String(startTurn) } : {},
    );
    const page = await fragments(store, conversation, p);
    bounded(page);
    pages.push(page);
    all.push(...page.fragments);
    if (page.cursor) {
      expect(cursors.has(page.cursor)).toBe(false);
      cursors.add(page.cursor);
      expect(page.fragments.length).toBeGreaterThan(0);
    }
    cursor = page.cursor;
    if (pages.length > 100) throw new Error('non-advancing pagination');
  } while (cursor);
  return { pages, all };
}

test('every new endpoint authenticates independently and sends no-store on errors and success', async () => {
  const store = fixture();
  const root = await insert(store);
  for (const endpoint of [
    'conversations',
    'detail',
    'models',
    'branches',
    'subagents',
    'turns',
    'interactions',
    'steps',
    'fragments',
    'text',
    'requests',
    'request',
    'lookup',
  ] as const) {
    const response = await conversationHttp(
      new Request('http://local/?q=gateway-id'),
      store,
      endpoint,
      String(root.conversation),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    bounded(await response.json());
  }
  const response = await conversationHttp(
    new Request('http://local/', {
      headers: {
        authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
      },
    }),
    store,
    'conversations',
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  bounded(await response.json());
});

test('single-request metadata is authenticated, validates ids, and never restores evidence', async () => {
  const store = fixture();
  const root = await insert(store);
  const expected = (await requests(store, new URLSearchParams())).rows[0]!;
  const headers = {
    authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
  };
  store.restore = () => {
    throw new Error('request metadata must not restore evidence');
  };
  const response = await conversationHttp(
    new Request(`http://local/api/requests/${root.id}`, { headers }),
    store,
    'request',
    String(root.id),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual(expected);
  expect(expected).not.toHaveProperty('incompleteReason');
  expect(expected).not.toHaveProperty('completeness');
  expect(expected.search).toBeNull();
  expect(await requestDetail(store, root.id)).toEqual(expected);
  for (const invalid of ['', '0', '-1', '01', '1.5', '9007199254740992']) {
    const result = await conversationHttp(
      new Request('http://local/api/requests/invalid', { headers }),
      store,
      'request',
      invalid,
    );
    expect(result.status).toBe(400);
    expect(result.headers.get('cache-control')).toBe('no-store');
  }
  const missing = await conversationHttp(
    new Request('http://local/api/requests/999', { headers }),
    store,
    'request',
    '999',
  );
  expect(missing.status).toBe(404);
  expect(missing.headers.get('cache-control')).toBe('no-store');
  expect(await missing.json()).toEqual({ error: 'record_not_found' });
});

test('search projections serialize attached coordinates and fragment summaries at normalized item indexes', async () => {
  const store = fixture();
  const consumer = await insert(
    store,
    envelope(
      [
        { role: 'user', content: 'search request' },
        { type: 'function_call_output', call_id: 'call-search', output: 'result text' },
      ],
      undefined,
      { instructions: 'synthetic instructions' },
    ),
  );
  const search = await insert(store, envelope([], [], {}, 'openai_alpha_search'));
  const summary = { operations: [{ kind: 'search' as const, text: 'test query' }], resultCount: 3 };
  // Isolate API projection from evidence matching, which has separate integration tests.
  await store.db
    .query('UPDATE requests SET search_summary=? WHERE id=?')
    .run(JSON.stringify(summary), search.id);
  await store.db
    .query('INSERT INTO search_links VALUES(?,?,?,?,?)')
    .run(search.id, consumer.id, 2, 0, 'call-search');
  await store.db
    .query('UPDATE conversations SET search_count=1 WHERE id=?')
    .run(consumer.conversation);
  const restore = store.restore;
  store.restore = () => {
    throw new Error('metadata must not restore evidence');
  };
  expect((await requestDetail(store, search.id)).search).toEqual({
    ...summary,
    linked: { conversationId: consumer.conversation, turnIndex: consumer.turn },
  });
  expect((await requests(store, new URLSearchParams())).rows[0]!.search).toEqual(
    (await requestDetail(store, search.id)).search,
  );
  expect((await conversationDetail(store, consumer.conversation)).conversation.searchCount).toBe(1);
  store.restore = restore;
  const all = (await collect(store, consumer.conversation)).all;
  const header = all.find((f) => f.type === 'message' && f.messageId === `${consumer.id}:input:2`);
  expect(header?.type === 'message' && header.searches).toEqual([
    { recordId: search.id, ...summary },
  ]);
  expect(
    all
      .filter((f) => f.type === 'message' && f.searches)
      .map((f) => f.type === 'message' && f.kind),
  ).toEqual(['tool_result']);
});

test('maximal escaped search summaries page within the JSON byte limit without losing metadata', async () => {
  const store = fixture();
  const summary = {
    operations: Array.from({ length: 20 }, () => ({
      kind: 'search' as const,
      text: '\u0000'.repeat(200),
    })),
    resultCount: 0,
  };
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const row = await insert(store, envelope([], [], {}, 'openai_alpha_search'));
    ids.push(row.id);
    await store.db
      .query('UPDATE requests SET search_summary=? WHERE id=?')
      .run(JSON.stringify(summary), row.id);
  }
  const found: number[] = [];
  let cursor: string | null = null;
  do {
    const page = await requests(store, new URLSearchParams(cursor ? { cursor } : {}));
    bounded(page);
    expect(page.rows.length).toBeGreaterThan(0);
    expect(page.rows.length).toBeLessThan(5);
    for (const row of page.rows) {
      expect(row.search).toEqual({ ...summary, linked: null });
      found.push(row.recordId);
    }
    cursor = page.cursor;
  } while (cursor);
  expect(found).toEqual(ids.reverse());
  const consumer = await insert(
    store,
    envelope([
      { type: 'function_call_output', call_id: 'many-searches', output: 'synthetic output' },
    ]),
  );
  for (const [part, searchId] of ids.slice(0, 3).entries()) {
    await store.db
      .query('INSERT INTO search_links VALUES(?,?,?,?,?)')
      .run(searchId, consumer.id, 0, part, 'many-searches');
  }
  await error(
    async () => await fragments(store, consumer.conversation, new URLSearchParams()),
    413,
  );
});

test('request rows and step headers expose only observed failures and capture truncation', async () => {
  const store = fixture();
  for (const [status, truncated] of [
    [200, true],
    [503, false],
    [200, false],
  ] as const) {
    const env = envelope();
    env.report.response = { ...(env.report.response as object), status, truncated };
    const row = await insert(store, env);
    const expected = { failed: status >= 400, truncated };
    expect(await requestDetail(store, row.id)).toMatchObject(expected);
    expect((await turns(store, row.conversation, new URLSearchParams())).turns[0]).toMatchObject(
      expected,
    );
    const header = (await collect(store, row.conversation)).all.find((f) => f.type === 'turn');
    expect(header?.type === 'turn' && header.turn).toMatchObject(expected);
    expect(header?.type === 'turn' && header.turn).not.toHaveProperty('completeness');
    expect(header?.type === 'turn' && header.turn).not.toHaveProperty('incompleteReason');
  }
});

test('gateway report statistics project across Responses, Chat, Claude and Gemini views', async () => {
  const store = fixture();
  const cases = [
    {
      format: 'openai_responses',
      request: { input: [{ role: 'user', content: 'Responses input' }] },
      response: {
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
      },
      usage: {
        promptTokens: 100,
        completionTokens: 5,
        inputTokensTotal: 120,
        cacheTokens: 80,
        imageCacheTokens: 20,
        cacheWriteTokens: 30,
        cacheCreationTokens: 30,
        cacheCreationTokens12h: 20,
      },
      expected: { cacheReadTokens: 80, cacheWriteTokens: 30, inputTotalTokens: 120 },
    },
    {
      format: 'openai',
      request: { messages: [{ role: 'user', content: 'Chat input' }] },
      response: {
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
      },
      usage: {
        promptTokens: 100,
        completionTokens: 5,
        cacheTokens: 90,
        cacheCreationTokens: 30,
        cacheCreationTokens12h: 20,
      },
      expected: { cacheReadTokens: 90, cacheWriteTokens: 30, inputTotalTokens: 100 },
    },
    {
      format: 'claude',
      request: { messages: [{ role: 'user', content: 'Claude input' }] },
      response: {
        type: 'message',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
      },
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cacheTokens: 80,
        cacheCreationTokens: 15,
        cacheCreationTokens5m: 5,
        cacheCreationTokens1h: 15,
      },
      expected: { cacheReadTokens: 80, cacheWriteTokens: 20, inputTotalTokens: 110 },
    },
    {
      format: 'gemini',
      request: { contents: [{ role: 'user', parts: [{ text: 'Gemini input' }] }] },
      response: {
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      },
      usage: { promptTokens: 100, completionTokens: 5, cacheTokens: 75 },
      expected: { cacheReadTokens: 75, cacheWriteTokens: 0, inputTotalTokens: 100 },
    },
  ];
  for (const entry of cases) {
    const env = withUsage(envelope([], [], {}, entry.format), entry.usage, {
      quota: 75,
      usd: 0.015,
    });
    env.report.request = { body: entry.request };
    env.report.response = { status: 200, body: entry.response };
    const inserted = await insert(store, env);
    const expected = { ...entry.expected, chargeUsd: 0.015, charge: 75 };
    expect(
      (await requests(store, new URLSearchParams())).rows.find((r) => r.recordId === inserted.id),
    ).toMatchObject(expected);
    expect((await conversationDetail(store, inserted.conversation)).conversation).toMatchObject(
      expected,
    );
    expect(
      (await turns(store, inserted.conversation, new URLSearchParams())).turns[0],
    ).toMatchObject(expected);
    const header = (await collect(store, inserted.conversation)).all.find(
      (entry) => entry.type === 'turn',
    );
    expect(header?.turn).toMatchObject(expected);
  }
});

test('OpenAI and Gemini infer zero writes only from valid cache reads with every write field omitted', async () => {
  const store = fixture();
  const cases = [
    { format: 'openai', usage: { cacheTokens: 0 }, write: 0 },
    { format: 'openai_responses', usage: { cacheTokens: 25 }, write: 0 },
    { format: 'gemini', usage: { promptTokens: 100 }, write: null },
    { format: 'openai', usage: null, write: null },
    { format: 'openai', usage: { cacheTokens: 0, cacheWriteTokens: null }, write: null },
    {
      format: 'openai_responses',
      usage: { cacheTokens: 25, cacheCreationTokens12h: 5 },
      write: null,
    },
    { format: 'gemini', usage: { cacheTokens: '25' }, write: null },
    { format: 'claude', usage: { cacheTokens: 0 }, write: null },
  ];
  for (const { format, usage, write } of cases) {
    const { id } = await insert(store, withUsage(envelope([], [], {}, format), usage, null));
    const request = (await requests(store, new URLSearchParams())).rows.find(
      (row) => row.recordId === id,
    );
    expect(request?.cacheWriteTokens).toBe(write);
  }
});

test('usage preserves explicit zero, missing values and explicit totals from converted records', async () => {
  const store = fixture();
  const zero = await insert(
    store,
    withUsage(
      envelope(),
      { promptTokens: 0, cacheTokens: 0, cacheWriteTokens: 0 },
      { quota: 0, usd: 0 },
    ),
  );
  const unknown = await insert(
    store,
    withUsage(
      envelope([], [], {}, 'claude'),
      { promptTokens: 15, cacheTokens: 2, cacheCreationTokens12h: 1 },
      { quota: 30 },
    ),
  );
  const converted = await insert(
    store,
    withUsage(
      envelope([], [], {}, 'openai'),
      { promptTokens: 15, cacheTokens: 50, cacheCreationTokens: 10, inputTokensTotal: 75 },
      null,
    ),
  );
  const missing = await insert(store, withUsage(envelope([], [], {}, 'unknown'), null, null));
  const invalid = await insert(
    store,
    withUsage(
      envelope(),
      { promptTokens: -1, cacheTokens: 1.5, cacheWriteTokens: Number.MAX_SAFE_INTEGER + 1 },
      { usd: '0.01' },
    ),
  );
  const rows = (await requests(store, new URLSearchParams())).rows;
  expect(rows.find((r) => r.recordId === zero.id)).toMatchObject({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputTotalTokens: 0,
    chargeUsd: 0,
  });
  expect(rows.find((r) => r.recordId === unknown.id)).toMatchObject({
    cacheReadTokens: 2,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
  });
  expect(rows.find((r) => r.recordId === converted.id)).toMatchObject({
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    inputTotalTokens: 75,
    chargeUsd: null,
  });
  expect(rows.find((r) => r.recordId === missing.id)).toMatchObject({
    conversationId: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
  });
  expect(rows.find((r) => r.recordId === invalid.id)).toMatchObject({
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
  });
});

test('conversation usage totals count failed and superseded own turns and recover after unknown turns expire', async () => {
  const store = fixture();
  const user = { role: 'user', content: 'first input' };
  const assistant = { role: 'assistant', content: 'answer' };
  const next = { role: 'user', content: 'continue' };
  const measured = { promptTokens: 20, cacheTokens: 10, cacheWriteTokens: 2 };
  const root = await insert(store, withUsage(envelope([user]), measured, { quota: 100, usd: 0.1 }));
  const failure = withUsage(envelope([user, assistant, next]), measured, { quota: 200, usd: 0.2 });
  failure.report.error = { status: 502 };
  const fail = await insert(store, failure);
  const success = await insert(
    store,
    withUsage(envelope([user, assistant, next]), measured, { quota: 300, usd: 0.3 }),
  );
  const branch = await insert(
    store,
    withUsage(envelope([user, assistant, { ...next, content: 'edit' }]), measured, {
      quota: 400,
      usd: 0.4,
    }),
  );
  expect(fail.conversation).toBe(root.conversation);
  expect(success.conversation).toBe(root.conversation);
  expect((await turns(store, root.conversation, new URLSearchParams())).turns[1]).toMatchObject({
    failed: true,
    superseded: true,
  });
  const branchRow = (await conversationDetail(store, branch.conversation)).conversation;
  expect(branchRow).toMatchObject({
    ownTurns: 1,
    inheritedTurns: 1,
    cacheReadTokens: 10,
    cacheWriteTokens: 2,
    inputTotalTokens: 20,
    charge: 400,
    chargeUsd: 0.4,
    chargePartial: false,
    archivedCost: {
      requestCount: 1,
      quota: { total: 400, knownCount: 1, missingCount: 0 },
      usd: { total: 0.4, knownCount: 1, missingCount: 0 },
    },
  });

  const last = await insert(
    store,
    withUsage(
      envelope([user, assistant, next, assistant, { ...next, content: 'third input' }]),
      { promptTokens: 20 },
      { quota: 0 },
    ),
  );
  expect(last.conversation).toBe(root.conversation);
  const partial = (await conversationDetail(store, root.conversation)).conversation;
  expect(partial).toMatchObject({
    ownTurns: 4,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: 80,
    charge: 600,
    chargeUsd: null,
    chargePartial: true,
    archivedCost: {
      requestCount: 4,
      quota: { total: 600, knownCount: 4, missingCount: 0 },
      usd: { knownCount: 3, missingCount: 1 },
    },
  });
  expect(partial.archivedCost.usd.total).toBeCloseTo(0.6);
  await remove(store, last.id);
  const recovered = (await conversationDetail(store, root.conversation)).conversation;
  expect(recovered).toMatchObject({
    ownTurns: 3,
    cacheReadTokens: 30,
    cacheWriteTokens: 6,
    inputTotalTokens: 60,
    charge: 600,
    chargePartial: false,
  });
  expect(recovered.chargeUsd).toBeCloseTo(0.6);
  await remove(store, root.id);
  const trimmed = (await conversationDetail(store, root.conversation)).conversation;
  expect(trimmed).toMatchObject({
    ownTurns: 2,
    cacheReadTokens: 20,
    cacheWriteTokens: 4,
    inputTotalTokens: 40,
    charge: 500,
    chargePartial: false,
  });
  expect(trimmed.chargeUsd).toBeCloseTo(0.5);
});

test('retention clears rounding residue after the last known USD charge is removed', async () => {
  const store = fixture();
  const put = (usd: number | null) => {
    const env = envelope([{ role: 'user', content: crypto.randomUUID() }], undefined, {
      client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'retained-usage' }) },
    });
    env.report.cost = usd === null ? null : { quota: usd * 500_000, usd };
    return insert(store, env);
  };
  const a = await put(0.1);
  const b = await put(0.2);
  const unknown = await put(null);
  expect(unknown.conversation).toBe(a.conversation);
  await remove(store, a.id);
  await remove(store, b.id);
  expect((await conversationDetail(store, a.conversation)).conversation.chargeUsd).toBeNull();
  const zero = await put(0);
  expect(zero.conversation).toBe(a.conversation);
  await remove(store, unknown.id);
  expect((await conversationDetail(store, a.conversation)).conversation.chargeUsd).toBe(0);
});

test('whole-conversation archived costs recheck unsafe historical amounts without changing legacy fields', async () => {
  const store = fixture();
  const put = (cost: Record<string, number>) => {
    const env = envelope([{ role: 'user', content: crypto.randomUUID() }], undefined, {
      client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'unsafe-cost' }) },
    });
    env.report.cost = cost;
    return insert(store, env);
  };
  const root = await put({ quota: 12, usd: 0 });
  const unsafe = await put({ quota: 1e20, usd: 0.0625 });
  await put({ usd: -1e20 });
  expect(unsafe.conversation).toBe(root.conversation);
  const result = (await conversationDetail(store, root.conversation)).conversation;
  expect(result).toMatchObject({
    charge: null,
    chargeUsd: -1e20,
    archivedCost: {
      requestCount: 3,
      quota: { total: 12, knownCount: 1, missingCount: 2 },
      usd: { total: 0.0625, knownCount: 2, missingCount: 1 },
    },
  });
  expect((await conversations(store, new URLSearchParams())).rows[0]?.archivedCost).toEqual(
    result.archivedCost,
  );
});

test('cost pages order fractional quota ties, zero and unknown, and scope cursors to sort and filters', async () => {
  const store = fixture();
  const put = async (quota: number | null) => {
    const env = envelope([{ role: 'user', content: crypto.randomUUID() }]);
    env.report.cost = quota === null ? null : { quota, usd: quota / 500_000 };
    return (await insert(store, env)).conversation;
  };
  const high = await put(20.5);
  const olderTie = await put(10.5);
  const oldUnknown = await put(null);
  const zero = await put(0);
  const newerTie = await put(10.5);
  const newUnknown = await put(null);
  const seen: number[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ sort: 'cost', limit: '1' });
    if (cursor) params.set('cursor', cursor);
    const response = await conversationHttp(
      new Request(`http://local/api/conversations?${params}`, {
        headers: {
          authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
        },
      }),
      store,
      'conversations',
    );
    expect(response.status).toBe(200);
    const page: ConversationList = await response.json();
    expect(page.rows).toHaveLength(1);
    seen.push(page.rows[0]!.id);
    expect(seen.length).toBeLessThanOrEqual(6);
    cursor = page.cursor;
  } while (cursor);
  expect(seen).toEqual([high, newerTie, olderTie, zero, newUnknown, oldUnknown]);
  const recent = await conversations(store, new URLSearchParams({ limit: '1' }));
  const cost = await conversations(store, new URLSearchParams({ sort: 'cost', limit: '1' }));
  expect(recent.rows[0]?.id).toBe(newUnknown);
  await error(
    async () => await conversations(store, new URLSearchParams({ sort: 'expense' })),
    400,
  );
  await error(
    async () =>
      await conversations(store, new URLSearchParams({ sort: 'recent', cursor: cost.cursor! })),
    400,
  );
  await error(
    async () =>
      await conversations(store, new URLSearchParams({ sort: 'cost', cursor: recent.cursor! })),
    400,
  );
  await error(
    async () =>
      await conversations(
        store,
        new URLSearchParams({ sort: 'cost', user: 'someone', cursor: cost.cursor! }),
      ),
    400,
  );
});

test('lists preserve zero versus null, filters, opaque scope and deterministic order', async () => {
  const store = fixture();
  const a = await insert(store, envelope(), 0);
  const other = envelope([{ role: 'user', content: 'different' }]);
  other.report.cost = null;
  other.report.user = { id: 3, username: 'other' };
  const b = await insert(store, other, 1);
  const page = await conversations(store, new URLSearchParams({ limit: '1' }));
  expect(page.rows[0]!.id).toBe(b.conversation);
  expect(page.rows[0]!.charge).toBeNull();
  expect(page.cursor).toBeString();
  const next = await conversations(
    store,
    new URLSearchParams({ limit: '1', cursor: page.cursor! }),
  );
  expect(next.rows[0]!.id).toBe(a.conversation);
  expect(next.rows[0]!.charge).toBe(0);
  expect(next.rows[0]!.inputTokens).toBe(0);
  expect(next.cursor).toBeNull();
  expect(
    (await conversations(store, new URLSearchParams({ from: '0', to: '0' }))).rows.map((r) => r.id),
  ).toEqual([a.conversation]);
  expect(
    (
      await conversations(
        store,
        new URLSearchParams({ user: 'user', token: 'token', model: 'model' }),
      )
    ).rows.map((r) => r.id),
  ).toEqual([a.conversation]);
  await error(
    async () =>
      await conversations(store, new URLSearchParams({ user: 'other', cursor: page.cursor! })),
    400,
  );
  const invalidParams: Record<string, string>[] = [
    { limit: '0' },
    { limit: '51' },
    { from: '-1' },
    { from: '2', to: '1' },
    { status: 'future' },
    { status: 'complete' },
    { status: 'partial' },
    { kind: 'future' },
    { from: '1e3' },
    { user: '' },
  ];
  for (const params of invalidParams)
    await error(async () => await conversations(store, new URLSearchParams(params)), 400);
  const requestPage = await requests(store, new URLSearchParams({ limit: '1' }));
  expect(requestPage.rows.length).toBe(1);
  expect(requestPage.cursor).toBeString();
  bounded(requestPage);
  await error(
    async () => await requests(store, new URLSearchParams({ cursor: page.cursor! })),
    400,
  );
});

test('title search matches literal metadata and binds the query to a bounded page cursor', async () => {
  const store = fixture();
  const add = (title: string) => insert(store, envelope([{ role: 'user', content: title }]));
  const a = await add('Alpha 100%_ 简介');
  const b = await add('ALPHA 100%_ 运维');
  const c = await add('Alpha 100XY 运维');
  store.restore = () => {
    throw new Error('title search must not restore evidence');
  };
  const params = new URLSearchParams({ title: ' alpha 100%_ ', limit: '1' });
  const first = await conversations(store, params);
  bounded(first);
  expect(first.rows.map((row) => row.id)).toEqual([b.conversation]);
  expect(first.cursor).toBeString();
  params.set('title', 'alpha 100%_');
  params.set('cursor', first.cursor!);
  const second = await conversations(store, params);
  bounded(second);
  expect(second.rows.map((row) => row.id)).toEqual([a.conversation]);
  expect(second.cursor).toBeNull();
  params.set('title', '运维');
  await error(async () => await conversations(store, params), 400);
  expect(
    (await conversations(store, new URLSearchParams({ title: '运维' }))).rows.map((row) => row.id),
  ).toEqual([c.conversation, b.conversation]);
  for (const title of ['', '  ', 'x'.repeat(513)])
    await error(async () => await conversations(store, new URLSearchParams({ title })), 400);
  await error(async () => await requests(store, new URLSearchParams({ title: 'Alpha' })), 400);
});

test('conversation matches use one request audit day, model, identity and cost scope', async () => {
  const store = fixture();
  const ninth = Date.UTC(2026, 11, 9, 9);
  const eleventh = Date.UTC(2026, 11, 11, 9);
  const receipt = Date.UTC(2026, 11, 12, 9);
  const declared = {
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'cross-day-audit' }) },
  };
  const first = withUsage(
    envelope([{ role: 'user', content: 'First question' }], undefined, declared),
    { promptTokens: 1, completionTokens: 2 },
    { quota: 100, usd: 0.1 },
  );
  first.context.model = 'A';
  first.report.startedAt = ninth;
  const root = await insert(store, first, receipt);
  const next = withUsage(
    envelope([{ role: 'user', content: 'Latest genuine question' }], undefined, declared),
    { promptTokens: 3, completionTokens: 4 },
    { quota: 900, usd: 0.9 },
  );
  next.context.model = 'B';
  next.report.startedAt = eleventh;
  const recent = await insert(store, next, receipt + 1);
  expect(recent.conversation).toBe(root.conversation);
  const other = envelope([{ role: 'user', content: 'Same labels, different identity' }]);
  other.context.model = 'B';
  other.report.user = { id: 3, username: 'user' };
  other.report.token = { id: 4, name: 'token' };
  other.report.startedAt = eleventh;
  await insert(store, other, receipt + 2);
  const scoped = (from: number, model: string) =>
    new URLSearchParams({
      from: String(from),
      to: String(from + 3600000),
      source: 'synthetic',
      userId: '1',
      tokenId: '2',
      model,
      sort: 'cost',
    });
  expect((await conversations(store, scoped(Date.UTC(2026, 11, 10), 'A'))).rows).toEqual([]);
  expect((await conversations(store, scoped(eleventh, 'A'))).rows).toEqual([]);
  expect((await conversations(store, scoped(receipt, 'B'))).rows).toEqual([]);
  const list = await conversations(store, scoped(eleventh, 'B'));
  expect(list.rows).toHaveLength(1);
  expect(list.rows[0]).toMatchObject({
    id: root.conversation,
    firstAt: ninth,
    lastAt: eleventh,
    ownTurns: 2,
    archivedCost: { requestCount: 2, usd: { total: 1 } },
    match: {
      at: eleventh,
      timeSource: 'started',
      turnIndex: recent.turn,
      preview: 'Latest genuine question',
      cost: { requestCount: 1, usd: { total: 0.9 } },
    },
  });
  expect((await requests(store, scoped(eleventh, 'B'))).rows).toMatchObject([
    { recordId: recent.id, auditAt: eleventh, receivedAt: receipt + 1, timeSource: 'started' },
  ]);
  expect(
    (await turns(store, root.conversation, new URLSearchParams())).turns.map(
      ({ recordId }) => recordId,
    ),
  ).toEqual([root.id, recent.id]);
});

test('lookup is exact, returns multiple candidates newest first, including non-conversation requests', async () => {
  const store = fixture();
  const a = await insert(store);
  const b = await insert(store, envelope([], [], {}, 'openai_alpha_search'));
  const result = await lookup(store, new URLSearchParams({ q: 'gateway-id' }));
  expect(result.candidates.map((c) => c.recordId)).toEqual([b.id, a.id]);
  expect(result.candidates[0]!.conversationId).toBeNull();
  expect(result.candidates.map((candidate) => candidate.interactionId)).toEqual([null, a.id]);
  expect((await lookup(store, new URLSearchParams({ q: 'gateway' }))).candidates).toEqual([]);
  bounded(result);
  await error(async () => await lookup(store, new URLSearchParams()), 400);
});

function declaredInteraction(
  thread: string,
  group: string,
  requestId: string,
  input: unknown[],
  output: unknown[],
  previousRequestId?: string,
) {
  const env = envelope(input, output, {
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, turn_id: group }),
    },
    ...(previousRequestId ? { previous_response_id: `resp-${previousRequestId}` } : {}),
  });
  env.report.requestId = requestId;
  env.report.response = {
    status: 200,
    body: { id: `resp-${requestId}`, status: 'completed', output },
  };
  return env;
}

function answer(phase: 'commentary' | 'partial_answer' | 'final_answer', ...texts: string[]) {
  return {
    type: 'message',
    role: 'assistant',
    phase,
    content: texts.map((text) => ({ type: 'output_text', text })),
  };
}

function replayOrigin(thread: string, request: string, fields: Record<string, unknown> = {}) {
  const env = declaredInteraction(
    thread,
    'original',
    request,
    [{ role: 'user', content: 'Observe the answer' }],
    [],
  );
  env.report.startedAt = 500;
  env.report.response = {
    stream: true,
    status: 200,
    truncated: true,
    events: [
      {
        data: {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...answer('final_answer'), id: 'msg_captured', status: 'in_progress' },
        },
      },
      {
        data: {
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          item_id: 'msg_captured',
          delta: 'Captured ',
        },
      },
    ],
    ...fields,
  };
  return env;
}

function replayWitness(
  thread: string,
  request: string,
  text: string,
  fields: Record<string, unknown> = {},
) {
  const env = declaredInteraction(
    thread,
    'later',
    request,
    [
      { ...answer('final_answer', text), id: 'msg_captured', status: 'completed', ...fields },
      { role: 'user', content: 'Follow-up' },
    ],
    [],
  );
  env.report.startedAt = 1000;
  return env;
}

async function selectedReply(store: Ledger, row: Awaited<ReturnType<typeof insert>>) {
  const result = await interactions(
    store,
    row.conversation,
    new URLSearchParams({ anchor: String(row.turn) }),
  );
  return result.interactions
    .find((interaction) => interaction.id === result.anchor?.interactionId)!
    .messages.find((message) => message.kind === 'assistant');
}

test('Responses shows captured text and verifies exact later replay with independent raw evidence', async () => {
  const store = fixture();
  const originalEnv = replayOrigin('replay-identity', 'capture-1');
  const original = await insert(store, originalEnv);
  expect(await selectedReply(store, original)).toMatchObject({
    text: 'Captured ',
    partial: true,
    truncated: true,
    source: { recordId: original.id },
  });
  const long = `Captured ${'字'.repeat(2038)}😀${'尾'.repeat(17000)}`;
  const wrongDomain = replayWitness('replay-identity', 'other-token', long);
  wrongDomain.report.token = { id: 99 };
  for (const env of [
    wrongDomain,
    replayWitness('different-fork', 'other-thread', long),
    replayWitness('replay-identity', 'other-phase', long, { phase: 'partial_answer' }),
    replayWitness('replay-identity', 'in-progress', long, { status: 'in_progress' }),
    replayWitness('replay-identity', 'without-explicit-status', long, { status: undefined }),
    replayWitness('replay-identity', 'missing-id', long, { id: undefined }),
    replayWitness('replay-identity', 'user-role', long, { role: 'user' }),
    replayWitness('replay-identity', 'older', long),
  ]) {
    if (env.report.requestId === 'older') env.report.startedAt = 499;
    await insert(store, env);
    expect((await selectedReply(store, original))?.verifiedBy).toBeUndefined();
  }
  const replayEnv = replayWitness('replay-identity', 'verified', long);
  const replay = await insert(store, replayEnv);
  const verified = (await selectedReply(store, original))!;
  expect(verified).toMatchObject({
    id: `${original.id}:output:0`,
    verifiedBy: { recordId: replay.id, requestId: 'verified' },
    source: { recordId: original.id, requestId: 'capture-1' },
    truncated: true,
  });
  expect(verified.partial).toBeUndefined();
  expect(verified.text).toHaveLength(2047);
  expect(verified.continuation).toBeString();
  let chunkToken = verified.continuation;
  let total = verified.text;
  while (chunkToken) {
    const chunk = await textContinuation(store, chunkToken);
    expect(chunk.offset).toBe(total.length);
    expect(chunk.messageId).toBe(verified.id);
    total += chunk.text;
    chunkToken = chunk.continuation;
  }
  expect(total).toBe(long);
  expect(JSON.parse((await store.restore(original.id)).toString())).toEqual(originalEnv);
  expect(JSON.parse((await store.restore(replay.id)).toString())).toEqual(replayEnv);
  const originalSteps = await interactionSteps(
    store,
    original.conversation,
    new URLSearchParams({ interaction: String(original.id) }),
  );
  expect(originalSteps.fragments).toContainEqual(
    expect.objectContaining({
      type: 'chunk',
      text: 'Captured ',
    }),
  );

  const identical = await insert(
    store,
    replayWitness('replay-identity', 'duplicate-evidence', long),
  );
  const conflict = await insert(
    store,
    replayWitness('replay-identity', 'conflict', 'Captured differently'),
  );
  expect(await selectedReply(store, original)).toMatchObject({ text: 'Captured ', partial: true });
  expect((await selectedReply(store, original))?.verifiedBy).toBeUndefined();
  await error(async () => await textContinuation(store, verified.continuation!), 404);
  await remove(store, conflict.id);
  await remove(store, replay.id);
  expect((await selectedReply(store, original))?.verifiedBy?.recordId).toBe(identical.id);
  expect((await textContinuation(store, verified.continuation!)).text).toStartWith('😀');
  await remove(store, identical.id);
  expect(await selectedReply(store, original)).toMatchObject({ text: 'Captured ', partial: true });
  expect((await selectedReply(store, original))?.verifiedBy).toBeUndefined();
});

test('Responses handles a late original report and keeps request failure independent from witness proof', async () => {
  const store = fixture();
  const replay = await insert(
    store,
    replayWitness('late-original', 'replay-first', 'Captured exactly'),
  );
  const failed = await insert(
    store,
    replayOrigin('late-original', 'arrives-later', { status: 502, truncated: false }),
  );
  expect(await selectedReply(store, failed)).toMatchObject({
    text: 'Captured exactly',
    failed: true,
    truncated: false,
    verifiedBy: { recordId: replay.id },
  });
  expect(await store.db.query('SELECT count(*) AS count FROM reply_replay_proofs').get()).toEqual({
    count: 1,
  });
  await remove(store, failed.id);
  expect(await store.db.query('SELECT count(*) AS count FROM reply_replay_proofs').get()).toEqual({
    count: 0,
  });
});

test('Responses declines ambiguous origins and recovers a proof when only one origin remains', async () => {
  const store = fixture();
  const primary = await insert(store, replayOrigin('duplicate-origin', 'primary'));
  const duplicate = await insert(store, replayOrigin('duplicate-origin', 'duplicate'));
  const witness = await insert(
    store,
    replayWitness('duplicate-origin', 'witness', 'Captured and verified'),
  );
  const countProofs = async () =>
    await store.db.query('SELECT count(*) AS count FROM reply_replay_proofs').get();
  expect(await countProofs()).toEqual({ count: 0 });
  expect((await selectedReply(store, primary))?.verifiedBy).toBeUndefined();
  await remove(store, duplicate.id);
  expect((await selectedReply(store, primary))?.verifiedBy?.recordId).toBe(witness.id);
  expect(await countProofs()).toEqual({ count: 1 });

  const completeCollision = await insert(
    store,
    declaredInteraction(
      'duplicate-origin',
      'distinct-turn',
      'complete-collision',
      [{ role: 'user', content: 'new' }],
      [{ ...answer('final_answer', 'Reused message id'), id: 'msg_captured', status: 'completed' }],
    ),
  );
  expect((await selectedReply(store, primary))?.verifiedBy).toBeUndefined();
  await remove(store, completeCollision.id);
  expect((await selectedReply(store, primary))?.verifiedBy?.recordId).toBe(witness.id);
});

test('Codex stage, user supplement and final answer retain their observed order', async () => {
  const store = fixture();
  const first = await insert(
    store,
    declaredInteraction(
      'stage-order',
      'same-turn',
      'stage',
      [{ role: 'user', content: 'Question' }],
      [answer('commentary', 'Process'), answer('partial_answer', 'First section')],
    ),
  );
  const finish = await insert(
    store,
    declaredInteraction(
      'stage-order',
      'same-turn',
      'finish',
      [{ role: 'user', content: 'Supplement' }],
      [answer('final_answer', 'Final section')],
      'stage',
    ),
  );
  expect(finish.conversation).toBe(first.conversation);
  const result = (await interactions(store, first.conversation, new URLSearchParams()))
    .interactions[0]!;
  expect(result.messages.map(({ stage, text }) => [stage ?? false, text])).toEqual([
    [false, 'Question'],
    [true, 'First section'],
    [false, 'Supplement'],
    [false, 'Final section'],
  ]);
});

test('Codex history only suppresses a repeated prompt with the same source ID and content', async () => {
  const store = fixture();
  const prompt = { id: 'original-prompt', type: 'message', role: 'user', content: 'Repeat' };
  const first = await insert(
    store,
    declaredInteraction(
      'prompt-identity',
      'same-turn',
      'start',
      [prompt],
      [answer('commentary', 'process')],
    ),
  );
  await insert(
    store,
    declaredInteraction(
      'prompt-identity',
      'same-turn',
      'window-reset',
      [
        { type: 'compaction', encrypted_content: 'older context' },
        prompt,
        { ...prompt, id: 'another' },
      ],
      [answer('final_answer', 'Done')],
    ),
  );
  const prompts = async () =>
    (
      await interactions(store, first.conversation, new URLSearchParams())
    ).interactions[0]!.messages.filter(({ kind }) => kind === 'user').map(({ text }) => text);
  expect(await prompts()).toEqual(['Repeat', 'Repeat']);
  await remove(store, first.id);
  expect(await prompts()).toEqual(['Repeat', 'Repeat']);
});

test('Codex replay belongs to the first interaction in conversation order on every message page', async () => {
  const store = fixture();
  const prompt = { id: 'original-prompt', type: 'message', role: 'user', content: 'Repeat' };
  const original = declaredInteraction(
    'cross-turn-prompt',
    'first',
    'original',
    [prompt],
    [answer('final_answer', 'First answer')],
  );
  original.report.startedAt = 2000;
  const first = await insert(store, original);
  const replay = declaredInteraction(
    'cross-turn-prompt',
    'second',
    'replay',
    [
      prompt,
      { ...prompt, id: 'new-prompt' },
      { ...prompt, content: 'Changed content under the original ID' },
      { ...prompt, id: undefined, content: 'No source ID' },
      { ...prompt, id: 'fourth', content: 'Fourth prompt' },
      prompt,
      { ...prompt, id: 'fifth', content: 'Fifth prompt' },
    ],
    [answer('final_answer', 'Second answer')],
    'unretained-response',
  );
  // Group order is stable even when uploads arrive in a different start-time order.
  replay.report.startedAt = 1000;
  const replayBody = Buffer.from(JSON.stringify(replay));
  const second = await insert(store, replay);
  expect(second.conversation).toBe(first.conversation);
  const summaries = (await interactions(store, first.conversation, new URLSearchParams()))
    .interactions;
  expect(summaries.map(({ messages }) => messages.map(({ text }) => text))).toEqual([
    ['Repeat', 'First answer'],
    ['Repeat', 'Changed content under the original ID', 'No source ID', 'Second answer'],
  ]);
  expect(summaries[1]!.messages[0]!.id).toBe(`${second.id}:input:1`);
  const next = await interactionMessages(
    store,
    first.conversation,
    new URLSearchParams({ interaction: String(second.id), messages: summaries[1]!.messageCursor! }),
  );
  expect(next.messages.map(({ text }) => text)).toEqual(['Fourth prompt', 'Fifth prompt']);
  expect(next.cursor).toBeNull();
  expect(await store.restore(second.id)).toEqual(replayBody);
});

test('Codex ownership is scoped to the conversation and requires a source item ID', async () => {
  const store = fixture();
  const prompt = { id: 'original-prompt', type: 'message', role: 'user', content: 'Repeat' };
  const unidentified = { ...prompt, id: undefined, content: 'Without ID' };
  const final = [answer('final_answer', 'Answer')];
  const first = await insert(
    store,
    declaredInteraction('first-thread', 'first', 'first', [prompt, unidentified], final),
  );
  const second = await insert(
    store,
    declaredInteraction('first-thread', 'second', 'second', [prompt, unidentified], final, 'first'),
  );
  const separate = await insert(
    store,
    declaredInteraction('other-thread', 'first', 'separate', [prompt, unidentified], final),
  );
  expect(separate.conversation).not.toBe(first.conversation);
  const prompts = async ({ conversation, turn }: typeof first) =>
    (
      await interactions(
        store,
        conversation,
        new URLSearchParams({ anchor: String(turn), limit: '1' }),
      )
    ).interactions[0]!.messages.filter(({ kind }) => kind === 'user').map(({ text }) => text);
  expect(await prompts(second)).toEqual(['Without ID']);
  expect(await prompts(separate)).toEqual(['Repeat', 'Without ID']);
  const plain = envelope([prompt], final);
  const undeclaredFirst = await insert(store, plain);
  const undeclaredNext = await insert(
    store,
    envelope([prompt], final, {
      previous_response_id: (plain.report.response as { body: { id: string } }).body.id,
    }),
  );
  expect(undeclaredNext.conversation).toBe(undeclaredFirst.conversation);
  expect(await prompts(undeclaredNext)).toEqual(['Repeat']);
  await remove(store, first.id);
  expect(await prompts(second)).toEqual(['Repeat', 'Without ID']);
});

test('Codex prompt ownership within one interaction uses starts until a retained step lacks one', async () => {
  const store = fixture();
  const prompt = { id: 'late-prompt', type: 'message', role: 'user', content: 'Replay' };
  const put = (id: string, input: unknown[], startedAt?: number) => {
    const env = declaredInteraction('prompt-order', 'same-turn', id, input, [], id);
    if (startedAt !== undefined) env.report.startedAt = startedAt;
    return insert(store, env);
  };
  const first = await put('later-start', [prompt], 2000);
  const second = await put('earlier-start', [prompt], 1000);
  const messageIds = async () =>
    (
      await interactions(store, first.conversation, new URLSearchParams())
    ).interactions[0]!.messages.map(({ id }) => id);
  expect(await messageIds()).toEqual([`${second.id}:input:0`]);
  await put('missing-start', []);
  expect(await messageIds()).toEqual([`${first.id}:input:0`]);
});

test('non-Codex streaming views honor protocol-specific answers, tools and incomplete tails', async () => {
  const store = fixture();
  const event = (type: string, data: Record<string, unknown>) => ({ event: type, data });
  const responses = (stop: 'answer' | 'tool' | 'partial') => [
    event('response.output_item.added', {
      output_index: 0,
      item: { role: 'assistant', type: 'message', content: [], id: 'msg', status: 'in_progress' },
    }),
    event('response.output_text.delta', {
      output_index: 0,
      item_id: 'msg',
      content_index: 0,
      delta: 'Seen',
    }),
    ...(stop === 'partial'
      ? []
      : [
          event('response.completed', {
            response: {
              status: 'completed',
              output: [
                {
                  role: 'assistant',
                  type: 'message',
                  content: [{ type: 'output_text', text: 'Seen' }],
                  id: 'msg',
                },
                ...(stop === 'tool'
                  ? [{ type: 'function_call', id: 'tool', call_id: 'call', arguments: '{}' }]
                  : []),
              ],
            },
          }),
        ]),
  ];
  const chat = (reason: string) => [
    {
      data: {
        choices: [
          { index: 1, delta: { role: 'assistant', content: 'Alternative' }, finish_reason: 'stop' },
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: 'Seen',
              ...(reason === 'tool_calls' && {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call',
                    type: 'function',
                    function: { name: 'lookup', arguments: '{}' },
                  },
                ],
              }),
            },
            finish_reason: reason,
          },
        ],
      },
    },
  ];
  const claude = (reason: string) => [
    event('message_start', { message: { id: 'claude', content: [] } }),
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Seen' } }),
    event('content_block_stop', { index: 0 }),
    ...(reason === 'tool_use'
      ? [
          event('content_block_start', {
            index: 1,
            content_block: { type: 'tool_use', name: 'lookup', id: 'call', input: {} },
          }),
          event('content_block_stop', { index: 1 }),
        ]
      : []),
    event('message_delta', { delta: { stop_reason: reason } }),
    event('message_stop', {}),
  ];
  const gemini = (reason: string, tool = false) => [
    {
      data: {
        candidates: [
          { index: 1, content: { parts: [{ text: 'Alternative' }] }, finishReason: 'STOP' },
          {
            index: 0,
            content: {
              parts: [
                { text: 'Seen' },
                ...(tool ? [{ functionCall: { name: 'lookup', args: {} } }] : []),
              ],
            },
            finishReason: reason,
          },
        ],
      },
    },
  ];
  for (const [format, question, success, tool, incomplete] of [
    [
      'openai_responses',
      { input: 'Question' },
      responses('answer'),
      responses('tool'),
      responses('partial'),
    ],
    [
      'openai',
      { messages: [{ role: 'user', content: 'Question' }] },
      chat('stop'),
      chat('tool_calls'),
      chat('length'),
    ],
    [
      'claude',
      { messages: [{ role: 'user', content: 'Question' }] },
      claude('end_turn'),
      claude('tool_use'),
      claude('max_tokens'),
    ],
    [
      'gemini',
      { contents: [{ role: 'user', parts: [{ text: 'Question' }] }] },
      gemini('STOP'),
      gemini('STOP', true),
      gemini('MAX_TOKENS'),
    ],
  ] as const) {
    const observe = async (events: readonly unknown[], status = 200) => {
      const env = envelope([], [], {}, format);
      env.report.request = { body: question };
      env.report.response = { status, events, stream: true };
      return await selectedReply(store, await insert(store, env));
    };
    const full = await observe(success);
    expect(full?.text).toBe('Seen');
    expect(full?.partial).toBeUndefined();
    expect(await observe(tool)).toBeUndefined();
    expect(await observe(incomplete)).toMatchObject({ text: 'Seen', partial: true });
    expect(await observe(incomplete, 502)).toMatchObject({
      text: 'Seen',
      failed: true,
      partial: true,
    });
  }
});

test('interaction pages keep prompts and a pinned finish across bounded, on-demand process pages', async () => {
  const store = fixture();
  const thread = 'api-interaction-thread';
  const first = await insert(
    store,
    declaredInteraction(
      thread,
      'first',
      'first',
      [{ role: 'user', content: 'First question' }],
      [answer('final_answer', 'First final')],
    ),
  );
  const insertStep = (request: string, input: unknown[], output: unknown[], previous: string) =>
    insert(store, declaredInteraction(thread, 'middle', request, input, output, previous));
  const second = await insertStep(
    'middle-0',
    [{ role: 'user', content: 'Middle question' }],
    [answer('commentary', 'Process explanation')],
    'first',
  );
  const steps = [second];
  const secondText = 'Repeated real supplementary user text';
  for (let i = 1; i <= 30; i++) {
    const callID = `call-${i}`;
    const inputs =
      i <= 5
        ? [{ role: 'user', content: secondText }]
        : [{ type: 'function_call_output', call_id: `call-${i - 1}`, output: 'Raw tool result' }];
    steps.push(
      await insertStep(
        `middle-${i}`,
        inputs,
        [{ type: 'function_call', id: callID, call_id: callID, name: 'lookup', arguments: '{}' }],
        `middle-${i - 1}`,
      ),
    );
  }
  const long = `${'x'.repeat(2047)}🙂${'有'.repeat(20_000)}`;
  const finish = await insertStep(
    'middle-finish',
    [{ type: 'function_call_output', call_id: 'call-30', output: 'Raw tool result' }],
    [answer('final_answer', long, 'final second text part')],
    'middle-30',
  );
  steps.push(finish);
  const latest = await insert(
    store,
    declaredInteraction(
      thread,
      'latest',
      'latest',
      [{ role: 'user', content: 'Newest prompt' }],
      [answer('commentary', 'Waiting'), { type: 'function_call', name: 'lookup', arguments: '{}' }],
      'middle-finish',
    ),
  );
  const id = first.conversation;
  expect(new Set([...steps, latest].map((row) => row.conversation))).toEqual(new Set([id]));

  const restore = store.restore.bind(store);
  let restores = 0;
  store.restore = async (record) => {
    restores++;
    return await restore(record);
  };
  const read = async (params: Record<string, string> = {}) =>
    await interactions(store, id, new URLSearchParams({ limit: '1', ...params }));
  const tail = await read();
  expect(tail.interactions.map((group) => group.id)).toEqual([latest.id]);
  expect(tail.interactions[0]!.messages.map((message) => message.kind)).toEqual(['user']);
  expect(tail.nextCursor).toBeNull();
  const middle = await read({ cursor: tail.cursor! });
  expect(middle.interactions[0]).toMatchObject({
    id: second.id,
    firstTurn: second.turn,
    stepCount: steps.length,
  });
  const head = await read({ cursor: middle.cursor! });
  expect(head.interactions.map((group) => group.id)).toEqual([first.id]);
  expect(head.cursor).toBeNull();
  expect(await read({ start: 'first' })).toEqual(head);
  expect(await read({ cursor: middle.nextCursor! })).toEqual(tail);
  expect(await read({ cursor: head.nextCursor! })).toEqual(middle);
  const target = steps[20]!;
  const anchored = await read({ anchor: String(target.turn) });
  expect(anchored.interactions).toEqual(middle.interactions);
  expect(anchored.anchor).toEqual({ interactionId: second.id, turnIndex: target.turn });
  expect(
    (await lookup(store, new URLSearchParams({ q: 'middle-20' }))).candidates[0],
  ).toMatchObject({
    interactionId: second.id,
    recordId: target.id,
    conversationId: id,
    turnIndex: target.turn,
  });
  const card = anchored.interactions[0]!;
  expect(card.messages.filter(({ kind }) => kind === 'user').map(({ text }) => text)).toEqual([
    'Middle question',
    secondText,
    secondText,
  ]);
  const more = await interactionMessages(
    store,
    id,
    new URLSearchParams({ interaction: String(second.id), messages: card.messageCursor! }),
  );
  expect(more.messages.map(({ text }) => text)).toEqual([secondText, secondText, secondText]);
  expect(more.cursor).toBeNull();
  const final = card.messages.find(({ kind }) => kind === 'assistant')!;
  expect(final.turnIndex).toBe(finish.turn);
  expect(final.text).toBe('x'.repeat(2047));
  expect(final.truncated).toBe(false);
  expect(final.continuation).toBeString();
  expect(head.interactions[0]!.hasProcess).toBe(false);
  expect(card.hasProcess).toBe(true);
  expect(restores).toBe(0);
  bounded(anchored);
  expect(JSON.stringify(anchored)).not.toContain('Process explanation');
  expect(JSON.stringify(anchored)).not.toContain('Raw tool result');

  let full = final.text;
  let continuation = final.continuation;
  let chunks = 0;
  while (continuation) {
    const chunk = await textContinuation(store, continuation);
    expect(chunk.messageId).toBe(final.id);
    expect(chunk.offset).toBe(full.length);
    full += chunk.text;
    continuation = chunk.continuation;
    chunks++;
  }
  expect(full).toBe(`${long}\nfinal second text part`);
  expect(chunks).toBeGreaterThanOrEqual(3);
  const readProcess = async (params: Record<string, string> = {}) =>
    await interactionSteps(
      store,
      id,
      new URLSearchParams({ interaction: String(second.id), ...params }),
    );
  const readTurns = (page: FragmentPage) =>
    page.fragments.flatMap((fragment) =>
      fragment.type === 'turn' ? [fragment.turn.recordId] : [],
    );
  let page = await readProcess();
  const process = [...readTurns(page)];
  bounded(page);
  expect(page.fragments).toContainEqual(expect.objectContaining({ phase: 'commentary' }));
  expect(JSON.stringify(page)).toContain('Raw tool result');
  expect(process).toHaveLength(8);
  await error(
    async () => await readProcess({ cursor: page.cursor!, interaction: String(first.id) }),
    400,
  );
  await error(async () => await readProcess({ anchor: String(latest.turn) }), 404);
  const targetPage = await readProcess({ anchor: String(target.turn) });
  expect(readTurns(targetPage)[0]).toBe(target.id);
  while (page.cursor) {
    page = await readProcess({ cursor: page.cursor });
    bounded(page);
    process.push(...readTurns(page));
    expect(process.length).toBeLessThanOrEqual(steps.length);
  }
  expect(process).toEqual(steps.map((step) => step.id));
});

test('a scoped request list and carried input can be read without paging execution', async () => {
  const store = fixture();
  const long = 'older prompt 🧪'.repeat(1200);
  const prompt = (text: string) => ({ role: 'user', content: [{ type: 'input_text', text }] });
  const root = await insert(
    store,
    declaredInteraction(
      'audit',
      'round',
      'a',
      [
        prompt(long),
        answer('final_answer', 'earlier answer'),
        { role: 'developer', content: 'current instruction' },
        prompt('follow-up one'),
        prompt('follow-up two'),
      ],
      [answer('commentary', 'checking')],
    ),
  );
  const second = await insert(
    store,
    declaredInteraction(
      'audit',
      'round',
      'b',
      [{ type: 'function_call_output', call_id: 'lookup', output: 'found the result' }],
      [answer('final_answer', 'finished')],
      'a',
    ),
  );
  const get = (view: string, extra: Record<string, string> = {}) =>
    new URLSearchParams({
      interaction: String(root.id),
      view,
      ...extra,
    });
  const sections = async (view: string, turn = root.turn) =>
    await interactionSteps(store, root.conversation, get(view, { turn: String(turn) }));
  const listing = async (params: URLSearchParams, authenticate = true) =>
    await conversationHttp(
      new Request(`http://local/api/conversations/1/steps?${params}`, {
        headers: authenticate
          ? {
              authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
            }
          : {},
      }),
      store,
      'steps',
      String(root.conversation),
    );
  expect((await listing(get('requests'), false)).status).toBe(401);
  let restores = 0;
  const restore = store.restore.bind(store);
  store.restore = async (id, check) => {
    restores++;
    return await restore(id, check);
  };
  const firstPage = await (await listing(get('requests', { limit: '1' }))).json();
  expect(firstPage.turns.map((t: { recordId: number }) => t.recordId)).toEqual([root.id]);
  const lastPage = await (
    await listing(get('requests', { limit: '1', cursor: firstPage.cursor }))
  ).json();
  expect(lastPage.turns.map((t: { recordId: number }) => t.recordId)).toEqual([second.id]);
  expect(lastPage.cursor).toBeNull();
  expect(restores).toBe(0);
  const current = await sections('input');
  expect(current.fragments.flatMap((f) => (f.type === 'chunk' ? [f.text] : []))).toEqual([
    'current instruction',
    'follow-up one',
    'follow-up two',
  ]);
  const history = await sections('history');
  const initial = history.fragments.find((f) => f.type === 'chunk');
  if (initial?.type !== 'chunk') throw new Error('missing history');
  let full = initial.text;
  let token = initial.continuation;
  while (token) {
    const chunk = await textContinuation(store, token);
    full += chunk.text;
    token = chunk.continuation;
  }
  expect(full).toBe(long);
  expect(JSON.stringify(current)).not.toContain('earlier answer');
  expect(JSON.stringify(await sections('input', second.turn))).toContain('found the result');
  expect(JSON.stringify(await sections('history', second.turn))).not.toContain('found the result');
  await error(async () => await sections('history', 999), 404);
});

test('Codex prompt context uses current request coordinates and pages source text independently', async () => {
  const store = fixture();
  const prompt = (id: string, text: string) => ({
    type: 'message',
    id,
    role: 'user',
    content: [{ type: 'input_text', text }],
  });
  const context = (role: string, kind: string, text: string) => ({
    type: 'message',
    role,
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] },
  });
  const olderInput = [
    context(
      'user',
      'environments.environment_context',
      '<environment_context><cwd>/older</cwd></environment_context>',
    ),
    context('developer', 'additional_content.codex_apps_client_time_context', 'Previous time'),
    prompt('previous-human', 'Previous question'),
  ];
  const previousAnswer = answer('final_answer', 'Previous reply');
  const previous = await insert(
    store,
    declaredInteraction('context-evidence', 'previous', 'earlier', olderInput, [previousAnswer]),
  );
  const currentInput = [
    ...olderInput,
    previousAnswer,
    context(
      'user',
      'environments.environment_context',
      '<environment_context><cwd>/current</cwd></environment_context>',
    ),
    context(
      'developer',
      'additional_content.codex_apps_client_time_context',
      `Local time ${'🧪'.repeat(5000)}`,
    ),
    prompt('current-human', 'Current question'),
  ];
  const current = await insert(
    store,
    declaredInteraction('context-evidence', 'current', 'current', currentInput, [
      answer('commentary', 'Observed process'),
      answer('final_answer', 'Current reply'),
    ]),
  );
  expect(current.conversation).toBe(previous.conversation);
  const restore = store.restore.bind(store);
  const restored: number[] = [];
  store.restore = async (id) => {
    restored.push(id);
    return await restore(id);
  };
  const result = await interactions(
    store,
    current.conversation,
    new URLSearchParams({ limit: '1' }),
  );
  const summary = result.interactions[0]!;
  expect(summary.messages.map(({ text }) => text)).toEqual(['Current question', 'Current reply']);
  const contextItems = summary.messages[0]!.inputContext!;
  expect(contextItems.map(({ kind, source }) => [kind, source])).toEqual([
    [
      'environment_context',
      { recordId: current.id, turnIndex: current.turn, messageIndex: 4, partIndex: 0 },
    ],
    [
      'client_time',
      { recordId: current.id, turnIndex: current.turn, messageIndex: 5, partIndex: 0 },
    ],
  ]);
  expect(restored).toEqual([]);
  bounded(result);
  expect(JSON.stringify(result)).not.toContain('/current');
  expect(JSON.stringify(result)).not.toContain('Previous time');

  for (const item of contextItems) {
    let token: string | null = item.continuation;
    let full = '';
    while (token !== null) {
      const chunk = await textContinuation(store, token);
      bounded(chunk);
      expect(chunk.messageId).toBe(item.id);
      expect(chunk.offset).toBe(full.length);
      full += chunk.text;
      token = chunk.continuation;
    }
    expect(full).toBe(currentInput[item.source.messageIndex]!.content[0]!.text);
  }
  expect(restored.length).toBeGreaterThan(2);
  expect(new Set(restored)).toEqual(new Set([current.id]));

  const process = await interactionSteps(
    store,
    current.conversation,
    new URLSearchParams({ interaction: String(summary.id), view: 'process' }),
  );
  expect(process.fragments.flatMap((part) => (part.type === 'chunk' ? [part.text] : []))).toEqual([
    'Observed process',
  ]);
  await remove(store, current.id);
  await error(async () => await textContinuation(store, contextItems[0]!.continuation), 404);
});

test('process presence includes a tool after a page of timeline-only steps, including historical backfill', async () => {
  const store = fixture();
  const thread = 'presence-pages';
  let previous: string | undefined;
  for (let i = 0; i < 9; i++) {
    const id = `step-${i}`;
    await insert(
      store,
      declaredInteraction(thread, 'group', id, [{ role: 'user', content: id }], [], previous),
    );
    previous = id;
  }
  const last = await insert(
    store,
    declaredInteraction(
      thread,
      'group',
      'tool',
      [],
      [{ type: 'function_call', name: 'lookup', call_id: 'late', arguments: '{}' }],
      previous,
    ),
  );
  const check = async () => {
    const [summary] = (await interactions(store, last.conversation, new URLSearchParams()))
      .interactions;
    expect(summary!.hasProcess).toBe(true);
    const params = new URLSearchParams({ interaction: String(summary!.id), view: 'process' });
    const first = await interactionSteps(store, last.conversation, params);
    expect(first.fragments.some((part) => part.type === 'message')).toBe(false);
    expect(first.cursor).toBeString();
    params.set('cursor', first.cursor!);
    expect(
      (await interactionSteps(store, last.conversation, params)).fragments.some(
        (part) => part.type === 'message' && part.kind === 'tool_call',
      ),
    ).toBe(true);
  };
  await check();
  await store.db.exec('DELETE FROM interaction_process');
  await backfillProcess(store.db, async (id) => await store.restore(id));
  await check();
});

test('process preserves earlier unseen partials and tool results when it removes timeline duplicates', async () => {
  const store = fixture();
  const question = {
    type: 'message',
    id: 'human-id',
    role: 'user',
    content: [{ type: 'input_text', text: 'Question' }],
  };
  const unmarked = {
    role: 'assistant',
    type: 'message',
    content: [{ type: 'output_text', text: 'Unseen partial' }],
  };
  const first = declaredInteraction('separate', 'round', 'first', [question], [unmarked]);
  (first.report.response as Record<string, unknown>).truncated = true;
  const source = await insert(store, first);
  await insert(
    store,
    declaredInteraction(
      'separate',
      'round',
      'next',
      [
        question,
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Observed interruption' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['generic.turn_aborted'],
          },
        },
        { role: 'developer', name: 'generic.turn_aborted', content: 'Ordinary named instruction' },
        { type: 'function_call_output', call_id: 'lookup', output: 'Exact tool result' },
      ],
      [answer('final_answer', 'Final reply')],
      'first',
    ),
  );
  const timeline = (await interactions(store, source.conversation, new URLSearchParams()))
    .interactions[0]!;
  expect(timeline.messages.map(({ text }) => text)).toEqual(['Question', 'Final reply']);
  const process = await interactionSteps(
    store,
    source.conversation,
    new URLSearchParams({ interaction: String(timeline.id), view: 'process' }),
  );
  expect(process.fragments.flatMap((part) => (part.type === 'chunk' ? [part.text] : []))).toEqual([
    'Unseen partial',
    'Observed interruption',
    'Exact tool result',
  ]);
});

test('interaction browsing exposes refusal evidence and validates route inputs', async () => {
  const store = fixture();
  const root = await insert(
    store,
    envelope(undefined, [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'refusal', refusal: 'Cannot share' }],
      },
    ]),
  );
  const headers = {
    authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
  };
  const read = async (path: string) =>
    await conversationHttp(
      new Request(`http://local/api/conversations/${root.conversation}/interactions${path}`, {
        headers,
      }),
      store,
      'interactions',
      String(root.conversation),
    );
  const response = await read('');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  bounded(body);
  expect(body.interactions[0].messages.at(-1)).toMatchObject({
    kind: 'refusal',
    text: 'Cannot share',
  });
  expect((await read('?anchor=9000')).status).toBe(404);
  expect((await read('?anchor=1&start=first')).status).toBe(400);
  expect((await read('?messages=bad')).status).toBe(400);
  expect((await read('?cursor=bad')).status).toBe(400);
});

test('a Codex compaction process step leaves the last unmarked model answer visible', async () => {
  const store = fixture();
  const first = await insert(
    store,
    declaredInteraction(
      'compacted-unmarked-answer',
      'same-interaction',
      'model-answer',
      [{ role: 'user', content: 'Audit question' }],
      [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Delivered' }],
        },
      ],
    ),
  );
  const compaction = declaredInteraction(
    'compacted-unmarked-answer',
    'same-interaction',
    'compaction',
    [],
    [{ type: 'compaction', encrypted_content: 'opaque' }],
  );
  compaction.context.format = 'openai_responses_compaction';
  const compact = await insert(store, compaction);
  expect(compact.conversation).toBe(first.conversation);

  const result = (await interactions(store, first.conversation, new URLSearchParams()))
    .interactions[0]!;
  expect(result.stepCount).toBe(2);
  expect(result.messages.map(({ kind, text }) => [kind, text])).toEqual([
    ['user', 'Audit question'],
    ['assistant', 'Delivered'],
  ]);
});

test('earlier unmarked output does not become the final answer after an observed failure', async () => {
  const store = fixture();
  const first = await insert(
    store,
    declaredInteraction(
      'earlier-untagged',
      'same-interaction',
      'early',
      [{ role: 'user', content: 'Audit question' }],
      [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Early' }] }],
    ),
  );
  const env = declaredInteraction(
    'earlier-untagged',
    'same-interaction',
    'failed',
    [],
    [],
    'early',
  );
  env.report.response = { status: 502 };
  const failed = await insert(store, env);
  expect(failed.conversation).toBe(first.conversation);
  const result = (await interactions(store, first.conversation, new URLSearchParams()))
    .interactions[0]!;
  expect(result.stepCount).toBe(2);
  expect(result.failed).toBe(true);
  expect(result.messages.map(({ kind, text }) => [kind, text])).toEqual([
    ['user', 'Audit question'],
  ]);
  const steps = await interactionSteps(
    store,
    first.conversation,
    new URLSearchParams({ interaction: String(result.id) }),
  );
  expect(steps.fragments).toContainEqual(expect.objectContaining({ type: 'chunk', text: 'Early' }));
  expect(steps.fragments).toContainEqual(
    expect.objectContaining({
      type: 'turn',
      turn: expect.objectContaining({ recordId: failed.id, failed: true }),
    }),
  );
});

test('text and canonical JSON parts continue for at least three chunks without gaps or overlap', async () => {
  const store = fixture();
  const text = '😀中\u0000\\"'.repeat(9000);
  const json = { z: '😀\u0001'.repeat(12000), a: [1, 2, { nested: 'value' }] };
  const root = await insert(
    store,
    envelope(
      [{ role: 'user', content: text }],
      [{ type: 'function_call', name: 'tool', call_id: 'call', arguments: json }],
    ),
  );
  const { all } = await collect(store, root.conversation);
  const chunks = all.filter((f): f is Extract<Fragment, { type: 'chunk' }> => f.type === 'chunk');
  expect(chunks.length).toBe(2);
  for (const first of chunks) {
    let reconstructed = first.text;
    let count = 1;
    let token = first.continuation;
    let offset = first.nextOffset;
    while (token) {
      const chunk = await textContinuation(store, token);
      bounded(chunk);
      expect(chunk.offset).toBe(offset!);
      expect(chunk.messageId).toBe(first.messageId);
      reconstructed += chunk.text;
      offset = chunk.nextOffset;
      token = chunk.continuation;
      count++;
    }
    expect(count).toBeGreaterThanOrEqual(3);
    expect(offset).toBeNull();
    expect(reconstructed).toBe(first.partKind === 'json' ? canonicalJson(json) : text);
  }
  const token = chunks[0]!.continuation!;
  await error(async () => await textContinuation(store, `${token.slice(0, -1)}!`), 400);
  await remove(store, root.id);
  await error(async () => await textContinuation(store, token), 404);
});

test('many-part, huge-turn and header-only descriptor pages advance once and emit only first part chunks', async () => {
  const store = fixture();
  const output = [
    ...Array.from({ length: 45 }, (_, i) => ({
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'output_text', text: `${i}:${'\u0000😀'.repeat(9000)}` },
        { type: 'output_text', text: 'second' },
      ],
    })),
    ...Array.from({ length: 220 }, () => ({ type: 'reasoning', summary: [] })),
    { type: 'future_unknown', data: { raw: 'never execute' } },
  ];
  const root = await insert(store, envelope([{ role: 'user', content: 'hello' }], output));
  const { pages, all } = await collect(store, root.conversation);
  expect(pages.length).toBeGreaterThan(5);
  const headers = all.filter(
    (f): f is Extract<Fragment, { type: 'message' }> => f.type === 'message',
  );
  expect(headers.some((h) => h.partCount === 0)).toBe(true);
  expect(headers.some((h) => h.kind === 'other')).toBe(true);
  expect(new Set(headers.map((h) => h.messageId)).size).toBe(headers.length);
  const ranges = all.flatMap((f) =>
    f.type === 'chunk' ? [`${f.messageId}/${f.partIndex}/${f.offset}`] : [],
  );
  expect(new Set(ranges).size).toBe(ranges.length);
  expect(all.every((f) => f.type !== 'chunk' || f.offset === 0)).toBe(true);
  expect(all.filter((f) => f.type === 'turn').length).toBe(1);
});

test('turns locate startTurn directly, prefix inherited input is hidden and leading history is flagged', async () => {
  const store = fixture();
  const input = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'first' },
  ];
  const output = [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] },
  ];
  const a = await insert(store, envelope(input, output));
  const b = await insert(
    store,
    envelope([
      ...input,
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'second' },
    ]),
  );
  expect(b.conversation).toBe(a.conversation);
  const first = (await collect(store, a.conversation, a.turn)).all;
  expect(first.some((f) => f.type === 'message' && f.leadingHistory)).toBe(true);
  const selected = (await collect(store, a.conversation, b.turn)).all;
  expect(selected.filter((f) => f.type === 'turn').map((f) => f.turn.recordId)).toEqual([b.id]);
  expect(selected.filter((f) => f.type === 'chunk').map((f) => f.text)).toEqual([
    'second',
    'answer',
  ]);
  const page = await turns(store, a.conversation, new URLSearchParams({ limit: '1' }));
  expect(page.cursor).toBeString();
  expect(
    (await turns(store, a.conversation, new URLSearchParams({ cursor: page.cursor! }))).turns[0]!
      .recordId,
  ).toBe(b.id);
  await error(
    async () => await turns(store, a.conversation, new URLSearchParams({ startTurn: '999' })),
    404,
  );
  await error(
    async () => await fragments(store, a.conversation, new URLSearchParams({ startTurn: '999' })),
    404,
  );
  await error(
    async () => await turns(store, a.conversation, new URLSearchParams({ startTurn: '0' })),
    400,
  );
  await remove(store, a.id);
  expect(
    (await collect(store, a.conversation, b.turn)).all
      .filter((f) => f.type === 'chunk')
      .map((f) => f.text),
  ).toEqual(['second', 'answer']);
  await error(
    async () =>
      await turns(store, a.conversation, new URLSearchParams({ startTurn: String(a.turn) })),
    404,
  );
});

test('detail exposes the last existing turn and fromTurn starts at the next existing turn', async () => {
  const store = fixture();
  let history: unknown[] = [];
  const inserted: { id: number; conversation: number; turn: number }[] = [];
  for (let index = 1; index <= 4; index++) {
    history = [...history, { role: 'user', content: `turn ${index}` }];
    inserted.push(await insert(store, envelope(history)));
    history = [...history, { role: 'assistant', content: 'answer' }];
  }
  const conversation = inserted[0]!.conversation;
  expect(inserted.every((row) => row.conversation === conversation)).toBe(true);
  expect((await conversationDetail(store, conversation)).lastTurnIndex).toBe(4);
  const firstTurn = async (params: Record<string, string>) =>
    (await fragments(store, conversation, new URLSearchParams(params))).fragments.find(
      (f) => f.type === 'turn',
    );
  // Retention leaves a gap: exact startTurn reports it, fromTurn moves on to the next turn.
  await remove(store, inserted[1]!.id);
  await error(
    async () => await fragments(store, conversation, new URLSearchParams({ startTurn: '2' })),
    404,
  );
  expect(await firstTurn({ fromTurn: '2' })).toMatchObject({ turn: { turnIndex: 3 } });
  expect(await firstTurn({ fromTurn: '1' })).toMatchObject({ turn: { turnIndex: 1 } });
  expect(await fragments(store, conversation, new URLSearchParams({ fromTurn: '9' }))).toEqual({
    fragments: [],
    cursor: null,
  });
  await error(
    async () => await fragments(store, conversation, new URLSearchParams({ fromTurn: '0' })),
    400,
  );
  await error(
    async () =>
      await fragments(store, conversation, new URLSearchParams({ fromTurn: '1', startTurn: '1' })),
    400,
  );
  await error(
    async () =>
      await fragments(store, conversation, new URLSearchParams({ fromTurn: '1', cursor: 'x' })),
    400,
  );
  expect(
    (await turns(store, conversation, new URLSearchParams({ fromTurn: '2' }))).turns.map(
      (t) => t.turnIndex,
    ),
  ).toEqual([3, 4]);
  await remove(store, inserted[3]!.id);
  expect((await conversationDetail(store, conversation)).lastTurnIndex).toBe(3);
});

test('declared reset markers, branch metadata and direct subagent lists remain distinct', async () => {
  const store = fixture();
  const identity = (thread: string, window: string, parent?: string) => ({
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({
        thread_id: thread,
        session_id: 'session',
        window_id: window,
        ...(parent
          ? { parent_thread_id: parent, agent_name: 'worker', subagent_kind: 'task' }
          : {}),
      }),
    },
  });
  const a = await insert(store, envelope(undefined, undefined, identity('main', 'one')));
  const reset = await insert(
    store,
    envelope([{ role: 'user', content: 'compressed' }], undefined, identity('main', 'two')),
  );
  expect(reset.conversation).toBe(a.conversation);
  const child = await insert(
    store,
    envelope([{ role: 'user', content: 'child' }], undefined, identity('child', 'one', 'main')),
  );
  const detail = await conversationDetail(store, a.conversation);
  expect(detail.subagentCount).toBe(1);
  expect(detail.subagentsPreview[0]!.id).toBe(child.conversation);
  expect((await conversationDetail(store, child.conversation)).subagentOf).toEqual({
    id: a.conversation,
    title: detail.conversation.title,
    removed: false,
  });
  expect(
    (await relations(store, a.conversation, new URLSearchParams(), 'subagents')).rows[0]!.agentName,
  ).toBe('worker');
  expect(
    (await conversations(store, new URLSearchParams({ kind: 'subagent' }))).rows.map((r) => r.id),
  ).toEqual([child.conversation]);
  expect(
    (await conversations(store, new URLSearchParams({ kind: 'main' }))).rows.map((r) => r.id),
  ).toEqual([a.conversation]);
  expect((await collect(store, a.conversation, reset.turn)).all[0]).toEqual({
    type: 'reset',
    turnIndex: reset.turn,
    reason: 'window_changed',
  });
  bounded(detail);
});

test('branch detail retains origin-turn tombstones and scoped cursor rejects another conversation', async () => {
  const store = fixture();
  const input = [{ role: 'user', content: 'root' }];
  const a = await insert(store, envelope(input));
  const history = [...input, { role: 'assistant', content: 'answer' }];
  const b = await insert(store, envelope([...history, { role: 'user', content: 'first' }]));
  const c = await insert(store, envelope([...history, { role: 'user', content: 'fork' }]));
  expect(b.conversation).toBe(a.conversation);
  expect(c.conversation).not.toBe(a.conversation);
  expect((await conversationDetail(store, a.conversation)).branchesPreview).toEqual([
    { id: c.conversation, title: 'fork', atTurn: a.turn, interactionId: a.id },
  ]);
  const d = await conversationDetail(store, c.conversation);
  expect(d.forkedFrom?.removed).toBe(false);
  const page = await fragments(store, a.conversation, new URLSearchParams());
  // Force a real cursor by many turn summaries, with a cursor explicitly scoped to the source.
  const turnPage = await turns(store, a.conversation, new URLSearchParams({ limit: '1' }));
  await error(
    async () =>
      await turns(store, c.conversation, new URLSearchParams({ cursor: turnPage.cursor! })),
    400,
  );
  bounded(page);
  await remove(store, a.id);
  expect((await conversationDetail(store, c.conversation)).forkedFrom?.removed).toBe(true);
});

test('declared direct subagent counts belong only to the primary conversation', async () => {
  const store = fixture();
  const identity = (thread: string, parent?: string) => ({
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({
        thread_id: thread,
        session_id: 'session',
        parent_thread_id: parent,
      }),
    },
  });
  const input = [{ role: 'user', content: 'root' }];
  const root = await insert(store, envelope(input, undefined, identity('main')));
  const history = [...input, { role: 'assistant', content: 'answer' }];
  await insert(
    store,
    envelope([...history, { role: 'user', content: 'first' }], undefined, identity('main')),
  );
  const branch = await insert(
    store,
    envelope([...history, { role: 'user', content: 'fork' }], undefined, identity('main')),
  );
  const child = await insert(
    store,
    envelope([{ role: 'user', content: 'child' }], undefined, identity('child', 'main')),
  );
  const primary = await conversationDetail(store, root.conversation);
  expect(primary.subagentCount).toBe(1);
  expect(primary.subagentsPreview.map((row) => row.id)).toEqual([child.conversation]);
  const fork = await conversationDetail(store, branch.conversation);
  expect(fork.subagentCount).toBe(0);
  expect(fork.conversation.subagentCount).toBe(0);
  expect(fork.subagentsPreview).toEqual([]);
  const rows = (await conversations(store, new URLSearchParams())).rows;
  expect(rows.find((row) => row.id === root.conversation)!.subagentCount).toBe(1);
  expect(rows.find((row) => row.id === branch.conversation)!.subagentCount).toBe(0);
  expect(
    (await relations(store, root.conversation, new URLSearchParams(), 'branches')).rows[0]!
      .subagentCount,
  ).toBe(0);
});

test('image display exposes ordered placeholders and plain URL text without changing restored evidence', async () => {
  const store = fixture();
  const url = 'https://example.invalid/picture?<escaped>';
  const env = envelope([
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'before' },
        { type: 'input_image', image_url: url, detail: 'high' },
        { type: 'input_text', text: 'after' },
      ],
    },
  ]);
  const original = Buffer.from(JSON.stringify(env));
  const root = await insert(store, env);
  const all = (await collect(store, root.conversation)).all;
  const header = all.find((f) => f.type === 'message' && f.side === 'input');
  expect(header && header.type === 'message' && header.media).toEqual({ label: '图片' });
  const chunks = all.filter((f) => f.type === 'chunk' && f.messageId === `${root.id}:input:0`);
  expect(chunks.map((f) => f.type === 'chunk' && f.text)).toEqual([
    'before',
    '[图片]',
    url,
    'after',
  ]);
  expect(chunks.every((f) => f.type === 'chunk' && f.partKind === 'text')).toBe(true);
  expect(await store.restore(root.id)).toEqual(original);
});

test('UTF-8 budget bounds escaping-heavy list metadata and rejects oversize standalone data', async () => {
  const store = fixture();
  for (let i = 0; i < 20; i++) {
    const env = envelope([{ role: 'user', content: `${i}${'\u0001'.repeat(300)}` }]);
    env.context.model = '\u0001'.repeat(256);
    env.report.user = { id: i, username: '\u0001'.repeat(256) };
    env.report.token = { id: 2, name: '\u0001'.repeat(256) };
    await insert(store, env);
  }
  const p = await conversations(store, new URLSearchParams());
  bounded(p);
  expect(p.rows.length).toBeLessThan(20);
  expect(p.cursor).toBeString();
  const q = await requests(store, new URLSearchParams());
  bounded(q);
  expect(q.cursor).toBeString();
  await error(() => boundedJson({ text: '\u0000'.repeat(20000) }), 413);
});

test('upload projection preserves all active states while bounding maximal escaped hints and terminal receipts', () => {
  const hint = {
    request_id: '\u0000'.repeat(256),
    context: { format: '\u0000'.repeat(256), model: '\u0000'.repeat(256) },
  };
  const uploads = Array.from({ length: 116 }, (_, index) => ({
    upload_id: String(index),
    state: index < 100 ? 'complete' : 'partial',
    hint,
    hint_verified: false,
  }));
  const result = boundedUploads({ uploads });
  bounded(result);
  expect(result.omitted).toBeGreaterThan(0);
  expect(result.uploads.filter((row) => row.state === 'partial').length).toBe(16);
  expect(result.uploads.every((row) => row.hint_verified === false)).toBe(true);
});

test('status filters expose actual failures, and request rows retain nullable charges', async () => {
  const store = fixture();
  const media = envelope([
    {
      role: 'user',
      content: [{ type: 'input_image', image_url: 'https://example.invalid/never-fetch' }],
    },
  ]);
  media.report.request = { ...(media.report.request as object), media: [{ label: 'image' }] };
  const m = await insert(store, media);
  const failed = envelope([{ role: 'user', content: 'failure' }]);
  (failed.report.response as Record<string, unknown>).status = 500;
  failed.report.cost = null;
  const e = await insert(store, failed);
  const partial = envelope([{ role: 'user', content: 'partial' }]);
  (partial.report.response as Record<string, unknown>).truncated = true;
  const p = await insert(store, partial);
  expect(
    (await conversations(store, new URLSearchParams({ status: 'error' }))).rows.map((r) => r.id),
  ).toEqual([e.conversation]);
  expect(await requestDetail(store, p.id)).toMatchObject({ failed: false, truncated: true });
  for (const status of ['complete', 'partial', 'media']) {
    await error(async () => await conversations(store, new URLSearchParams({ status })), 400);
    await error(async () => await requests(store, new URLSearchParams({ status })), 400);
  }
  const errorRows = (
    await requests(
      store,
      new URLSearchParams({
        status: 'error',
        request: 'gateway-id',
        user: 'user',
        token: 'token',
        model: 'model',
      }),
    )
  ).rows;
  expect(errorRows.map((r) => r.recordId)).toEqual([e.id]);
  expect(errorRows[0]!.charge).toBeNull();
  expect(
    (await requests(store, new URLSearchParams())).rows.find((row) => row.recordId === m.id)
      ?.charge,
  ).toBe(0);
});

test('turn summaries expose stored protocol stop reasons without restoring evidence', async () => {
  const store = fixture();
  const env = envelope([], [], {}, 'gemini');
  env.report.request = {
    body: { contents: [{ role: 'user', parts: [{ text: 'synthetic limit' }] }] },
  };
  env.report.response = {
    status: 200,
    body: {
      candidates: [
        { content: { role: 'model', parts: [{ text: 'captured' }] }, finishReason: 'MAX_TOKENS' },
      ],
    },
  };
  const root = await insert(store, env);
  expect((await turns(store, root.conversation, new URLSearchParams())).turns[0]!.stopReason).toBe(
    'MAX_TOKENS',
  );
});

test('retry turns retain failed attempts, terminal status filters clear after success, historical request errors remain', async () => {
  const store = fixture();
  const input = [{ role: 'user', content: 'repeat this exact input' }];
  const declared = {
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'api-retry-thread' }) },
  };
  const fail = () => {
    const env = envelope(input, [], declared);
    (env.report.response as Record<string, unknown>).status = 502;
    return env;
  };
  const first = await insert(store, fail());
  const second = await insert(store, fail());
  expect(second.conversation).toBe(first.conversation);
  expect(
    (await conversations(store, new URLSearchParams({ status: 'error' }))).rows.map(
      (row) => row.id,
    ),
  ).toEqual([first.conversation]);
  const last = await insert(store, envelope(input, undefined, declared));
  expect(last.conversation).toBe(first.conversation);
  const page = await turns(store, first.conversation, new URLSearchParams());
  bounded(page);
  expect(
    page.turns.map((turn) => ({
      record: turn.recordId,
      retryOf: turn.retryOf,
      superseded: turn.superseded,
      failed: turn.failed,
    })),
  ).toEqual([
    { record: first.id, retryOf: null, superseded: true, failed: true },
    { record: second.id, retryOf: first.turn, superseded: true, failed: true },
    { record: last.id, retryOf: second.turn, superseded: false, failed: false },
  ]);
  expect((await conversations(store, new URLSearchParams({ status: 'error' }))).rows).toEqual([]);
  const row = (await conversations(store, new URLSearchParams())).rows[0]!;
  expect(row.hasError).toBe(false);
  expect(row).not.toHaveProperty('hasPartial');
  expect(row.ownTurns).toBe(3);
  expect(
    (await requests(store, new URLSearchParams({ status: 'error' }))).rows.map(
      (row) => row.recordId,
    ),
  ).toEqual([second.id, first.id]);
  const partial = envelope(input, [], declared);
  (partial.report.response as Record<string, unknown>).truncated = true;
  const latest = await insert(store, partial);
  expect(latest.conversation).toBe(first.conversation);
  expect(await requestDetail(store, latest.id)).toMatchObject({ failed: false, truncated: true });
  expect((await conversations(store, new URLSearchParams({ status: 'error' }))).rows).toEqual([]);
  expect(
    (await collect(store, first.conversation)).all.filter((fragment) => fragment.type === 'turn')
      .length,
  ).toBe(4);
});

test('retry metadata and list titles use persisted projections without restoring request evidence', async () => {
  const store = fixture();
  const declared = {
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({ thread_id: 'metadata-retry-thread' }),
    },
  };
  const first = await insert(
    store,
    envelope([{ role: 'user', content: 'metadata title' }], undefined, declared),
  );
  const latest = await insert(
    store,
    envelope([{ role: 'user', content: 'metadata title' }], undefined, declared),
  );
  const restore = store.restore;
  store.restore = () => {
    throw new Error('metadata list must not restore evidence');
  };
  try {
    const summary = (await turns(store, first.conversation, new URLSearchParams())).turns;
    expect(summary[1]!.retryOf).toBe(first.turn);
    expect(summary[0]!.superseded).toBe(true);
    expect((await conversations(store, new URLSearchParams())).rows[0]!.title).toBe(
      'metadata title',
    );
    expect((await requests(store, new URLSearchParams())).rows.map((row) => row.recordId)).toEqual([
      latest.id,
      first.id,
    ]);
  } finally {
    store.restore = restore;
  }
});

test('ordered partial prefix and announced item-id links retain echoed client output as incomplete-parent input', async () => {
  const store = fixture();
  const ids: Awaited<ReturnType<typeof insert>>[] = [];
  for (const env of partialLoopFixtures()) ids.push(await insert(store, env));
  expect(new Set(ids.map((row) => row.conversation)).size).toBe(1);
  const rows = await store.db
    .query<
      {
        id: number;
        parent_id: number | null;
        parent_coverage: number;
        input_count: number;
        link_rule: string | null;
      },
      []
    >('SELECT id,parent_id,parent_coverage,input_count,link_rule FROM requests ORDER BY id')
    .all();
  expect(rows.map((row) => row.parent_id)).toEqual([null, ids[0]!.id, ids[1]!.id, ids[2]!.id]);
  expect(rows[1]!.parent_coverage).toBe(3);
  expect(rows[2]!.parent_coverage).toBe(rows[1]!.input_count);
  expect(rows[3]!.parent_coverage).toBe(rows[2]!.input_count);
  const page = await turns(store, ids[0]!.conversation, new URLSearchParams());
  bounded(page);
  expect(page.turns.map((turn) => turn.linkRule)).toEqual([
    null,
    'prefix_partial',
    'prefix_partial',
    'prefix_partial',
  ]);
  const third = (await collect(store, ids[0]!.conversation, ids[2]!.turn)).all;
  const thirdInput = third.filter(
    (fragment): fragment is Extract<Fragment, { type: 'message' }> =>
      fragment.type === 'message' &&
      fragment.turnIndex === ids[2]!.turn &&
      fragment.side === 'input',
  );
  expect(thirdInput.map((fragment) => fragment.kind)).toEqual(['tool_call', 'tool_result']);
  const thirdMessages = new Set(thirdInput.map((fragment) => fragment.messageId));
  const thirdText = third.flatMap((fragment) =>
    fragment.type === 'chunk' && thirdMessages.has(fragment.messageId) ? [fragment.text] : [],
  );
  expect(thirdText).toEqual(['{"step":2}', 'Synthetic tool result 42']);
  await remove(store, ids[1]!.id);
  const after = (await collect(store, ids[0]!.conversation, ids[2]!.turn)).all;
  expect(
    after.filter(
      (fragment) =>
        fragment.type === 'message' &&
        fragment.turnIndex === ids[2]!.turn &&
        fragment.side === 'input',
    ).length,
  ).toBe(2);
});

function withThinking(env: Envelope, model: string, effort: string) {
  env.context.model = model;
  const { body } = env.report.request as { body: Record<string, unknown> };
  body.reasoning = { effort };
  return env;
}

test('each response, step and request keeps its own model and effort without restoring archives', async () => {
  const store = fixture();
  const start = await insert(
    store,
    withThinking(
      declaredInteraction(
        'mixed',
        'group',
        'start',
        [{ role: 'user', content: 'Question' }],
        [answer('partial_answer', 'First')],
      ),
      'model-A',
      'high',
    ),
  );
  const finish = await insert(
    store,
    withThinking(
      declaredInteraction(
        'mixed',
        'group',
        'finish',
        [{ role: 'user', content: 'Supplement' }],
        [answer('final_answer', 'Last')],
        'start',
      ),
      'model-B',
      'xhigh',
    ),
  );
  expect(start.conversation).toBe(finish.conversation);
  store.restore = () => {
    throw new Error('metadata must not restore evidence');
  };
  const params = new URLSearchParams();
  const detail = await conversationDetail(store, start.conversation);
  expect(detail.conversation.modelCount).toBe(2);
  const group = (await interactions(store, start.conversation, params)).interactions[0]!;
  expect(group.messages.map((m) => [m.text, m.model, m.thinking?.effort])).toEqual([
    ['Question', undefined, undefined],
    ['First', 'model-A', 'high'],
    ['Supplement', undefined, undefined],
    ['Last', 'model-B', 'xhigh'],
  ]);
  expect(
    (await turns(store, start.conversation, params)).turns.map((t) => t.thinking?.effort),
  ).toEqual(['high', 'xhigh']);
  expect((await requests(store, params)).rows.map((r) => r.thinking?.effort)).toEqual([
    'xhigh',
    'high',
  ]);
  expect((await requestDetail(store, start.id)).thinking).toEqual({ effort: 'high' });
  const headers = {
    authorization: `Basic ${Buffer.from('admin:synthetic-admin-password').toString('base64')}`,
  };
  const endpoint = async (name: 'models' | 'steps', query = '') =>
    await conversationHttp(
      new Request(`http://local/${query}`, { headers }),
      store,
      name,
      String(start.conversation),
    );
  const models = await endpoint('models');
  expect(models.status).toBe(200);
  expect(models.headers.get('cache-control')).toBe('no-store');
  expect(await models.json()).toMatchObject({ rows: [{ model: 'model-A' }, { model: 'model-B' }] });
  expect(
    await (await endpoint('steps', `?view=requests&interaction=${group.id}`)).json(),
  ).toMatchObject({
    turns: [
      { model: 'model-A', thinking: { effort: 'high' } },
      { model: 'model-B', thinking: { effort: 'xhigh' } },
    ],
  });
});

test('a verified reply retains the original model and effort even when the witness changes both', async () => {
  const store = fixture();
  const origin = await insert(
    store,
    withThinking(replayOrigin('models', 'origin'), 'first', 'medium'),
  );
  const witness = await insert(
    store,
    withThinking(replayWitness('models', 'later', 'Captured exactly'), 'second', 'low'),
  );
  expect(await selectedReply(store, origin)).toMatchObject({
    text: 'Captured exactly',
    model: 'first',
    thinking: { effort: 'medium' },
    verifiedBy: { recordId: witness.id },
  });
});

test('thinking projection is sparse, repairable, atomic and removed with its archived request', async () => {
  const store = fixture();
  const original = withThinking(envelope(), 'original', 'low');
  original.context.upstreamModel = 'mapped';
  const first = await insert(store, original);
  const second = await insert(store);
  const bytes = await store.restore(first.id);
  const count = async () =>
    await store.db.query('SELECT count(*) AS n FROM request_thinking').get();
  expect(await count()).toEqual({ n: 1 });
  expect((await requestDetail(store, second.id)).thinking).toBeUndefined();
  await store.db.exec('DELETE FROM request_thinking');
  expect((await requestDetail(store, first.id)).thinking).toBeUndefined();
  expect(await store.rebuildThinking()).toBe(2);
  expect((await requestDetail(store, first.id)).thinking).toEqual({
    effort: 'low',
    upstreamModel: 'mapped',
  });
  expect(await store.restore(first.id)).toEqual(bytes);
  await store.db.query("UPDATE requests SET body_hash='bad' WHERE id=?").run(second.id);
  await expect(async () => await store.rebuildThinking()).toThrow();
  expect(await count()).toEqual({ n: 1 });
  await remove(store, first.id);
  expect(await count()).toEqual({ n: 0 });
});

test('replayed answers use the same PostgreSQL-safe preview as direct replies', async () => {
  const store = fixture();
  const origin = await insert(store, replayOrigin('replay-unicode', 'first'));
  await insert(store, replayWitness('replay-unicode', 'later', 'Captured 😀\ud83d\0'));
  expect(
    await store.db
      .query("SELECT preview_json::json->>'text' AS text FROM reply_replay_proofs")
      .get(),
  ).toEqual({ text: 'Captured 😀��' });
  expect(await selectedReply(store, origin)).toMatchObject({ text: 'Captured 😀��' });
});

test('list ranks replays before filters and changes ownership after expiry and rebuild', async () => {
  const store = fixture();
  const prompt = { id: 'source', type: 'message', role: 'user', content: 'First prompt' };
  const original = declaredInteraction('scoped', 'group1', 'a', [prompt], []);
  original.report.startedAt = 1000;
  const first = await insert(store, original, 1100);
  const follow = declaredInteraction('scoped', 'group2', 'b', [prompt], [], 'a');
  follow.report.startedAt = 2000;
  follow.context.model = 'second';
  const second = await insert(store, follow, 2100);
  expect(first.conversation).toBe(second.conversation);
  const scoped = async (query: string) =>
    (await conversations(store, new URLSearchParams(query))).rows[0]?.match;
  expect(await scoped('')).toMatchObject({ turnIndex: 2, preview: 'First prompt' });
  for (const filter of [
    'model=second',
    'from=1500',
    'sort=cost&source=synthetic&userId=1&tokenId=2&from=1500',
  ]) {
    expect(await scoped(filter)).toMatchObject({ turnIndex: 2, preview: null });
  }
  await store.rebuildConversations();
  expect((await scoped('model=second'))?.preview).toBeNull();
  await remove(store, first.id);
  expect((await scoped('model=second'))?.preview).toBe('First prompt');
});

test('list uses the group clock even when the step missing a start has no prompt', async () => {
  const store = fixture();
  const prompt = { id: 'item', type: 'message', role: 'user', content: 'Late upload' };
  const put = async (id: string, input: unknown[], time?: number) => {
    const env = declaredInteraction('list-clock', 'one', id, input, [], id);
    if (time !== undefined) env.report.startedAt = time;
    return insert(store, env);
  };
  const preview = async () =>
    (await conversations(store, new URLSearchParams('from=2000&to=2000'))).rows[0]?.match?.preview;
  await put('one', [prompt], 2000);
  expect(await preview()).toBe('Late upload');
  await put('two', [prompt], 1000);
  expect(await preview()).toBeNull();
  const missing = await put('three', []);
  expect(await preview()).toBe('Late upload');
  await remove(store, missing.id);
  expect(await preview()).toBeNull();
});

test('full pages batch previews, anchors, parent labels and unsafe cost checks', async () => {
  const store = fixture();
  await store.db.ready();
  await store.db.exec(`
    INSERT INTO conversations(source,protocol,title,first_at,last_at,own_turns)
      SELECT 'test','test','title '||i,i,i,1 FROM generate_series(1,51) i;
    INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,body_hash,body_length,storage_mode,conversation_id,turn_index,charge_quota,charge_usd)
      SELECT i,'test',i::text,'id','m','','u','k','ok',0,0,'digest',1,'whole_zstd',i,1,3,0.2 FROM generate_series(1,51) i;
    INSERT INTO threads(thread_key,source,user_id,token_id,protocol,primary_conversation_id,subagent_of)
      SELECT 'thread-'||id,'test','1','1','test',id,1 FROM conversations WHERE id>1;
    UPDATE conversations SET thread_key='thread-'||id WHERE id>1;
    INSERT INTO interaction_groups SELECT id,id,'group',1 FROM requests;
    INSERT INTO interaction_steps SELECT id,id,id,1 FROM requests;
    INSERT INTO interaction_messages(request_id,side,message_index,kind,preview_json)
      SELECT id,'input',0,'prompt','{"text":"   ","media":{"label":"image"}}' FROM requests WHERE id<>50;
  `);
  const spy = spyOn(store.db, 'execute');
  try {
    const { rows, cursor } = await conversations(store, new URLSearchParams());
    expect(spy).toHaveBeenCalledTimes(2);
    expect(rows).toHaveLength(50);
    expect(rows[0]?.subagentOf).toEqual({ id: 1, title: 'title 1' });
    expect(rows[0]?.match).toMatchObject({ at: 51, turnIndex: 1, preview: 'image' });
    expect(rows[1]?.match?.preview).toBeNull();
    expect(
      (await conversations(store, new URLSearchParams({ cursor: cursor! }))).rows.map(
        (row) => row.id,
      ),
    ).toEqual([1]);
    await store.db.exec('UPDATE conversations SET known_charge=1e20');
    spy.mockClear();
    const scoped = await conversations(store, new URLSearchParams('model=m&sort=cost'));
    expect(spy).toHaveBeenCalledTimes(3);
    expect(scoped.rows).toHaveLength(50);
    expect(scoped.rows.every((row) => row.archivedCost.quota.total === 3)).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

test('reader checks process presence once per group even for many repeated inputs', async () => {
  const store = fixture();
  const repeated = { id: 'stable-id', type: 'message', role: 'user', content: 'Replayed' };
  const first = await insert(
    store,
    declaredInteraction('repeat-batch', 'same', '0', [repeated], []),
  );
  const inspect = async () => {
    const spy = spyOn(store.db, 'execute');
    try {
      const result = await interactions(store, first.conversation, new URLSearchParams());
      expect(result.interactions).toHaveLength(1);
      expect(result.interactions[0]!.messages.map((m) => m.text)).toEqual(['Replayed']);
      expect(result.interactions[0]!.hasProcess).toBe(false);
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };
  const initial = await inspect();
  for (let i = 1; i <= 10; i++)
    await insert(
      store,
      declaredInteraction('repeat-batch', 'same', String(i), [repeated], [], String(i - 1)),
    );
  expect(await inspect()).toBe(initial);
});

test('batch and reader retain the same input coordinates across replays, missing clocks and filters', async () => {
  const store = fixture();
  const prompt = { id: 'p', type: 'message', role: 'user', content: 'shared' };
  const put = async (
    thread: string,
    group: string,
    id: string,
    items: unknown[],
    time?: number,
  ) => {
    const env = declaredInteraction(thread, group, id, items, []);
    if (time !== undefined) env.report.startedAt = time;
    return insert(store, env);
  };
  const a = await put('one', 'first', 'a', [prompt, prompt, { ...prompt, id: undefined }], 3000);
  const b = await put('one', 'first', 'b', [prompt, { ...prompt, id: 'other' }], 2000);
  const c = await put('one', 'second', 'c', [prompt, { ...prompt, id: undefined }], 1000);
  const d = await put('two', 'first', 'd', [prompt, prompt], 1000);
  expect([b.conversation, c.conversation]).toEqual([a.conversation, a.conversation]);
  expect(d.conversation).not.toBe(a.conversation);
  const ids = [a.conversation, d.conversation];
  const compare = async () => {
    const steps = await store.db
      .query<{ request_id: number; group_id: number }>(
        'SELECT request_id,group_id FROM interaction_steps',
      )
      .all();
    const expected: string[] = [];
    for (const step of steps) {
      const presentation = await interactionPresentation(store, step.group_id);
      for (const id of await timelineMessageIds(store, presentation, step.request_id))
        if (id.startsWith('input:')) expected.push(step.request_id + ':' + id);
    }
    expect(expected.length).toBeGreaterThan(3);
    for (const record of [undefined, a.id, b.id, c.id, d.id]) {
      const actual = await store.db
        .query<{ request_id: number; message_index: number }>(
          retainedPromptsSql(ids, record ? 'AND r.id=?' : ''),
        )
        .all(...(record ? [record] : []), ...ids);
      expect(actual.map((row) => row.request_id + ':input:' + row.message_index).sort()).toEqual(
        expected.filter((item) => !record || item.startsWith(record + ':')).sort(),
      );
    }
  };
  await compare();
  const empty = await put('one', 'first', 'empty', []);
  await compare();
  await remove(store, empty.id);
  await remove(store, b.id);
  await compare();
});
