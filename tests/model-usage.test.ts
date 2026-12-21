import { afterEach, expect, test } from 'bun:test';
import type { Envelope } from '../src/contracts';
import { API_RESPONSE_MAX_BYTES } from '../src/conversation-contracts';
import { modelUsage } from '../src/server/model-usage';
import { Ledger } from './support/postgres';

const stores: Ledger[] = [];
const noParams = new URLSearchParams();

function fixture() {
  const store = new Ledger({
    database: 'isolated',
    source: 'synthetic',
    maxStorageBytes: 32_000_000,
    reserveBytes: 256_000,
    maxBodyBytes: 1_048_576,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    maintenanceMs: 30_000,
  });
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

const user = (content: string) => ({ role: 'user', content });
const assistant = { role: 'assistant', content: 'answer' };

function envelope(model: string, input: unknown[], usage?: unknown, cost?: unknown): Envelope {
  return {
    version: 2,
    source: 'synthetic',
    upload_id: crypto.randomUUID(),
    context: { format: 'openai_responses', model },
    report: {
      requestId: crypto.randomUUID(),
      user: { id: 1 },
      token: { id: 2 },
      usage,
      cost,
      request: { body: { input } },
      response: {
        status: 200,
        body: {
          id: crypto.randomUUID(),
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'answer' }],
            },
          ],
        },
      },
    },
  };
}

async function insert(store: Ledger, value: Envelope) {
  const { id } = await store.ingest(Buffer.from(JSON.stringify(value)));
  const row = (await store.db
    .query<{ conversation_id: number | null }, [number]>(
      'SELECT conversation_id FROM requests WHERE id=?',
    )
    .get(id))!;
  return { id, conversation: row.conversation_id! };
}

function cost(
  requestCount: number,
  quota: [total: number | null, known: number],
  usd: [total: number | null, known: number],
) {
  return {
    requestCount,
    quota: { total: quota[0], knownCount: quota[1], missingCount: requestCount - quota[1] },
    usd: { total: usd[0], knownCount: usd[1], missingCount: requestCount - usd[1] },
  };
}

test('model usage counts retained own attempts, keeps unknowns and excludes inherited requests', async () => {
  const store = fixture();
  const first = [user('first question')];
  const second = [...first, assistant, user('follow-up')];
  const root = await insert(
    store,
    envelope(
      'alpha',
      first,
      {
        promptTokens: 0,
        completionTokens: 0,
        inputTokensTotal: 20,
      },
      { quota: 7, usd: 0 },
    ),
  );
  const error = envelope('alpha', second, { completionTokens: 3 }, { usd: 0.25 });
  error.report.error = { status: 502 };
  const failed = await insert(store, error);
  const success = await insert(
    store,
    envelope(
      'beta',
      second,
      { promptTokens: 4, inputTokensTotal: 94, completionTokens: 7 },
      { quota: 0 },
    ),
  );
  const unknown = await insert(store, envelope('', [...second, assistant, user('next question')]));
  const fork = await insert(
    store,
    envelope(
      'fork-model',
      [...first, assistant, user('edited follow-up')],
      {
        promptTokens: 2,
        completionTokens: 0,
      },
      { quota: 1, usd: 0.5 },
    ),
  );
  expect([failed.conversation, success.conversation, unknown.conversation]).toEqual(
    Array(3).fill(root.conversation),
  );
  expect(fork.conversation).not.toBe(root.conversation);
  expect(
    await store.db
      .query('SELECT forked_from_conversation, inherited_turns FROM conversations WHERE id=?')
      .get(fork.conversation),
  ).toEqual({ forked_from_conversation: root.conversation, inherited_turns: 1 });
  expect(await store.db.query('SELECT superseded FROM requests WHERE id=?').get(failed.id)).toEqual(
    {
      superseded: 1,
    },
  );

  const search = async (recordCost: unknown, consumer: number | null) => {
    const value = envelope(
      'search-model',
      [],
      { promptTokens: 999, completionTokens: 999 },
      recordCost,
    );
    value.context.format = 'openai_alpha_search';
    const record = await insert(store, value);
    expect(record.conversation).toBeNull();
    if (consumer !== null)
      await store.db
        .query('INSERT INTO search_links VALUES(?,?,0,0,?)')
        .run(record.id, consumer, 'synthetic-call');
  };
  await search({ quota: 10 }, root.id);
  await search({ quota: 0, usd: 0.125 }, success.id);
  await search({ quota: 99, usd: 9 }, null);

  // These aggregates remain available when the archived payload cannot be restored.
  await store.db.exec("UPDATE request_payloads SET payload=decode('00','hex')");
  expect(await modelUsage(store, root.conversation, noParams)).toEqual({
    rows: [
      {
        model: '',
        inputTotalTokens: null,
        outputTokens: null,
        archivedCost: cost(1, [null, 0], [null, 0]),
      },
      {
        model: 'alpha',
        inputTotalTokens: null,
        outputTokens: 3,
        archivedCost: cost(2, [7, 1], [0.25, 2]),
      },
      {
        model: 'beta',
        inputTotalTokens: 94,
        outputTokens: 7,
        archivedCost: cost(1, [0, 1], [null, 0]),
      },
    ],
    searches: cost(2, [10, 2], [0.125, 1]),
    cursor: null,
  });
  expect(await modelUsage(store, fork.conversation, noParams)).toEqual({
    rows: [
      {
        model: 'fork-model',
        inputTotalTokens: 2,
        outputTokens: 0,
        archivedCost: cost(1, [1, 1], [0.5, 1]),
      },
    ],
    searches: null,
    cursor: null,
  });
});

test('model usage keeps an unsafe, negative or fractional token subtotal unknown', async () => {
  const store = fixture();
  const first = [user('first')];
  const root = await insert(
    store,
    envelope('same-model', first, {
      promptTokens: Number.MAX_SAFE_INTEGER,
      completionTokens: -1,
    }),
  );
  await insert(
    store,
    envelope('same-model', [...first, assistant, user('next')], {
      promptTokens: 1,
      completionTokens: 2.5,
    }),
  );
  expect((await modelUsage(store, root.conversation, noParams)).rows).toEqual([
    {
      model: 'same-model',
      inputTotalTokens: null,
      outputTokens: null,
      archivedCost: cost(2, [null, 0], [null, 0]),
    },
  ]);
});

test('model usage pages escaped model names within the byte budget and scopes signed positions', async () => {
  const store = fixture();
  const models = Array.from(
    { length: 50 },
    (_, index) => `${'\u0001'.repeat(253)}${String(index).padStart(3, '0')}`,
  );
  let conversationId = 0;
  for (const model of [...models].reverse()) {
    const value = envelope(model, [user(model.slice(-3))]);
    value.report.request = {
      body: {
        input: [user(model.slice(-3))],
        client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'same-thread' }) },
      },
    };
    const request = await insert(store, value);
    conversationId ||= request.conversation;
    expect(request.conversation).toBe(conversationId);
  }
  const other = await insert(store, envelope('unrelated', [user('other')]));
  const params = new URLSearchParams({ limit: '50' });
  const first = await modelUsage(store, conversationId, params);
  expect(first.cursor).toEqual(expect.any(String));
  expect(first.rows.length).toBeLessThan(50);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(API_RESPONSE_MAX_BYTES);
  params.set('cursor', first.cursor!);
  const second = await modelUsage(store, conversationId, params);
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(API_RESPONSE_MAX_BYTES);
  expect([...first.rows, ...second.rows].map((row) => row.model)).toEqual(models);
  expect(second.cursor).toBeNull();

  await expect(async () => await modelUsage(store, other.conversation, params)).toThrow(
    'invalid_cursor',
  );
  params.set('cursor', `${first.cursor}x`);
  await expect(async () => await modelUsage(store, conversationId, params)).toThrow(
    'invalid_cursor',
  );
  for (const query of ['limit=0', 'limit=51', 'limit=01', 'limit=2&limit=3', 'from=0'])
    await expect(
      async () => await modelUsage(store, conversationId, new URLSearchParams(query)),
    ).toThrow('invalid_filter');
  await expect(async () => await modelUsage(store, other.conversation + 1, noParams)).toThrow(
    'conversation_not_found',
  );
});

test('model ordering survives additional requests and eviction of the cursor model', async () => {
  const store = fixture();
  const add = async (model: string, prompt: string) => {
    const value = envelope(model, []);
    value.report.request = {
      body: {
        input: [user(prompt)],
        client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'live' }) },
      },
    };
    return insert(store, value);
  };
  const first = await add('alpha', 'first');
  await add('beta', 'second');
  const { cursor } = await modelUsage(
    store,
    first.conversation,
    new URLSearchParams({ limit: '1' }),
  );
  expect(cursor).toBeString();
  await add('beta', 'third');
  const next = async () =>
    (await modelUsage(store, first.conversation, new URLSearchParams({ cursor: cursor! }))).rows;
  expect(await next()).toMatchObject([{ model: 'beta', archivedCost: { requestCount: 2 } }]);
  await store.db.transaction(() =>
    (store as unknown as { deleteRoot(id: number): Promise<void> }).deleteRoot(first.id),
  );
  expect(await next()).toMatchObject([{ model: 'beta', archivedCost: { requestCount: 2 } }]);
});
