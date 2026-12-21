import { expect, spyOn, test } from 'bun:test';
import { hash, prepare } from '../src/server/codec';
import type { Config } from '../src/server/config';
import { loadConfig } from '../src/server/config';
import { adminHttp, ingestHttp } from '../src/server/http';
import { Transport } from '../src/server/transport';
import { Ledger } from './support/postgres';
import { literalManifest, objectBody, transfer } from './transfer-helpers';

export function config(overrides: Partial<Config> = {}): Config {
  return {
    database: crypto.randomUUID(),
    maxStorageBytes: 8 * 1024 * 1024,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 1024 * 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'synthetic',
    maintenanceMs: 30000,
    ...overrides,
  };
}
function store(overrides: Partial<Config> = {}) {
  const result = new Ledger(config(overrides));
  return result;
}
export function envelope(
  report: unknown = {
    request: {
      body: {
        messages: [
          { role: 'user', content: '中文 😀 repeated' },
          { role: 'user', content: '中文 😀 repeated' },
        ],
      },
    },
    response: {
      status: 200,
      truncated: false,
      events: [{ event: 'unknown', data: { type: 'future', text: '<script>alert(1)</script>' } }],
    },
  },
) {
  return {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: { model: 'synthetic-model', channelId: 1 },
    report,
  };
}
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value));
test('configuration requires explicit quota and distinct credentials', () => {
  expect(() => loadConfig({})).toThrow();
  expect(() =>
    loadConfig({
      LEDGER_MAX_STORAGE_MB: '8',
      LEDGER_ADMIN_PASSWORD: 'same-synthetic-token-123456789',
      LEDGER_INGEST_TOKEN: 'same-synthetic-token-123456789',
      LEDGER_SOURCE: 'synthetic',
    }),
  ).toThrow();
});
test('ingest preserves protocol bytes, unknown fields, duplicate members, spelling and item order', async () => {
  const s = store(),
    value = envelope();
  const json = JSON.stringify(value).replace(
    '"messages":',
    '"unknown":1e+03, "unknown":-0, "escaped":"\\u4e2d",\n"messages":',
  );
  const result = await s.ingest(Buffer.from(json));
  expect(Buffer.from(await s.restore(result.id)).toString()).toBe(json);
  expect((await s.detail(result.id)).meta.storage_mode).toBe('item_cas');
  expect(await s.integrity()).toEqual({ checked: 1, mismatches: 0, rebuilt: false });
  const shared = await s.db
    .query<{ refcount: number }, []>('SELECT refcount FROM objects WHERE length>10')
    .all();
  expect(shared.every((row) => row.refcount === 1)).toBe(true);
  const retry = await s.ingest(Buffer.from(json));
  expect(retry.duplicate).toBe(true);
  expect((await s.metrics()).records).toBe(1);
  await expect(s.ingest(Buffer.from(json.replace('1e+03', '1e+04')))).rejects.toThrow(
    'upload_id_conflict',
  );
  expect((await s.integrity()).mismatches).toBe(0);
});
test('whole fallback and forced representation both restore exactly', async () => {
  const s = store(),
    body = encoded(envelope({ request: { body: { arbitrary: { future: null } } } }));
  const result = await s.ingest(body);
  expect((await s.detail(result.id)).meta.storage_mode).toBe('whole_zstd');
  expect(await s.restore(result.id)).toEqual(body);
  const cas = encoded(envelope());
  const forced = await s.ingest(cas, { forceWhole: true });
  expect((await s.detail(forced.id)).meta.storage_mode).toBe('whole_zstd');
  expect(await s.restore(forced.id)).toEqual(cas);
  expect((await prepare(Buffer.from('{bad'))).mode).toBe('whole_zstd');
});
test('distinct-root references survive age GC, restart and connection reopen', async () => {
  const s = store({ maxAgeDays: 1 });
  const old = await s.ingest(encoded(envelope()), { receivedAt: Date.now() - 3 * 86400000 });
  const fresh = await s.ingest(encoded(envelope()));
  await s.maintain();
  await expect(async () => await s.restore(old.id)).toThrow('record_not_found');
  expect((await s.restore(fresh.id)).length).toBeGreaterThan(0);
  expect((await s.integrity()).mismatches).toBe(0);
  const restored = new Ledger(s.config);
  expect((await restored.integrity()).mismatches).toBe(0);
});

test('rebuilding keeps verified prewarm evidence, upload receipts and pending pins', async () => {
  const s = store();
  const receiver = new Transport(s);
  const user = (content: string) => ({ role: 'user', content: `${content} `.repeat(24) });
  const shared = user('Shared history');
  const exclusive = user('Only in the warmup');
  const pinned = user('Still needed by a pending upload');
  const warm = envelope({
    request: {
      body: {
        input: [shared, exclusive, pinned],
        generate: false,
        client_metadata: {
          'x-codex-turn-metadata': JSON.stringify({
            thread_id: 'prewarm-receipt',
            request_kind: 'prewarm',
          }),
        },
      },
    },
    cost: { quota: 4 },
    response: { status: 200, truncated: false, body: { status: 'completed', output: [] } },
  });
  const responseEnvelope = (input: object[]) => ({
    ...envelope({ request: { body: { input } }, cost: { quota: 12 } }),
    context: { format: 'openai_responses', model: 'synthetic-model' },
  });
  const retained = transfer(responseEnvelope([shared]));
  const warmup = transfer({
    ...warm,
    context: { format: 'openai_responses', model: 'synthetic-model' },
  });
  const pending = transfer(responseEnvelope([pinned, user('Object not received yet')]));
  const complete = async (upload: ReturnType<typeof transfer>) => {
    const begun = await receiver.receive(Buffer.from(upload.manifestBody));
    if (begun.state === 'complete') return begun;
    const result = await receiver.receive(Buffer.from(objectBody(upload, begun.missing)));
    if (result.state !== 'complete') throw new Error('expected complete upload');
    return result;
  };
  const warmReceipt = await complete(warmup);
  const retainedReceipt = await complete(retained);
  const pendingReceipt = await receiver.receive(Buffer.from(pending.manifestBody));
  expect(pendingReceipt.state).toBe('partial');
  const refcount = async (ledger: Ledger, item: object) =>
    (
      await ledger.db
        .query<{ refcount: number }, [string]>(
          "SELECT refcount FROM objects WHERE encode(hash,'hex')=?",
        )
        .get(hash(JSON.stringify(item)))
    )?.refcount;
  expect(await refcount(s, shared)).toBe(2);
  expect(await refcount(s, exclusive)).toBe(1);
  expect(await refcount(s, pinned)).toBe(1);
  await s.rebuildConversations();
  expect(
    await s.db
      .query('SELECT request_kind,conversation_id FROM requests WHERE id=?')
      .get(warmReceipt.record_id!),
  ).toEqual({ request_kind: 'prewarm', conversation_id: null });
  expect(await s.restore(warmReceipt.record_id!)).toEqual(Buffer.from(warmup.serialized));
  expect(await receiver.state(warmReceipt.upload_id)).toEqual(warmReceipt);
  expect(await receiver.receive(Buffer.from(retained.manifestBody))).toEqual(retainedReceipt);
  expect(await receiver.state(pendingReceipt.upload_id)).toEqual(pendingReceipt);
  expect(await s.restore(retainedReceipt.record_id!)).toEqual(Buffer.from(retained.serialized));
  expect(await refcount(s, shared)).toBe(2);
  expect(await refcount(s, exclusive)).toBe(1);
  expect(await refcount(s, pinned)).toBe(1);
  expect(await s.integrity()).toEqual({ checked: 2, mismatches: 0, rebuilt: false });
});

test('corrupt/missing object fails loudly and transaction refcounts roll back', async () => {
  const s = store();
  const result = await s.ingest(encoded(envelope()));
  const item = (await s.db
    .query<{ hash: string }, []>("SELECT encode(hash,'hex') hash FROM objects LIMIT 1")
    .get())!;
  await s.db
    .query("UPDATE objects SET compressed=? WHERE encode(hash,'hex')=?")
    .run(Buffer.from('broken'), item.hash);
  await expect(async () => await s.restore(result.id)).toThrow();
  await expect(s.ingest(encoded(envelope()))).rejects.toThrow();
  expect((await s.metrics()).records).toBe(1);
});
test('ambiguous corrupt manifest cannot mutate root reference counts during retention', async () => {
  const s = store({ maxAgeDays: 1 });
  const old = await s.ingest(encoded(envelope()), { receivedAt: Date.now() - 3 * 86400000 });
  const ref = (await s.db
    .query<{ hash: string }, []>("SELECT encode(hash,'hex') hash FROM objects LIMIT 1")
    .get())!.hash;
  await s.db
    .query('UPDATE request_payloads SET payload=? WHERE request_id=?')
    .run(Bun.zstdCompressSync(JSON.stringify([{ literal: 'changed', hash: ref }])), old.id);
  const before = await s.db.query('SELECT hash,refcount FROM objects ORDER BY hash').all();
  await expect(async () => await s.restore(old.id)).toThrow('manifest_integrity_error');
  await expect(s.maintain()).rejects.toThrow('manifest_integrity_error');
  expect((await s.metrics()).records).toBe(1);
  expect(await s.db.query('SELECT hash,refcount FROM objects ORDER BY hash').all()).toEqual(before);
});
test('space rotation is bounded, retains shared history and validates refcounts', async () => {
  const s = store({ maxStorageBytes: 1024 * 1024, reserveBytes: 128 * 1024 });
  for (let i = 0; i < 320; i++) {
    const report = {
      request: {
        body: {
          messages: Array.from({ length: 12 }, (_, n) => ({
            role: 'user',
            content: 'shared history '.repeat(80) + n,
          })),
          instructions: 'stable instructions'.repeat(40),
        },
      },
      response: {
        body: {
          text: Buffer.from(crypto.getRandomValues(new Uint8Array(2000))).toString('base64'),
        },
      },
    };
    await s.ingest(encoded(envelope(report)));
  }
  const m = await s.metrics();
  expect(m.allocated).toBeLessThanOrEqual(s.config.maxStorageBytes);
  expect(m.records).toBeGreaterThan(0);
  expect(m.records).toBeLessThan(320);
  expect((await s.integrity()).mismatches).toBe(0);
  for (const row of (await s.list(new URLSearchParams())).rows)
    expect(hash(await s.restore(row.id))).toBe(row.body_hash);
});
test('storage summary reports quota and request count without scanning stored objects', async () => {
  const s = store();
  await s.ingest(encoded(envelope()));
  const { allocated, records, max, pressure, logical, objects } = await s.metrics();
  expect(logical).toBeGreaterThan(0);
  expect(objects).toBeGreaterThan(0);
  expect(records).toBe(1);
  const queries = spyOn(s.db, 'query');
  try {
    expect(await s.storageSummary()).toEqual({ allocated, records, max, pressure });
    expect(queries.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/\b(objects|sum)\b/i);
  } finally {
    queries.mockRestore();
  }
});
test('large inadmissible write does not erase old history', async () => {
  const s = store({
    maxBodyBytes: 2000000,
    maxStorageBytes: 1024 * 1024,
    reserveBytes: 128 * 1024,
  });
  const first = await s.ingest(encoded(envelope()));
  // Use independently random blocks to avoid accidental compression savings.
  const random = encoded(
    envelope({
      request: {
        body: {
          random: Array.from({ length: 18 }, () =>
            Buffer.from(crypto.getRandomValues(new Uint8Array(65536))).toString('base64'),
          ),
        },
      },
    }),
  );
  await expect(s.ingest(random)).rejects.toThrow('record_exceeds_storage_budget');
  expect((await s.restore(first.id)).length).toBeGreaterThan(0);
});
test('shared large history is admitted using only incremental object cost', async () => {
  const s = store({ maxStorageBytes: 1024 * 1024, reserveBytes: 128 * 1024 });
  const messages = Array.from({ length: 18 }, () => ({
    role: 'user',
    content: Buffer.from(crypto.getRandomValues(new Uint8Array(16384))).toString('base64'),
  }));
  for (const message of messages)
    await s.ingest(encoded(envelope({ request: { body: { messages: [message] } } })));
  const count = (await s.metrics()).objects;
  const body = encoded(envelope({ request: { body: { messages } } }));
  const result = await s.ingest(body);
  expect(await s.restore(result.id)).toEqual(body);
  expect((await s.metrics()).objects).toBe(count);
  expect((await s.metrics()).allocated).toBeLessThanOrEqual(s.config.maxStorageBytes);
  expect((await s.integrity()).mismatches).toBe(0);
});
test('shared object verification runs outside the ingestion write transaction', async () => {
  const s = store();
  await s.ingest(encoded(envelope()));
  const decompress = Bun.zstdDecompressSync;
  const spy = spyOn(Bun, 'zstdDecompressSync').mockImplementation((...args) => {
    expect(s.db.inTransaction).toBe(false);
    return decompress(...args);
  });
  try {
    await s.ingest(encoded(envelope()));
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
test('all HTTP data boundaries authenticate, cap streaming body and separate tokens', async () => {
  const s = store();
  const request = (
    authorization: string,
    body = JSON.stringify(literalManifest(JSON.stringify(envelope()))),
  ) =>
    new Request('http://local/api/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body,
    });
  expect((await ingestHttp(request(''), s)).status).toBe(401);
  expect(
    (await ingestHttp(request('Basic ' + btoa('admin:' + s.config.adminPassword)), s)).status,
  ).toBe(401);
  expect((await ingestHttp(request('Bearer ' + s.config.ingestToken), s)).status).toBe(200);
  expect(
    (
      await adminHttp(
        new Request('http://local/api/records'),
        s,
        'requests',
        async () => await s.list(new URLSearchParams()),
      )
    ).status,
  ).toBe(401);
  expect(
    (
      await adminHttp(
        new Request('http://local/api/records', {
          headers: { Authorization: 'Bearer ' + s.config.ingestToken },
        }),
        s,
        'request',
        async () => await s.detail(1),
      )
    ).status,
  ).toBe(401);
  const auth = new Request('http://local/api/records', {
    headers: { Authorization: 'Basic ' + btoa('admin:' + s.config.adminPassword) },
  });
  expect((await adminHttp(auth, s, 'request', async () => await s.detail(1))).status).toBe(200);
  expect(
    (
      await ingestHttp(
        request('Bearer ' + s.config.ingestToken, 'a'.repeat(s.config.maxBodyBytes + 1)),
        s,
      )
    ).status,
  ).toBe(413);
});
test('filters and cursor pages return metadata without decompressing bodies', async () => {
  const s = store();
  for (let i = 0; i < 4; i++) await s.ingest(encoded(envelope()));
  const first = await s.list(new URLSearchParams('model=synthetic-model&limit=2'));
  expect(first.rows.length).toBe(2);
  const second = await s.list(new URLSearchParams('cursor=' + first.cursor));
  expect(second.rows.length).toBe(2);
  expect(first.rows[1]!.id).toBeGreaterThan(second.rows[0]!.id);
});

test('offline integrity rebuild repairs derived zero counts after verifying evidence', async () => {
  const s = store();
  const result = await s.ingest(encoded(envelope()));
  await s.db.exec('UPDATE objects SET refcount=0');
  await expect(async () => await s.restore(result.id)).toThrow('missing_object');
  expect((await s.integrity()).mismatches).toBeGreaterThan(0);
  expect((await s.integrity(true)).rebuilt).toBe(true);
  expect((await s.restore(result.id)).length).toBeGreaterThan(0);
  expect((await s.integrity()).mismatches).toBe(0);
});

test('GC during async preparation cannot leave dangling CAS references', async () => {
  const s = store({ maxAgeDays: 1 });
  const report = {
    request: {
      body: {
        messages: Array.from({ length: 300 }, (_, i) => ({
          role: 'user',
          content: 'shared-' + i + ' 😀 '.repeat(60),
        })),
      },
    },
  };
  await s.ingest(encoded(envelope(report)), { receivedAt: Date.now() - 2 * 86400000 });
  const fresh = s.ingest(encoded(envelope(report)));
  await s.maintain();
  const result = await fresh;
  expect((await s.restore(result.id)).length).toBeGreaterThan(0);
  expect((await s.integrity()).mismatches).toBe(0);
});
test('unbounded metadata cannot bypass quota while received fields remain intact', async () => {
  const s = store();
  const report = {
    requestId: 'r'.repeat(30000),
    user: { username: 'u'.repeat(30000) },
    token: { name: 't'.repeat(30000) },
    request: { body: { path: 'x'.repeat(100000), bytes: 0 } },
    usage: { promptTokens: 5 },
    cost: { usd: 0.01 },
  };
  const body = encoded(envelope(report));
  const result = await s.ingest(body);
  const detail = await s.detail(result.id);
  expect(detail.meta.host_request_id.length).toBe(512);
  expect(detail.meta.user_label.length).toBe(256);
  expect(detail.meta).not.toHaveProperty('usage_json');
  expect(
    await s.db.query('SELECT input_tokens,charge_usd FROM requests WHERE id=?').get(result.id),
  ).toEqual({ input_tokens: 5, charge_usd: 0.01 });
  expect(detail.received_json).toBe(body.toString());
});

test('rebuild projects billing from archived usage while retaining invalid, zero and missing values', async () => {
  const s = store();
  const projections = async () =>
    await s.db
      .query(
        'SELECT input_tokens,cache_read_tokens,cache_write_tokens,charge_quota,charge_usd FROM requests ORDER BY id',
      )
      .all();
  for (const [usage, cost] of [
    [
      { promptTokens: 0, cacheTokens: 0 },
      { quota: 0, usd: 0 },
    ],
    [{ promptTokens: 2, cacheTokens: 0, cacheWriteTokens: null }, { quota: 8 }],
    [{ promptTokens: 'invalid', cacheTokens: 0, cacheWriteTokens: 0 }, { usd: 0.25 }],
    [undefined, undefined],
  ]) {
    const record = {
      ...envelope({ request: { body: { messages: [] } }, usage, cost }),
      context: { format: 'openai' },
    };
    const bytes = encoded(record);
    const result = await s.ingest(bytes);
    expect(await s.restore(result.id)).toEqual(bytes);
  }
  const projected = await projections();
  expect(projected).toEqual([
    {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      charge_quota: 0,
      charge_usd: 0,
    },
    {
      input_tokens: 2,
      cache_read_tokens: 0,
      cache_write_tokens: null,
      charge_quota: 8,
      charge_usd: null,
    },
    {
      input_tokens: null,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      charge_quota: null,
      charge_usd: 0.25,
    },
    {
      input_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      charge_quota: null,
      charge_usd: null,
    },
  ]);
  expect(
    await s.db
      .query(
        "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='requests' AND column_name IN ('usage_json','cost_json')",
      )
      .all(),
  ).toEqual([]);
  await s.db.exec('UPDATE requests SET cache_write_tokens=-1,charge_quota=-1,charge_usd=-1');
  await s.rebuildConversations();
  expect(await projections()).toEqual(projected);
});

test('audit timestamps accept every protocol and retention still uses receipt timestamps', async () => {
  const s = store({ maxAgeDays: 1 });
  const recent = Date.now();
  const old = recent - 3 * 86_400_000;
  for (const format of ['openai', 'openai_responses', 'claude', 'gemini']) {
    const retained = await s.ingest(
      encoded({ ...envelope({ startedAt: old }), context: { format } }),
      { receivedAt: recent },
    );
    expect((await s.detail(retained.id)).meta).toMatchObject({
      audit_at: old,
      report_started_at: old,
      received_at: recent,
    });
    const fallback = await s.ingest(
      encoded({ ...envelope({ startedAt: 'invalid' }), context: { format } }),
    );
    expect((await s.detail(fallback.id)).meta.audit_at).toBe(
      (await s.detail(fallback.id)).meta.received_at,
    );
    expect((await s.detail(fallback.id)).meta.report_started_at).toBeNull();
  }
  const expired = await s.ingest(encoded(envelope({ startedAt: recent })), { receivedAt: old });
  await s.maintain();
  await expect(async () => await s.restore(expired.id)).toThrow('record_not_found');
  expect((await s.storageSummary()).records).toBe(8);
});

test('a restore keeps a consistent snapshot when another writer evicts the root between reads', async () => {
  const s = store({ maxAgeDays: 1 });
  const other = new Ledger(s.config);
  const bytes = encoded(envelope());
  const { id } = await s.ingest(bytes, { receivedAt: 1 });
  expect((await s.metrics()).objects).toBeGreaterThan(0);
  const execute = s.db.execute.bind(s.db);
  let removed = false;
  const spy = spyOn(s.db, 'execute').mockImplementation(async (sql, args) => {
    const rows = await execute(sql, args);
    if (!removed && sql.includes('JOIN request_payloads')) {
      removed = true;
      await other.maintain();
      expect((await other.metrics()).records).toBe(0);
    }
    return rows;
  });
  try {
    expect(await s.restore(id)).toEqual(bytes);
    expect(removed).toBe(true);
    await expect(s.restore(id)).rejects.toMatchObject({ status: 404 });
  } finally {
    spy.mockRestore();
  }
});

test('a failure after eviction rolls back quota eviction and shared object claims', async () => {
  const s = store();
  const bytes = encoded(envelope());
  const first = await s.ingest(bytes);
  s.config.maxStorageBytes = (await s.metrics()).allocated + 500;
  const before = await s.metrics();
  const cleanup = spyOn(s.conversations, 'cleanupThreads').mockImplementation(async () => {
    expect(await s.db.query('SELECT id FROM requests WHERE id=?').get(first.id)).toBeNull();
    throw new Error('synthetic indexing failure');
  });
  try {
    await expect(s.ingest(encoded(envelope()))).rejects.toThrow('synthetic indexing failure');
  } finally {
    cleanup.mockRestore();
  }
  expect(await s.metrics()).toEqual(before);
  expect(await s.restore(first.id)).toEqual(bytes);
  expect((await s.integrity()).mismatches).toBe(0);
});

test('storage details sample PG only on demand and cache across callers for ten minutes', async () => {
  const s = store();
  const spy = spyOn(s.db, 'execute');
  const samples = () => spy.mock.calls.filter(([sql]) => sql.includes('pg_database_size')).length;
  try {
    await s.storageSummary();
    expect(samples()).toBe(0);
    const empty = await s.storageDetails();
    expect(empty.databaseBytes).toBeGreaterThan(0);
    expect(empty.oldest).toBeNull();
    await s.ingest(encoded(envelope()), { receivedAt: 123 });
    expect(await s.storageDetails()).toMatchObject({
      oldest: 123,
      databaseBytes: empty.databaseBytes,
    });
    expect(samples()).toBe(1);
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 600001);
    try {
      await s.storageDetails();
      expect(samples()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  } finally {
    spy.mockRestore();
  }
});

test('rotation starts at 98%, yields between 64-row batches and stops at 95%', async () => {
  const s = store();
  await s.db.exec(`INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,
 truncated,media,body_hash,body_length,storage_mode,archive_bytes)
 SELECT i,'synthetic',i::text,'','','','','','ok',0,0,'x',1,'whole_zstd',1000 FROM generate_series(1,2500) i;
 INSERT INTO request_payloads SELECT id,'x'::bytea FROM requests;`);
  s.config.maxStorageBytes = 2_560_000;
  await s.maintain();
  expect((await s.metrics()).records).toBe(2500);
  s.config.maxStorageBytes = 2_550_000;
  const tx = spyOn(s.db, 'transaction');
  try {
    await Promise.all([s.maintain(), s.maintain()]);
    expect(tx).toHaveBeenCalledTimes(2);
    expect((await s.metrics()).records).toBe(2422);
    expect(await s.db.query('SELECT min(id) AS id FROM requests').get()).toEqual({ id: 79 });
  } finally {
    tx.mockRestore();
  }
});
test('a committed write wakes cleanup, and no single retained root is rotated away for crossing 95%', async () => {
  const s = store();
  const bytes = encoded(envelope());
  await s.ingest(bytes);
  const next = encoded(envelope());
  await s.ingest(next);
  const used = (await s.metrics()).allocated;
  s.config.maxStorageBytes = Math.ceil(used * 1.01);
  const last = await s.ingest(encoded(envelope()));
  await s.maintain();
  expect((await s.metrics()).records).toBe(1);
  expect((await s.restore(last.id)).byteLength).toBeGreaterThan(0);
  s.config.maxStorageBytes = (await s.metrics()).allocated;
  await s.maintain();
  expect((await s.metrics()).records).toBe(1);
});
