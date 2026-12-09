import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Envelope } from '../src/contracts';
import type { GatewayAuditResult, GatewayLogResult, GatewayWindow } from '../src/gateway-contracts';
import type { Config } from '../src/server/config';
import { auditIntervalMs, GatewayAudit } from '../src/server/gateway-audit';
import { GatewayClient } from '../src/server/gateway-client';
import { type GatewayConfig, loadGatewayConfig } from '../src/server/gateway-config';
import { GatewayDetail } from '../src/server/gateway-detail';
import { gatewayAuditHttp, gatewayLogHttp } from '../src/server/gateway-http';
import { Ledger } from '../src/server/storage';
import { Transport } from '../src/server/transport';
import { transfer } from './transfer-helpers';

const gateway: GatewayConfig = {
  origin: 'http://gateway.invalid',
  pat: 'nap_fixture_only',
  auditEnabled: false,
};
const config: Config = {
  database: ':memory:',
  maxStorageBytes: 64 * 1024 * 1024,
  reserveBytes: 1024 * 1024,
  maxBodyBytes: 1024 * 1024,
  adminUser: 'admin',
  adminPassword: 'synthetic-admin-password',
  ingestToken: 'synthetic-ingest-token',
  source: 'synthetic',
  maintenanceMs: 30_000,
  gateway,
};
const stores = new Set<Ledger>();
const directories = new Set<string>();
function open(options: Partial<Config> = {}) {
  const store = new Ledger({ ...config, ...options });
  stores.add(store);
  return store;
}
function close(store: Ledger) {
  stores.delete(store);
  store.db.close();
}
afterEach(() => {
  for (const store of stores) close(store);
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
  directories.clear();
});

const second = Math.floor(Date.now() / 1000) - 900;
const admin = `Basic ${Buffer.from(`${config.adminUser}:${config.adminPassword}`).toString('base64')}`;
const liveSignal = () => new AbortController().signal;

function envelope(
  requestId: string,
  format = 'openai_responses',
  tokenId: number | null = 22,
): Envelope {
  return {
    version: 1,
    source: config.source,
    upload_id: crypto.randomUUID(),
    context: { format, model: 'fixture-model' },
    report: {
      requestId,
      user: { id: 11 },
      token: { id: tokenId },
      cost: { quota: 31 },
      request: {
        body: { input: [{ role: 'user', content: 'a very long input message '.repeat(250) }] },
      },
      response: {
        status: 200,
        body: {
          id: crypto.randomUUID(),
          object: 'response',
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

async function insert(store: Ledger, value: Envelope, receivedAt?: number) {
  return (await store.ingest(Buffer.from(JSON.stringify(value)), { receivedAt })).id;
}

function row(requestId: string, override: Record<string, unknown> = {}) {
  return {
    id: 15,
    type: 2,
    request_id: requestId,
    user_id: 11,
    token_id: 22,
    created_at: second,
    model_name: 'fixture-model',
    channel: 9,
    channel_name: 'test channel',
    upstream_request_id: 'upstream-fixture-id',
    prompt_tokens: 18,
    completion_tokens: 6,
    quota: 34,
    use_time: 1,
    is_stream: false,
    content: 'private error body with credentials and server addresses',
    ip: '203.0.113.55',
    other: JSON.stringify({
      request_path: '/v1/responses',
      billing_source: 'wallet',
      model_ratio: 1.5,
    }),
    ...override,
  };
}
function page(url: URL, rows: unknown[], total = rows.length) {
  return Response.json({
    success: true,
    data: {
      page: Number(url.searchParams.get('p')),
      page_size: Number(url.searchParams.get('page_size')),
      total,
      items: rows,
    },
  });
}
function ndjson(rows: unknown[], ...end: unknown[]) {
  return new Response([...rows, ...end].map((item) => JSON.stringify(item)).join('\n'), {
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
  });
}
function exported(rows: unknown[]) {
  return ndjson(rows, { success: true, message: '', data: { count: rows.length } });
}
function compareRequest(window: GatewayWindow, overrides: Record<string, string> = {}) {
  return new Request('http://ledger.invalid/api/gateway-audit/compare', {
    method: 'POST',
    headers: { authorization: admin, 'content-type': 'application/json', ...overrides },
    body: JSON.stringify(window),
  });
}

test('New API credentials and scheduling are opt-in and bound to a fixed origin', () => {
  expect(loadGatewayConfig({})).toBeUndefined();
  expect(
    loadGatewayConfig({ LEDGER_NEW_API_URL: gateway.origin, LEDGER_NEW_API_PAT: gateway.pat }),
  ).toEqual(gateway);
  expect(() =>
    loadGatewayConfig({
      LEDGER_NEW_API_URL: `${gateway.origin}/api`,
      LEDGER_NEW_API_PAT: gateway.pat,
    }),
  ).toThrow('Invalid LEDGER_NEW_API_URL');
  expect(() =>
    loadGatewayConfig({
      LEDGER_NEW_API_URL: gateway.origin,
      LEDGER_NEW_API_PAT: 'sk-unauthorized',
    }),
  ).toThrow('Invalid LEDGER_NEW_API_PAT');
  const loaded = loadGatewayConfig({
    LEDGER_NEW_API_URL: gateway.origin,
    LEDGER_NEW_API_PAT: gateway.pat,
    LEDGER_GATEWAY_AUDIT_ENABLED: '1',
    LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS: '22:00-06:00',
    LEDGER_GATEWAY_AUDIT_TIME_ZONE: 'Asia/Shanghai',
    LEDGER_NEW_API_CONSUMPTION_DISABLED_AT: '2026-12-01T01:00:00Z',
  });
  expect(loaded).toMatchObject({
    auditEnabled: true,
    activeHours: { from: 1320, to: 360, zone: 'Asia/Shanghai' },
    consumptionDisabledAt: Date.parse('2026-12-01T01:00:00Z'),
  });
});

test('gateway detail requires independent CL auth and projects verified retries and comparable quota', async () => {
  const store = open();
  const id = await insert(store, envelope('request-1'));
  const missing = await insert(store, envelope(''));
  const unknown = await insert(store, envelope('unknown', 'openai_responses', null));
  const otherSource = await insert(store, envelope('another-source'));
  store.db.query("UPDATE requests SET source='other' WHERE id=?").run(otherSource);
  let calls = 0;
  const client = new GatewayClient(gateway, async (url, init) => {
    calls++;
    expect(url.origin).toBe(gateway.origin);
    expect(url.pathname).toBe('/api/log/');
    expect(url.searchParams.get('request_id')).toBe('request-1');
    expect(init.redirect).toBe('manual');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer nap_fixture_only');
    expect(headers.has('cookie')).toBe(false);
    const error = row('request-1', {
      type: 5,
      other: JSON.stringify({
        error_code: 'bad_response',
        url: 'https://gateway.private',
        admin_info: { use_channel: ['8', '8', '9'], session: 'nap_fixture_only' },
      }),
    });
    return page(url, [row('request-1'), error, error]);
  });
  const detail = new GatewayDetail(store, client);
  const path = 'http://ledger.invalid/api/requests/1/gateway-log';
  const denied = await gatewayLogHttp(new Request(path), store, detail, String(id));
  expect(denied.status).toBe(401);
  expect(denied.headers.get('cache-control')).toBe('no-store');
  const authed = new Request(path, {
    headers: { authorization: admin, cookie: 'browser=session' },
  });
  expect((await gatewayLogHttp(authed, store, detail, '999')).status).toBe(404);
  expect((await detail.lookup(missing, liveSignal())).status).toBe('missing_request_id');
  expect((await detail.lookup(unknown, liveSignal())).status).toBe('identity_unverified');
  expect((await detail.lookup(otherSource, liveSignal())).status).toBe('disabled');
  expect(calls).toBe(0);
  const response = await gatewayLogHttp(authed, store, detail, String(id));
  expect(response.headers.get('cache-control')).toBe('no-store');
  const result: GatewayLogResult = await response.json();
  expect(result.status).toBe('ok');
  expect(result.difference).toEqual({ quota: 3 });
  expect(result.events.map((event) => event.type)).toEqual([2, 5, 5]);
  expect(result.events[1]?.diagnostic).toMatchObject({
    errorCode: 'bad_response',
    channelAttempts: [8, 8, 9],
  });
  expect(JSON.stringify(result)).not.toMatch(
    /203\.0\.113|gateway\.private|credentials|nap_fixture_only/,
  );
  expect(await detail.lookup(id, liveSignal())).toEqual(result);
  expect(calls).toBe(1);
});

test('request IDs and identities are exact; invalid other still exposes verified base fields', async () => {
  const store = open();
  const id = await insert(store, envelope('http-id-ws-2'));
  let calls = 0;
  const detail = new GatewayDetail(
    store,
    new GatewayClient(gateway, async (url) => {
      calls++;
      expect(url.searchParams.get('request_id')).toBe('http-id-ws-2');
      return page(url, [
        row('http-id', { model_name: 'parent-private' }),
        row('http-id-ws-2', { user_id: 88, model_name: 'other-user' }),
        row('http-id-ws-2', { token_id: 0, model_name: 'unknown-key' }),
        row('http-id-ws-2', { other: '{broken' }),
      ]);
    }),
  );
  const result = await detail.lookup(id, liveSignal());
  expect(result.status).toBe('partial');
  expect(result.issue).toBe('protocol_error');
  expect(result.events).toHaveLength(1);
  expect(result.events[0]?.diagnostic?.otherMalformed).toBe(true);
  expect(result.difference).toBeNull();
  expect(JSON.stringify(result)).not.toMatch(/parent-private|other-user|unknown-key/);
  await detail.lookup(id, liveSignal());
  expect(calls).toBe(2);
});

test('realtime and async request diagnostics use their own scope and omit quota differences', async () => {
  const store = open();
  for (const [protocol, scope] of [
    ['openai_realtime', 'realtime_connection'],
    ['task', 'async_task'],
  ] as const) {
    const first = await insert(store, envelope(protocol!, protocol));
    const detail = new GatewayDetail(
      store,
      new GatewayClient(gateway, async (url) => page(url, [row(protocol!)])),
    );
    const result = await detail.lookup(first, liveSignal());
    expect(result.scope).toBe(scope);
    expect(result.events).toHaveLength(1);
    expect(result.difference).toBeNull();
  }
});

test('detail can distinguish an upstream redirect, denial, no logs and an impossible timestamp', async () => {
  const store = open();
  const id = await insert(store, envelope('detail'));
  for (const [send, status] of [
    [() => Response.redirect('http://untrusted.invalid'), 'protocol_error'],
    [() => new Response(null, { status: 403 }), 'forbidden'],
    [(url: URL) => page(url, []), 'empty'],
    [
      (url: URL) => page(url, [row('detail', { created_at: Number.MAX_SAFE_INTEGER })]),
      'protocol_error',
    ],
  ] as const) {
    const detail = new GatewayDetail(store, new GatewayClient(gateway, async (url) => send(url)));
    expect((await detail.lookup(id, liveSignal())).status).toBe(status);
  }
});

test('cancelling the last detail caller cancels upstream; a second waiter can complete independently', async () => {
  const store = open();
  const id = await insert(store, envelope('detail'));
  const signals: AbortSignal[] = [];
  const responses: ((value: Response) => void)[] = [];
  const detail = new GatewayDetail(
    store,
    new GatewayClient(gateway, (url, init) => {
      const signal = init.signal!;
      signals.push(signal);
      return new Promise((resolve, reject) => {
        responses.push(() => resolve(page(url, [row('detail')])));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }),
  );
  const first = new AbortController();
  const cancelled = detail.lookup(id, first.signal);
  const waits = detail.lookup(id, liveSignal());
  first.abort();
  expect((await cancelled).status).toBe('timeout');
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);
  responses[0]?.(new Response());
  expect((await waits).status).toBe('ok');
  const other = await insert(store, envelope('cancel'));
  const last = new AbortController();
  const result = detail.lookup(other, last.signal);
  last.abort();
  expect((await result).status).toBe('timeout');
  expect(signals[1]?.aborted).toBe(true);
});

test('audit uses half-open timestamps and both types; repeats replace events and late arrivals take precedence', async () => {
  const store = open();
  const verified = 'existing';
  await insert(store, envelope(verified), (second - 100) * 1000);
  const pending = envelope('still-uploading');
  const staged = await new Transport(store).receive(Buffer.from(transfer(pending).manifestBody));
  expect(staged.state).toBe('partial');
  const candidates = [
    row('待核实', { request_id: '待核实' }),
    row('待核实', { request_id: '待核实' }),
    row(verified),
    row(verified, { token_id: 83 }),
    row('end-exclusive', { created_at: second + 1 }),
    row('excluded-realtime', { other: '{"request_path":"/v1/realtime"}' }),
    row('excluded-embedding', { other: '{"request_path":"/v1/embeddings"}' }),
    row('excluded-gemini-embedding', {
      other: '{"request_path":"/v1beta/models/gemini:embedContent"}',
    }),
    row('excluded-task', { other: '{"is_task":true}' }),
    row('excluded-task-route', { other: '{"request_path":"/v1/tasks/test"}' }),
    row('excluded-violation', { other: '{"violation_fee":true}' }),
    row('excluded-probe', { token_id: 0, token_name: 'Model test' }),
    row('still-uploading'),
  ];
  const calls: [number, number, number][] = [];
  const client = new GatewayClient(gateway, async (url) => {
    expect(url.pathname).toBe('/api/log/export');
    const type = Number(url.searchParams.get('type'));
    const from = Number(url.searchParams.get('start_timestamp'));
    const end = Number(url.searchParams.get('end_timestamp'));
    calls.push([type, from, end]);
    const rows = (type === 2 ? candidates : [row('待核实', { type: 5 })]).filter(
      (item) => item.created_at >= from && item.created_at <= end,
    );
    const response = exported(rows);
    const payload = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < payload.length; i += 13) controller.enqueue(payload.slice(i, i + 13));
          controller.close();
        },
      }),
      { headers: response.headers },
    );
  });
  const audit = new GatewayAudit(store, client);
  const window = { from: second, to: second + 1 };
  expect(
    (await gatewayAuditHttp(new Request('http://ledger.invalid/api/gateway-audit'), store, audit))
      .status,
  ).toBe(401);
  expect(
    (
      await gatewayAuditHttp(
        compareRequest(window, { origin: 'https://cross-origin.invalid' }),
        store,
        audit,
      )
    ).status,
  ).toBe(403);
  const probe = new Request('http://ledger.invalid/api/gateway-audit', {
    headers: { authorization: admin },
  });
  expect(
    ((await (await gatewayAuditHttp(probe, store, audit)).json()) as GatewayAuditResult).status,
  ).toBe('idle');
  expect(calls).toHaveLength(0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  expect(
    (
      await gatewayAuditHttp(
        compareRequest({ from: nowSeconds, to: nowSeconds + 60 }),
        store,
        audit,
      )
    ).status,
  ).toBe(400);
  expect(
    (await gatewayAuditHttp(compareRequest(window, { 'content-type': 'text/plain' }), store, audit))
      .status,
  ).toBe(415);
  expect(calls).toHaveLength(0);
  const compared = await gatewayAuditHttp(compareRequest(window), store, audit);
  const result: GatewayAuditResult = await compared.json();
  expect(compared.headers.get('cache-control')).toBe('no-store');
  expect(calls).toEqual([
    [2, second, second],
    [5, second, second],
  ]);
  expect(result.status).toBe('ok');
  expect(result.coverage).toEqual([{ ...window, types: [2, 5] }]);
  expect(result.consumption).toBe('observed');
  expect(result.candidates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: '待核实',
        eventCount: 3,
        types: [2, 5],
        status: 'pending_verification',
      }),
      expect.objectContaining({ requestId: 'still-uploading', status: 'upload_pending' }),
      expect.objectContaining({ requestId: verified, tokenId: 83, status: 'pending_verification' }),
    ]),
  );
  expect(result.candidates).toHaveLength(3);
  expect((await audit.compare(window, liveSignal())).candidates).toEqual(result.candidates);
  await insert(store, envelope('待核实'));
  expect(audit.view().candidates.find((item) => item.requestId === '待核实')).toBeUndefined();
  expect(calls).toHaveLength(4);
});

test('incomplete, invalid, wrong-type, and locked export responses commit no coverage', async () => {
  const window = { from: second, to: second + 1 };
  const last = { success: true, data: { count: 0 } };
  const fixtures: [() => Response, GatewayAuditResult['status']][] = [
    [() => ndjson([row('no-terminal')]), 'protocol_error'],
    [() => ndjson([], { success: false, message: 'unknown raw' }), 'protocol_error'],
    [() => ndjson([], last, last), 'protocol_error'],
    [() => ndjson([row('count-mismatch')], last), 'protocol_error'],
    [() => exported([row('wrong-type', { type: 5 })]), 'protocol_error'],
    [() => exported([row('wrong-boundary', { created_at: second + 1 })]), 'protocol_error'],
    [() => new Response(null, { status: 403 }), 'forbidden'],
    [
      () =>
        Response.json({
          success: false,
          message_key: 'Another log export is running. Try again after it finishes.',
        }),
      'busy',
    ],
  ];
  for (const [fixture, status] of fixtures) {
    const store = open();
    const audit = new GatewayAudit(store, new GatewayClient(gateway, async () => fixture()));
    const report = await audit.compare(window, liveSignal());
    expect(report.status).toBe(status);
    expect(report.coverage).toEqual([]);
    expect(report.candidates).toEqual([]);
    expect(report.continuousThrough).toBeNull();
    expect(report.gaps).toEqual([{ ...window, reason: 'pending' }]);
  }
});

test('manual and scheduled scans share one slot, and caller cancellation keeps the window pending', async () => {
  const store = open();
  const controller = new AbortController();
  const audit = new GatewayAudit(
    store,
    new GatewayClient(gateway, async (_url, { signal }) => {
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    }),
  );
  const window = { from: second, to: second + 1 };
  const compare = audit.compare(window, controller.signal);
  expect((await audit.compare(window, liveSignal())).status).toBe('busy');
  controller.abort();
  const result = await compare;
  expect(result.status).toBe('timeout');
  expect(result.gaps).toEqual([{ ...window, reason: 'pending' }]);
  expect(result.coverage).toEqual([]);
  expect(result.continuousThrough).toBeNull();
});

test('saturation splits persist across restart and a saturated second leaves an independent gap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-audit-'));
  directories.add(dir);
  const database = join(dir, 'db.sqlite');
  let now = Date.now();
  let store = open({ database });
  const calls: GatewayWindow[] = [];
  const client = new GatewayClient(gateway, async (url) => {
    const from = Number(url.searchParams.get('start_timestamp'));
    const to = Number(url.searchParams.get('end_timestamp')) + 1;
    calls.push({ from, to });
    if (url.searchParams.get('type') === '2' && from <= second && to > second)
      return exported([row('busy-second'), row('busy-second')]);
    return exported([]);
  });
  const limits = { rows: 1, bytes: 1024 * 1024, timeoutMs: 5000, exports: 10 };
  const window = { from: second, to: second + 2 };
  let audit = new GatewayAudit(store, client, () => now, limits);
  expect((await audit.compare(window, liveSignal())).status).toBe('partial');
  expect(calls).toEqual([window]);
  close(store);
  store = open({ database });
  audit = new GatewayAudit(store, client, () => now, limits);
  const result = await audit.compare(window, liveSignal());
  expect(result.gaps).toContainEqual({ from: second, to: second + 1, reason: 'saturated' });
  expect(calls[1]).toEqual({ from: second, to: second + 1 });
  expect(result.continuousThrough).toBeNull();
  now += 1000;
  const remaining = await audit.compare(window, liveSignal());
  expect(remaining.status).toBe('partial');
  expect(remaining.coverage).toEqual([{ from: second + 1, to: second + 2, types: [2, 5] }]);
  expect(remaining.continuousThrough).toBeNull();
  expect(store.db.query('PRAGMA user_version').get()).toEqual({ user_version: 11 });
});

test('ordinary maintenance physically expires audit state with gateway access disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-expiry-'));
  directories.add(dir);
  const database = join(dir, 'db.sqlite');
  let store = open({ database });
  const id = await insert(store, envelope('archive-retained'));
  const now = Date.now();
  const client = new GatewayClient(gateway, async (url) =>
    exported(url.searchParams.get('type') === '2' ? [row('pending-verification')] : []),
  );
  const audit = new GatewayAudit(store, client, () => now);
  await audit.compare({ from: second, to: second + 1 }, liveSignal());
  const failure = new GatewayAudit(
    store,
    new GatewayClient(gateway, async () => new Response(null, { status: 403 })),
    () => now,
  );
  await failure.compare({ from: second + 1, to: second + 2 }, liveSignal());
  const counts = () =>
    ['gateway_audit_candidates', 'gateway_audit_coverage', 'gateway_audit_deletions'].map(
      (table) =>
        store.db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()
          ?.count,
    );
  store.db
    .query('INSERT INTO gateway_audit_deletions VALUES(?,?,?,?,?,?)')
    .run(config.source, 'tomb', 11, 22, now, 'age');
  expect(counts()).toEqual([1, 1, 1]);
  close(store);
  store = open({ database, gateway: undefined });
  await store.maintain(0, now + 7 * 86_400_000 + 1);
  expect(counts()).toEqual([0, 0, 0]);
  expect(
    store.db
      .query("SELECT json_array_length(state,'$.gaps') AS gaps FROM gateway_audit_state")
      .get(),
  ).toEqual({ gaps: 0 });
  expect(Buffer.from(store.restore(id)).toString()).toContain('archive-retained');
});

test('scheduled scan is opt-in, respects active hours and uses overlap after restart', async () => {
  const gateway = {
    ...config.gateway!,
    auditEnabled: true,
    activeHours: { from: 22 * 60, to: 6 * 60, zone: 'UTC' },
  };
  const store = open({ gateway });
  let now = Date.parse('2026-07-04T12:00:00Z');
  const calls: [number, number][] = [];
  const client = new GatewayClient(gateway, async (url) => {
    calls.push([
      Number(url.searchParams.get('start_timestamp')),
      Number(url.searchParams.get('end_timestamp')),
    ]);
    return exported([]);
  });
  let audit = new GatewayAudit(store, client, () => now);
  expect(await audit.tick()).toBeUndefined();
  expect(calls).toHaveLength(0);
  now = Date.parse('2026-07-04T23:00:00Z');
  const first = await audit.tick();
  const to = now / 1000 - 300;
  expect(first?.runOrigin).toBe('scheduled');
  expect(first?.continuousThrough).toBe(to);
  expect(calls[0]).toEqual([to - 900, to - 601]);
  now += auditIntervalMs;
  calls.length = 0;
  audit = new GatewayAudit(store, client, () => now);
  const second = await audit.tick();
  expect(calls[0]).toEqual([to - 300, to - 1]);
  expect(second?.continuousThrough).toBe(to + 900);
});

test('age eviction records a bounded clue; disabled consumption is distinct from an empty export', async () => {
  const store = open({ maxAgeDays: 1 });
  const now = Date.now();
  const archived = envelope('age-evicted');
  await insert(store, archived, now - 2 * 86_400_000);
  await store.maintain(0, now);
  const client = new GatewayClient(gateway, async (url) =>
    exported(url.searchParams.get('type') === '2' ? [row('age-evicted')] : []),
  );
  const window = { from: second, to: second + 1 };
  const report = await new GatewayAudit(store, client).compare(window, liveSignal());
  expect(report.candidates[0]).toMatchObject({ requestId: 'age-evicted', status: 'known_deleted' });
  const empty = new GatewayClient(
    { ...gateway, consumptionDisabledAt: (second - 1) * 1000 },
    async () => exported([]),
  );
  const disabled = await new GatewayAudit(store, empty).compare(window, liveSignal());
  expect(disabled.coverage[0]?.types).toEqual([5]);
  expect(disabled.consumption).toBe('confirmed_disabled');
  expect(disabled.candidates).toEqual([]);
  const unknown = new GatewayAudit(open(), new GatewayClient(gateway, async () => exported([])));
  expect((await unknown.compare(window, liveSignal())).consumption).toBe('unknown');
});

test('consumption coverage survives setting changes and its continuous frontier stops at error-only coverage', async () => {
  const store = open();
  const now = Date.now();
  const window = { from: second, to: second + 3 };
  const makeClient = (options: GatewayConfig) =>
    new GatewayClient(options, async () => exported([]));
  const attestation = { ...gateway, consumptionDisabledAt: (second + 1) * 1000 };
  const disabled = new GatewayAudit(store, makeClient(attestation), () => now);
  const compare = await disabled.compare(window, liveSignal());
  expect(compare.coverage).toEqual([
    { from: second, to: second + 1, types: [2, 5] },
    { from: second + 1, to: second + 3, types: [5] },
  ]);
  expect(compare.continuousThrough).toBe(second + 1);
  const reenabled = new GatewayAudit(store, makeClient(gateway), () => now + 1000);
  expect(reenabled.view().coverage).toEqual(compare.coverage);
  expect(reenabled.view().continuousThrough).toBe(second + 1);
  const filled = await reenabled.compare({ from: second + 1, to: second + 3 }, liveSignal());
  expect(filled.coverage).toEqual([{ ...window, types: [2, 5] }]);
  expect(filled.continuousThrough).toBe(second + 3);
});

test('detail projects allowlisted request paths and bounded plugin steps without diagnostic content', async () => {
  const store = open();
  const requestId = 'plugin-diagnostic';
  const id = await insert(store, envelope(requestId));
  const client = new GatewayClient(gateway, async (url) =>
    page(url, [
      row(requestId, {
        other: JSON.stringify({
          request_path: '/v1/responses',
          admin_info: {
            request_plugins: [
              {
                plugin: 'privacy-filter',
                stage: 'reply',
                action: 'stop',
                effects: 2,
                instance: 'private-instance',
                name: 'private-name',
                rule: 'private-rule',
                error_class: 'private-error',
                findings: [{ rule: 'private-finding' }],
              },
              ...Array.from({ length: 12 }, () => ({ plugin: 'privacy-filter', stage: 'reply' })),
            ],
          },
        }),
      }),
      row(requestId, {
        other: JSON.stringify({
          request_path: '/v1beta/models/private-model:generateContent',
          request_plugins: [
            {
              plugin: 'privacy-filter',
              stage: 'ingress',
              changes: [{ path: 'private-path', value: 'private-content' }],
              more_changes: 1,
              headers: { set: ['private-header'] },
              notice: { en: 'private-notice' },
              rejected: { code: 'private-rejection' },
            },
            { truncated: 3 },
          ],
        }),
      }),
      row(requestId, {
        other: JSON.stringify({
          request_path: '/v1/responses?secret=private-query',
          request_plugins: [{ plugin: 'nap_private_token', stage: 'request' }],
        }),
      }),
    ]),
  );
  const request = new Request('http://ledger.invalid/api/requests/1/gateway-log', {
    headers: { authorization: admin },
  });
  const response = await gatewayLogHttp(
    request,
    store,
    new GatewayDetail(store, client),
    String(id),
  );
  const serialized = await response.text();
  expect(serialized).not.toMatch(/private[-_]/);
  const result: GatewayLogResult = JSON.parse(serialized);
  const [adminEvent, publicEvent, unsafeEvent] = result.events;
  expect(adminEvent?.diagnostic?.requestPath).toBe('/v1/responses');
  expect(adminEvent?.diagnostic?.requestPlugins?.steps).toHaveLength(12);
  expect(adminEvent?.diagnostic?.requestPlugins?.truncated).toBe(true);
  expect(adminEvent?.diagnostic?.requestPlugins?.steps[0]).toEqual({
    plugin: 'privacy-filter',
    stage: 'reply',
    action: 'stop',
    effects: 2,
  });
  expect(publicEvent?.diagnostic?.requestPath).toBe('/v1beta/models/{model}:generateContent');
  expect(publicEvent?.diagnostic?.requestPlugins).toEqual({
    steps: [{ plugin: 'privacy-filter', stage: 'ingress', action: 'reject', changes: 2 }],
    truncated: true,
  });
  expect(unsafeEvent?.diagnostic?.requestPath).toBeUndefined();
  expect(unsafeEvent?.diagnostic?.requestPlugins).toBeUndefined();
});
