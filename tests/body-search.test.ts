import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BodySearchInput } from '../src/body-search-contracts';
import type { Envelope } from '../src/contracts';
import { bodySearch, bodySearchHttp } from '../src/server/body-search';
import { textContinuation } from '../src/server/conversation-api';
import { interactionMessages, interactions } from '../src/server/interaction-api';
import { Ledger } from '../src/server/storage';

const fixtures: { store: Ledger; dir: string }[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-body-search-'));
  const store = new Ledger({
    database: join(dir, 'ledger.sqlite'),
    source: 'synthetic',
    maxStorageBytes: 128 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 32 * 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    maintenanceMs: 30000,
  });
  fixtures.push({ store, dir });
  return store;
}

afterEach(() => {
  for (const { store, dir } of fixtures.splice(0)) {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function responseItem(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text }],
    ...extra,
  };
}

function envelope(input: unknown[], output: unknown[] = [responseItem('finished')]): Envelope {
  return {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: { format: 'openai_responses', model: 'gpt-test' },
    report: {
      requestId: crypto.randomUUID(),
      user: { id: 1, username: 'user' },
      token: { id: 2, name: 'token' },
      request: { body: { input } },
      response: { status: 200, body: { id: crypto.randomUUID(), status: 'completed', output } },
    },
  };
}
const user = (content: string) => ({ role: 'user', content });
const insert = (store: Ledger, env: Envelope) => store.ingest(Buffer.from(JSON.stringify(env)));
function remove(store: Ledger, id: number) {
  store.db.transaction(() =>
    (store as unknown as { deleteRoot(id: number): void }).deleteRoot(id),
  )();
}

test('search selects literal multilingual and code text, with deep source anchors', async () => {
  const store = fixture();
  const needle = '词组[code/*😀*/]';
  const leading = '😀'.repeat(20_000);
  const env = envelope(
    [
      user('excluded historical user'),
      responseItem('excluded historical model'),
      { role: 'system', content: 'excluded instruction' },
      { type: 'function_call_output', call_id: 'call-tool', output: 'excluded tool result' },
      ...Array.from({ length: 12 }, (_, index) => user(`short prompt ${index}`)),
      user(leading + needle),
    ],
    [responseItem('answer: 单字与词组')],
  );
  env.report.startedAt = 1720000000000;
  const { id } = await insert(store, env);
  const long = bodySearch(store, { query: needle.toUpperCase() }).rows[0]!;
  expect(long).toMatchObject({
    recordId: id,
    at: env.report.startedAt,
    timeSource: 'started',
    role: 'user',
  });
  expect(long.excerpt.matchStart).toBe(leading.length);
  const { text, start, matchStart, matchEnd } = long.excerpt;
  expect(text.slice(matchStart - start, matchEnd - start)).toBe(needle);
  expect(textContinuation(store, long.textContinuation)).toMatchObject({
    messageId: long.messageId,
    offset: start,
    text,
  });
  const first = interactions(store, long.conversationId, new URLSearchParams());
  expect(first.interactions[0]!.messages.every((msg) => msg.id !== long.messageId)).toBe(true);
  const anchor = interactionMessages(
    store,
    long.conversationId,
    new URLSearchParams({
      interaction: String(long.interactionId),
      messages: long.messageCursor!,
    }),
  );
  expect(anchor.messages[0]!.id).toBe(long.messageId);
  expect(bodySearch(store, { query: '单' }).rows[0]!.role).toBe('assistant');
  expect(bodySearch(store, { query: '词组' }).rows.map((hit) => hit.role)).toEqual([
    'assistant',
    'user',
  ]);
  expect(bodySearch(store, { query: 'excluded' }).rows).toEqual([]);
  expect(bodySearch(store, { query: '词', from: 1720000000001 }).rows).toEqual([]);
  expect(bodySearch(store, { query: '词', to: 1719999999999 }).rows).toEqual([]);
  expect(
    bodySearch(store, { query: '词', from: 1720000000000, to: 1720000000000 }).rows,
  ).toHaveLength(2);
  expect(bodySearch(store, { query: '词', model: 'anything-else' }).rows).toEqual([]);
});

test('independent equal prompts paginate, authenticate, rebuild and follow deletion', async () => {
  const store = fixture();
  const query = '隐私&%_';
  const { id: first } = await insert(store, envelope([user(query)]));
  const { id: second } = await insert(store, envelope([user(query)]));
  const input: BodySearchInput = { query, limit: 1, user: 'user', token: 'token', kind: 'main' };
  const before = bodySearch(store, input);
  expect(before.rows.map((hit) => hit.recordId)).toEqual([second]);
  expect(before.rows[0]!.timeSource).toBe('received');
  expect(before.cursor).toBeString();
  expect(Buffer.from(before.cursor!.split('.')[0]!, 'base64url').toString()).not.toContain(query);
  expect(() => bodySearch(store, { ...input, query: 'another', cursor: before.cursor })).toThrow(
    'invalid_cursor',
  );
  const remaining = { ...input, cursor: before.cursor! };
  expect(bodySearch(store, remaining).rows.map((hit) => hit.recordId)).toEqual([first]);
  store.rebuildConversations();
  expect(bodySearch(store, input)).toEqual(before);
  expect(store.integrity().mismatches).toBe(0);
  remove(store, second);
  expect(bodySearch(store, remaining).rows.map((hit) => hit.recordId)).toEqual([first]);
  expect(
    store.db.query('SELECT 1 FROM body_search_candidates WHERE request_id=?').get(second),
  ).toBeNull();

  const url = 'http://localhost/api/body-search';
  const auth = `Basic ${Buffer.from(`${store.config.adminUser}:${store.config.adminPassword}`).toString('base64')}`;
  const post = (body: string, headers: Record<string, string> = {}) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const unauthorized = await bodySearchHttp(post(JSON.stringify(input)), store);
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get('cache-control')).toContain('no-store');
  expect(
    (
      await bodySearchHttp(
        post(JSON.stringify(input), {
          authorization: auth,
          origin: 'http://other.test',
        }),
        store,
      )
    ).status,
  ).toBe(403);
  expect((await bodySearchHttp(post('invalid', { authorization: auth }), store)).status).toBe(400);
  expect(
    (await bodySearchHttp(post(' '.repeat(16385), { authorization: auth }), store)).status,
  ).toBe(413);
  const response = await bodySearchHttp(
    post(JSON.stringify(input), { authorization: auth }),
    store,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual(bodySearch(store, input));
  const secureOrigin = { authorization: auth, origin: 'https://localhost' };
  const browserPost = (site: string) =>
    bodySearchHttp(post(JSON.stringify(input), { ...secureOrigin, 'sec-fetch-site': site }), store);
  expect((await browserPost('same-origin')).status).toBe(200);
  expect((await browserPost('cross-site')).status).toBe(403);
});

function declare(env: Envelope, turn: string, startedAt: number) {
  const body = (env.report.request as { body: Record<string, unknown> }).body;
  body.client_metadata = {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread', turn_id: turn }),
  };
  env.report.startedAt = startedAt;
  return env;
}

test('only a valid current witness extends a captured output hit at its original coordinates', async () => {
  const store = fixture();
  const original = declare(envelope([user('real prompt')]), 'original', 500);
  original.report.response = {
    stream: true,
    status: 200,
    truncated: true,
    events: [
      {
        data: {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...responseItem('', { id: 'msg_capture', status: 'in_progress' }), content: [] },
        },
      },
      {
        data: {
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          item_id: 'msg_capture',
          delta: 'Captured ',
        },
      },
    ],
  };
  const { id } = await insert(store, original);
  const query = 'verified-tail';
  expect(bodySearch(store, { query }).rows).toEqual([]);
  const witness = declare(
    envelope([
      responseItem(`Captured ${'😀'.repeat(2200)}${query}`, {
        id: 'msg_capture',
        status: 'completed',
      }),
      user('follow up'),
    ]),
    'later',
    1000,
  );
  const { id: witnessId } = await insert(store, witness);
  const [hit] = bodySearch(store, { query }).rows;
  expect(hit).toMatchObject({ messageId: `${id}:output:0`, at: 500, messageCursor: null });
  expect(textContinuation(store, hit!.textContinuation).text).toContain(query);
  remove(store, witnessId);
  expect(bodySearch(store, { query }).rows).toEqual([]);
  expect(() => textContinuation(store, hit!.textContinuation)).toThrow('message_not_found');
});

test('bounded scans resume past an empty candidate page', async () => {
  const store = fixture();
  const query = 'rare oldest term';
  const { id } = await insert(store, envelope([user(query)]));
  for (let index = 0; index < 70; index++) {
    const env = envelope([user(`new prompt ${index}`)]);
    env.context.model = 'excluded-model';
    await insert(store, env);
  }
  const first = bodySearch(store, { query, model: 'gpt-test' });
  expect(first.rows).toEqual([]);
  expect(first.cursor).toBeString();
  const second = bodySearch(store, { query, model: 'gpt-test', cursor: first.cursor! });
  expect(second.rows.map((hit) => hit.recordId)).toEqual([id]);
  expect(second.cursor).toBeNull();
});

test('the four adapters supply searchable user and assistant text without special declarations', async () => {
  const store = fixture();
  const query = '相同正文';
  const prompt = user(query);
  const inputs = [
    [
      'openai',
      { messages: [prompt] },
      {
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: query } }],
      },
    ],
    [
      'claude',
      { messages: [prompt] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: query }],
        stop_reason: 'end_turn',
      },
    ],
    [
      'gemini',
      { contents: [{ role: 'user', parts: [{ text: query }] }] },
      {
        candidates: [
          { content: { role: 'model', parts: [{ text: query }] }, finishReason: 'STOP' },
        ],
      },
    ],
    [
      'openai_responses',
      { input: [prompt] },
      {
        id: 'fourth',
        status: 'completed',
        output: [responseItem(query)],
      },
    ],
  ] as const;
  const ids = [];
  for (const [format, request, response] of inputs) {
    const env = envelope([]);
    env.context.format = format;
    env.report.request = { body: request };
    env.report.response = { status: 200, body: response };
    ids.push((await insert(store, env)).id);
  }
  const hits = bodySearch(store, { query }).rows;
  for (const id of ids)
    expect(hits.filter((hit) => hit.recordId === id).map((hit) => hit.role)).toEqual([
      'assistant',
      'user',
    ]);
});
