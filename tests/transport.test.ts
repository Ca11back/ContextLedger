import { expect, spyOn, test } from 'bun:test';
import { bodySearch } from '../src/server/body-search';
import { hash } from '../src/server/codec';
import { ingestHttp } from '../src/server/http';
import { interactions } from '../src/server/interaction-api';
import { Transport } from '../src/server/transport';
import { Ledger } from './support/postgres';
import {
  batches,
  literalManifest,
  objectBody,
  pluginTransfer,
  type Transfer,
  transfer,
} from './transfer-helpers';

function env(messages: unknown = [], text = 'unique response ' + crypto.randomUUID()) {
  return {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: { format: 'openai_responses', model: 'synthetic' },
    capture: { profile: 'readable-v1' },
    report: {
      requestId: 'synthetic-' + crypto.randomUUID(),
      request: { body: { input: messages } },
      response: {
        status: 200,
        stream: false,
        body: { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] },
      },
    },
  };
}
function setup(quota = 128 * 1024 * 1024) {
  const store = new Ledger({
    database: crypto.randomUUID(),
    maxStorageBytes: quota,
    reserveBytes: 256 * 1024,
    maxBodyBytes: 1048576,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'synthetic',
    maintenanceMs: 30000,
  });
  let now = Date.now();
  return {
    store,
    wire: new Transport(store, () => now),
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const encode = (value: unknown) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
async function finish(wire: Transport, t: Transfer, maxCalls = 100) {
  let state: any = await wire.receive(encode(t.manifestBody));
  let calls = 1,
    total = Buffer.byteLength(t.manifestBody);
  while (state.state === 'partial' && calls < maxCalls) {
    const batch = batches(t, state.missing)[0]!;
    const body = objectBody(t, batch);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1048576);
    total += Buffer.byteLength(body);
    state = await wire.receive(encode(body));
    calls++;
  }
  return { state, calls, total };
}
test('single wire 3 path rejects direct envelopes, extra fields and wrong internalidentity', async () => {
  const { wire, store } = setup();
  const e = env();
  await expect(wire.receive(encode(e))).rejects.toThrow('invalid_wire');
  const m = literalManifest(JSON.stringify(e));
  await expect(wire.receive(encode({ ...m, extra: 'bad' }))).rejects.toThrow('invalid_manifest');
  const wrong = { ...m, upload_id: crypto.randomUUID() };
  await expect(wire.receive(encode(wrong))).rejects.toThrow('invalid_envelope');
  expect((await store.metrics()).records).toBe(0);
  expect((await wire.list()).uploads.some((u: any) => u.state === 'failed')).toBe(true);
});
test('wire 3 rejects a legacy envelope and removed wrapper fields', async () => {
  const { wire, store } = setup();
  const value = env();
  for (const invalid of [
    { ...value, version: 1 },
    { ...value, context: { ...value.context, path: '/v1/responses' } },
    { ...value, report: { ...value.report, response: { ...value.report.response, bytes: 0 } } },
  ]) {
    const manifest = literalManifest(
      JSON.stringify({ ...invalid, upload_id: crypto.randomUUID() }),
    );
    await expect(wire.receive(encode(JSON.stringify(manifest)))).rejects.toThrow(
      'invalid_envelope',
    );
  }
  expect((await store.storageSummary()).records).toBe(0);
});

test('ingest reports supported versions only after authenticating an unsupported version request', async () => {
  const { store, wire } = setup();
  const secret = 'synthetic-unsupported-wire-private-content';
  const request = (version: unknown, authorization = `Bearer ${store.config.ingestToken}`) =>
    new Request('http://local/api/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: JSON.stringify({ wire_version: version, prompt: secret }),
    });
  const log = spyOn(console, 'info').mockImplementation(() => {});
  try {
    for (const authorization of ['', 'Bearer wrong']) {
      const response = await ingestHttp(request(2, authorization), store, wire);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'ingest_auth_required' });
    }
    const unsupported = await ingestHttp(request(2), store, wire);
    expect(unsupported.status).toBe(400);
    expect(unsupported.headers.get('Cache-Control')).toBe('no-store');
    expect(await unsupported.json()).toEqual({ error: 'unsupported_wire_version', supported: [3] });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      event: 'ingest_outcome',
      status: 400,
      code: 'unsupported_wire_version',
    });
    for (const version of [undefined, null, '2', false, 0, -1, 2.5, 2 ** 53, {}]) {
      const malformed = await ingestHttp(request(version), store, wire);
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ error: 'invalid_wire' });
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  } finally {
    log.mockRestore();
  }
});
test('all-literal manifest proves exact whitespace/duplicate keys and exact manifest retry identity', async () => {
  const { wire, store } = setup();
  const e = env();
  const raw =
    JSON.stringify(e).replace('"input":', '"unknown":1e+03,"unknown":-0,\n"input":') + ' \n';
  const m = JSON.stringify(literalManifest(raw));
  const done: any = await wire.receive(encode(m));
  expect(done.state).toBe('complete');
  expect(Buffer.from(await store.restore(done.record_id)).toString()).toBe(raw);
  expect((await wire.receive(encode(m))).record_id).toBe(done.record_id);
  await expect(wire.receive(encode(m + ' '))).rejects.toThrow('upload_id_conflict');
  expect((await store.integrity()).mismatches).toBe(0);
});
test('flat partition preserves Unicode/escape bytes, nested subtree sequence and repeated smallitems', () => {
  const tools = Array.from({ length: 12 }, (_, i) => ({
    type: 'function',
    name: 'tool' + i,
    description: 'shared-中文😀'.repeat(40),
  }));
  const a = transfer(env([{ tools }], 'answer-a')),
    b = transfer(env([{ nested: { tools } }], 'answer-b'));
  const shared = a.objects.filter((o) => o.data.includes('shared-')).map((o) => o.hash);
  expect(shared.length).toBeGreaterThan(0);
  expect(shared.every((h) => b.refs.some((r) => r[0] === h))).toBe(true);
  const repeated = { type: 'message', content: 's'.repeat(280) };
  const t = transfer(env(Array(200).fill(repeated), '\\\n😀'.repeat(20000)));
  expect(t.refs.length).toBeLessThan(t.manifest.recipe.filter((r: any) => r[0] === 'r').length);
  expect(t.manifest.recipe.length).toBeLessThanOrEqual(16384);
  const full = t.manifest.recipe
    .map((part: any) =>
      part[0] === 'l' ? part[1] : t.objects.find((o) => o.hash === part[1])!.data,
    )
    .join('');
  expect(full).toBe(t.serialized);
  expect(hash(full)).toBe(t.manifest.envelope_hash);
  expect(Buffer.byteLength(full)).toBe(t.manifest.envelope_bytes);
});
test('missing-only upload is idempotent, immutable, refs count once and warmhistory saveswire', async () => {
  const { wire, store } = setup();
  const content = Array.from({ length: 80 }, (_, i) => ({
    role: 'user',
    content: 'history-' + i + 'x'.repeat(3000),
  }));
  const first = transfer(env(content, 'one'.repeat(2000)));
  const result = await finish(wire, first);
  expect(result.state.state).toBe('complete');
  expect(await store.restore(result.state.record_id)).toEqual(encode(first.serialized));
  const duplicate = await wire.receive(encode(first.manifestBody));
  expect(duplicate.record_id).toBe(result.state.record_id);
  expect((await store.integrity()).mismatches).toBe(0);
  const warm = transfer(
    env([...content, { role: 'user', content: 'new tail' }], 'two'.repeat(2000)),
  );
  const second = await finish(wire, warm);
  expect(second.total).toBeLessThan(result.total / 3);
  expect((await store.metrics()).records).toBe(2);
  expect((await store.integrity()).mismatches).toBe(0);
  const bad = {
    wire_version: 3,
    op: 'objects',
    source: 'synthetic',
    upload_id: warm.manifest.upload_id,
    objects: [{ hash: '0'.repeat(64), data: 'unrequested' }],
  };
  await expect(wire.receive(encode(bad))).rejects.toThrow('unrequested_object');
});
test('bad pieces, conflicting length/manifest and invalid finalhash cannot publish a root', async () => {
  const { wire, store } = setup();
  const t = transfer(env([{ content: 'A'.repeat(3000) }]));
  await wire.receive(encode(t.manifestBody));
  const index = 0,
    wrong = JSON.parse(objectBody(t, [index]));
  wrong.objects[0].data += 'x';
  await expect(wire.receive(encode(wrong))).rejects.toThrow('object_hash_mismatch');
  expect((await store.metrics()).records).toBe(0);
  const changed = { ...t.manifest, envelope_hash: '0'.repeat(64) };
  await expect(wire.receive(encode(changed))).rejects.toThrow('upload_id_conflict');
  const other = transfer(env([{ content: 'A'.repeat(3000) }]));
  other.manifest.envelope_hash = '0'.repeat(64);
  other.manifestBody = JSON.stringify(other.manifest);
  await wire.receive(encode(other.manifestBody));
  await expect(
    wire.receive(
      encode(
        objectBody(
          other,
          other.objects.map((_, i) => i),
        ),
      ),
    ),
  ).rejects.toThrow('body_integrity_error');
  expect((await store.metrics()).records).toBe(0);
});
test('pending pins protect zero-root content until expiry, restart state resumes and TTL never resurrects', async () => {
  const s = setup();
  const t = transfer(env([{ content: 'shared'.repeat(3000) }], 'answer'.repeat(3000)));
  const state: any = await s.wire.receive(encode(t.manifestBody));
  const first = state.missing[0];
  await s.wire.receive(encode(objectBody(t, [first])));
  const present = t.objects[first]!.hash;
  expect(
    await s.store.db.query("SELECT 1 FROM objects WHERE encode(hash,'hex')=?").get(present),
  ).toBeTruthy();
  await s.store.maintain();
  expect(
    await s.store.db.query("SELECT 1 FROM objects WHERE encode(hash,'hex')=?").get(present),
  ).toBeTruthy();
  expect((await s.store.integrity()).mismatches).toBe(0);
  const restarted = new Transport(s.store, s.wire.clock);
  expect((await restarted.state(t.manifest.upload_id)).missing_count).toBeLessThan(t.refs.length);
  s.advance(16 * 60_000);
  await restarted.maintain();
  expect(
    await s.store.db.query("SELECT 1 FROM objects WHERE encode(hash,'hex')=?").get(present),
  ).toBeNull();
  expect(
    (await restarted.list()).uploads.find((u: any) => u.upload_id === t.manifest.upload_id)?.state,
  ).toBe('expired');
  await expect(restarted.receive(encode(t.manifestBody))).rejects.toThrow('upload_expired');
});
test('wire expiry collects only objects that lose their last pin', async () => {
  const { store, wire, advance } = setup();
  const shared = { content: 'shared'.repeat(2000) };
  const first = transfer(
    env([shared, { content: 'first'.repeat(2000) }, { content: 'missing'.repeat(2000) }]),
  );
  const second = transfer(env([shared, { content: 'second'.repeat(2000) }]));
  const sharedIndex = first.objects.findIndex((object) =>
    second.objects.some((other) => other.hash === object.hash),
  );
  const uniqueIndex = first.objects.findIndex(
    (object) => !second.objects.some((other) => other.hash === object.hash),
  );
  expect(sharedIndex).toBeGreaterThanOrEqual(0);
  expect(uniqueIndex).toBeGreaterThanOrEqual(0);
  await wire.receive(encode(first.manifestBody));
  expect((await wire.receive(encode(objectBody(first, [sharedIndex, uniqueIndex])))).state).toBe(
    'partial',
  );
  advance(2 * 60_000);
  await wire.receive(encode(second.manifestBody));
  advance(14 * 60_000);
  expect((await wire.receive(encode(second.manifestBody))).state).toBe('partial');
  const exists = store.db.query("SELECT 1 FROM objects WHERE encode(hash,'hex')=?");
  expect(await exists.get(first.objects[sharedIndex]!.hash)).toBeTruthy();
  expect(await exists.get(first.objects[uniqueIndex]!.hash)).toBeNull();
  await expect(async () => await wire.state(first.manifest.upload_id)).toThrow('upload_expired');
});
test('6-8MiB shared cold history converges across new IDs and own-response priority completes oldpartial', async () => {
  const s = setup();
  const random = (n: number, seed: number) => {
    let v = seed;
    return Array.from({ length: n }, () => {
      v = (v * 1664525 + 1013904223) >>> 0;
      return String.fromCharCode(33 + (v % 80));
    }).join('');
  };
  // Stable distinct chunks; unique response >256B must be sent before shared prefix.
  const history = Array.from({ length: 420 }, (_, i) => ({
    role: 'user',
    content: random(16300, i + 1),
  }));
  let old: any,
    rounds = 0;
  let total = 0;
  for (; rounds < 8; rounds++) {
    const e: any = env(
      [...history, { role: 'user', content: 'tail-' + rounds }],
      'unique answer round ' + rounds,
    );
    e.report.response.body.future_a = 'x'.repeat(600);
    e.report.response.body.future_b = 'y'.repeat(600);
    const t = transfer(e);
    const answerIndex = t.objects.findIndex((piece) =>
      piece.data.includes('unique answer round ' + rounds),
    );
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    expect(t.manifest.priority).toContain(answerIndex);
    const result = await finish(s.wire, t, 4);
    if (rounds === 0) expect(result.state.state).toBe('partial');
    total += result.total;
    if (!old)
      old = { id: t.manifest.upload_id, hash: t.manifest.envelope_hash, text: t.serialized };
    s.advance(20_000);
    if (
      (await s.store.metrics()).records > 0 &&
      (await s.wire.list()).uploads.some(
        (u: any) => u.upload_id === old.id && u.state === 'complete',
      )
    )
      break;
  }
  expect(rounds).toBeLessThan(7);
  const row = (await s.wire.list()).uploads.find((u: any) => u.upload_id === old.id)!;
  expect(row.state).toBe('complete');
  expect(hash(await s.store.restore(Number(row.record_id)))).toBe(old.hash);
  expect(Buffer.from(await s.store.restore(Number(row.record_id))).toString()).toBe(old.text);
  expect(row.completed_by_upload_id).not.toBeNull();
  expect(total).toBeGreaterThan(6 * 1024 * 1024);
  expect((await s.store.integrity()).mismatches).toBe(0);
});
test('staging activecount, declared reservation, wire and manifest bounds are enforced', async () => {
  const { wire } = setup();
  for (let i = 0; i < 16; i++) {
    const t = transfer(env([{ content: 'x'.repeat(2000) + i }]));
    expect((await wire.receive(encode(t.manifestBody))).state).toBe('partial');
  }
  const extra = transfer(env([{ content: 'another'.repeat(1000) }]));
  await expect(wire.receive(encode(extra.manifestBody))).rejects.toThrow('staging_limit');
  await expect(wire.receive(Buffer.alloc(1048577))).rejects.toThrow('body_too_large');
  const limited = setup(4 * 1024 * 1024);
  const e = env();
  const m = {
    ...literalManifest(JSON.stringify(e)),
    recipe: [
      ['r', '0'.repeat(64), 120000],
      ['r', '1'.repeat(64), 120000],
    ],
    envelope_bytes: 240000,
  };
  // reservation >quota/4 via many declared unique chunks without allocating their payloads
  m.recipe = Array.from({ length: 12 }, (_, i) => ['r', hash(String(i)), 120000]);
  m.envelope_bytes = 1440000;
  await expect(limited.wire.receive(encode(m))).rejects.toThrow('staging_limit');
});
test('declared reconstructed envelope above 32MiB returns 413 without staging', async () => {
  const { wire, store } = setup();
  const m = { ...literalManifest(JSON.stringify(env())), envelope_bytes: 32 * 1024 * 1024 + 1 };
  await expect(wire.receive(encode(m))).rejects.toMatchObject({
    status: 413,
    code: 'envelope_too_large',
  });
  expect((await wire.list()).uploads).toEqual([]);
  expect((await store.metrics()).records).toBe(0);
});
test('impossible staging admission cannot evict retained complete evidence first', async () => {
  const { wire, store } = setup(4 * 1024 * 1024);
  for (let i = 0; i < 340; i++)
    await store.ingest(
      encode(env([], Buffer.from(crypto.getRandomValues(new Uint8Array(8000))).toString('base64'))),
      { forceWhole: true },
    );
  const retained = (await store.metrics()).records;
  const reservation = {
    ...literalManifest(JSON.stringify(env())),
    recipe: [
      ['l', 'x'.repeat(250000)],
      ...Array.from({ length: 12 }, (_, i) => ['r', hash('reservation-' + i), 120000]),
    ],
    envelope_bytes: 250000 + 12 * 120000,
  };
  await expect(wire.receive(encode(reservation))).rejects.toMatchObject({
    status: 507,
    code: 'staging_limit',
  });
  expect((await store.metrics()).records).toBe(retained);
  const staged = (n: number) => ({
    ...literalManifest(JSON.stringify(env())),
    recipe: [['r', hash('absent-' + n), 3000]],
    envelope_bytes: 3000,
  });
  for (let i = 0; i < 16; i++) await wire.receive(encode(staged(i)));
  const before = (await store.metrics()).records;
  const oversized = literalManifest(JSON.stringify(env([], 'x'.repeat(250000))));
  await expect(wire.receive(encode(oversized))).rejects.toMatchObject({
    status: 507,
    code: 'staging_limit',
  });
  expect((await store.metrics()).records).toBe(before);
  expect((await store.integrity()).mismatches).toBe(0);
});
test('terminal receipts with tied timestamps cannot turn a committed root ACK into404', async () => {
  const { wire, store } = setup();
  for (let i = 0; i < 105; i++) {
    const e = env();
    const result = await wire.receive(encode(literalManifest(JSON.stringify(e))));
    expect(result.state).toBe('complete');
  }
  expect((await wire.list()).uploads.length).toBe(100);
  expect((await store.metrics()).records).toBe(105);
  expect((await store.integrity()).mismatches).toBe(0);
});
test('only current and one older ready candidate finalize per request or maintenancepass', async () => {
  const s = setup();
  const transfers = Array.from({ length: 4 }, () =>
    transfer(env([{ content: 'same'.repeat(2000) }], 'same response')),
  );
  for (const t of transfers) await s.wire.receive(encode(t.manifestBody));
  const all = transfers[3]!;
  await s.wire.receive(
    encode(
      objectBody(
        all,
        all.objects.map((_, i) => i),
      ),
    ),
  );
  expect((await s.store.metrics()).records).toBe(2);
  await s.wire.maintain();
  expect((await s.store.metrics()).records).toBe(3);
  await s.wire.maintain();
  expect((await s.store.metrics()).records).toBe(4);
});
test('pending pin survives removal of the last complete root then transfers reachability atomically', async () => {
  const s = setup();
  const initial = transfer(env([{ content: 'pinned-shared'.repeat(1000) }], 'initial response'));
  const complete = await finish(s.wire, initial);
  const next = transfer(
    env([{ content: 'pinned-shared'.repeat(1000) }], 'new missing response'.repeat(1000)),
  );
  const staged: any = await s.wire.receive(encode(next.manifestBody));
  expect(staged.state).toBe('partial');
  await s.store.db.exec('UPDATE requests SET received_at=0');
  s.store.config.maxAgeDays = 1;
  await s.store.maintain();
  await expect(async () => await s.store.restore(complete.state.record_id)).toThrow(
    'record_not_found',
  );
  expect((await s.store.metrics()).allocated).toBe(0);
  const shared = initial.refs.filter(([h]) => next.refs.some(([other]) => other === h));
  expect(shared.length).toBeGreaterThan(0);
  for (const [h] of shared) {
    expect(
      await s.store.db
        .query("SELECT 1 FROM objects WHERE hash=decode(?,'hex') AND refcount=0")
        .get(h),
    ).toBeTruthy();
  }
  const finished = await finish(s.wire, next);
  expect(finished.state.state).toBe('complete');
  expect(await s.store.restore(finished.state.record_id)).toEqual(encode(next.serialized));
  expect(
    await s.store.db
      .query('SELECT count(*) n FROM pending_pins WHERE upload_id=?')
      .get(next.manifest.upload_id),
  ).toEqual({ n: 0 });
  expect((await s.store.integrity()).mismatches).toBe(0);
});
test('TTLprogress renews only newpieces, caps at onehour and late history starts cold', async () => {
  const s = setup();
  const t = transfer(
    env(
      Array.from({ length: 40 }, (_, i) => ({ content: 'unique-' + i + ' '.repeat(260) })),
      'unique response'.repeat(300),
    ),
  );
  await s.wire.receive(encode(t.manifestBody));
  const start = ((await s.wire.list()).uploads[0]!.expires_at as number) - 900000;
  for (let i = 0; i < 5; i++) {
    s.advance(10 * 60000);
    await s.wire.receive(encode(objectBody(t, [i])));
    expect((await s.wire.list()).uploads[0]!.expires_at).toBeLessThanOrEqual(start + 3600000);
  }
  const expires = (await s.wire.list()).uploads[0]!.expires_at;
  await s.wire.receive(encode(objectBody(t, [0])));
  expect((await s.wire.list()).uploads[0]!.expires_at).toBe(expires);
  s.advance(16 * 60000);
  await s.wire.maintain();
  const fresh = transfer(
    env(Array.from({ length: 40 }, (_, i) => ({ content: 'unique-' + i + ' '.repeat(260) }))),
  );
  const state = await s.wire.receive(encode(fresh.manifestBody));
  expect(state.missing_count).toBe(fresh.refs.length);
});
test('concurrent manifests sharing objects and receivedbatches preserve rootcounts', async () => {
  const s = setup();
  const a = transfer(env([{ content: 'shared'.repeat(3000) }], 'same'));
  const b = transfer(env([{ content: 'shared'.repeat(3000) }], 'same'));
  await Promise.all([
    s.wire.receive(encode(a.manifestBody)),
    s.wire.receive(encode(b.manifestBody)),
  ]);
  await Promise.all([
    s.wire.receive(
      encode(
        objectBody(
          a,
          a.objects.map((_, i) => i),
        ),
      ),
    ),
    s.wire.receive(
      encode(
        objectBody(
          b,
          b.objects.map((_, i) => i),
        ),
      ),
    ),
  ]);
  expect((await s.store.metrics()).records).toBe(2);
  expect((await s.store.integrity()).mismatches).toBe(0);
  expect(await s.store.db.query('SELECT count(*) n FROM pending_pins').get()).toEqual({ n: 0 });
});
test('terminal metadata is bounded to newest100 and24hours, hints stayexplicitlyunverified', async () => {
  const s = setup();
  for (let i = 0; i < 105; i++) {
    const e = env();
    await s.wire.receive(encode(literalManifest(JSON.stringify(e))));
    s.advance(1);
  }
  await s.wire.maintain();
  expect((await s.wire.list()).uploads.length).toBe(100);
  s.advance(25 * 3600000);
  await s.wire.maintain();
  expect((await s.wire.list()).uploads.length).toBe(0);
  const t = transfer(env([{ content: 'later'.repeat(300) }]));
  await s.wire.receive(encode(t.manifestBody));
  expect((await s.wire.list()).uploads[0]!.hint_verified).toBe(false);
});
test('fresh Ledger handle restores pendingpins after process-style close/reopen', async () => {
  const s = setup();
  const t = transfer(
    env([{ content: 'restart-shared'.repeat(2000) }], 'restart-answer'.repeat(300)),
  );
  await s.wire.receive(encode(t.manifestBody));
  await s.wire.receive(encode(objectBody(t, [0])));
  const saved = s.store.config;
  await s.store.close();
  const reopened = new Ledger(saved);
  const wire = new Transport(reopened, s.wire.clock);
  expect((await wire.state(t.manifest.upload_id)).state).toBe('partial');
  const done = await finish(wire, t);
  expect(done.state.state).toBe('complete');
  expect(await reopened.restore(done.state.record_id)).toEqual(encode(t.serialized));
  expect((await reopened.integrity()).mismatches).toBe(0);
});
test('invalid assembled JSON becomes terminalfailed and releases pins without a ready retryloop', async () => {
  const s = setup();
  const raw = '{"version":2';
  const m = literalManifest(raw, 'synthetic', crypto.randomUUID());
  await expect(s.wire.receive(encode(m))).rejects.toThrow('invalid_envelope');
  expect((await s.wire.list()).uploads[0]!.state).toBe('failed');
  expect((await s.store.metrics()).records).toBe(0);
  expect(await s.store.db.query('SELECT count(*) n FROM pending_pins').get()).toEqual({ n: 0 });
  await s.wire.maintain();
  expect((await s.store.metrics()).records).toBe(0);
});
test('expiry during asynchronous final preparation cannot commit after TTL', async () => {
  const s = setup();
  const t = transfer(env([{ content: 'expire-during-final'.repeat(500) }]));
  await s.wire.receive(encode(t.manifestBody));
  const prepare = s.store.conversations.prepare.bind(s.store.conversations);
  spyOn(s.store.conversations, 'prepare').mockImplementation(async (...args) => {
    const prepared = await prepare(...args);
    s.advance(16 * 60_000);
    return prepared;
  });
  await expect(
    s.wire.receive(
      encode(
        objectBody(
          t,
          t.objects.map((_, i) => i),
        ),
      ),
    ),
  ).rejects.toThrow('upload_expired');
  expect((await s.store.metrics()).records).toBe(0);
  await s.wire.maintain();
  expect((await s.wire.list()).uploads[0]!.state).toBe('expired');
  expect((await s.store.metrics()).objects).toBe(0);
  expect((await s.store.integrity()).mismatches).toBe(0);
});
test('healthy wire writes bypass administrative aggregates and retention work', async () => {
  const { store, wire } = setup();
  await store.maintain();
  const orphan = Buffer.from('synthetic unpinned object');
  await store.db
    .query("INSERT INTO objects(hash,length,compressed,refcount) VALUES(decode(?,'hex'),?,?,0)")
    .run(hash(orphan), orphan.length, Bun.zstdCompressSync(orphan));
  const exists = store.db.query("SELECT 1 FROM objects WHERE encode(hash,'hex')=?");
  const metrics = spyOn(store, 'metrics');
  const maintain = spyOn(store, 'maintain');
  const pending = transfer(env([{ content: 'shared'.repeat(500) }]));
  try {
    const done = await finish(wire, pending);
    expect(done.calls).toBeGreaterThan(1);
    expect(done.state.state).toBe('complete');
    expect(await store.restore(done.state.record_id)).toEqual(encode(pending.serialized));
    expect(metrics).not.toHaveBeenCalled();
    expect(maintain).not.toHaveBeenCalled();
    expect(await exists.get(hash(orphan))).toBeTruthy();
    await wire.maintain();
    expect(await exists.get(hash(orphan))).toBeNull();
    await store.maintain();
    expect(metrics).not.toHaveBeenCalled();
  } finally {
    metrics.mockRestore();
    maintain.mockRestore();
  }
});
test('retained root preserves exactwire identity after terminalTTL and newest100receipt pruning', async () => {
  const s = setup();
  const t = transfer(env([{ content: 'retained root'.repeat(500) }]));
  const done = await finish(s.wire, t);
  const rootid = done.state.record_id;
  s.advance(25 * 3600000);
  await s.wire.maintain();
  expect((await s.wire.list()).uploads.length).toBe(0);
  const retried: any = await s.wire.receive(encode(t.manifestBody));
  expect(retried.state).toBe('complete');
  expect(retried.record_id).toBe(rootid);
  expect((await s.store.integrity()).mismatches).toBe(0);
  await expect(s.wire.receive(encode(t.manifestBody + ' '))).rejects.toThrow('upload_id_conflict');
  for (let i = 0; i < 105; i++) {
    s.advance(1);
    const e = env();
    await s.wire.receive(encode(literalManifest(JSON.stringify(e))));
  }
  expect((await s.wire.list()).uploads.some((u: any) => u.upload_id === t.manifest.upload_id)).toBe(
    false,
  );
  const objectRetry = await s.wire.receive(encode(objectBody(t, [0])));
  expect(objectRetry.state).toBe('complete');
  expect(objectRetry.record_id).toBe(rootid);
  expect((await s.store.integrity()).mismatches).toBe(0);
  await expect(s.wire.receive(encode(t.manifestBody + ' '))).rejects.toThrow('upload_id_conflict');
  const complete = (await s.wire.list()).uploads.find(
    (u: any) => u.upload_id === t.manifest.upload_id,
  )!;
  expect(complete.missing_count).toBe(0);
  expect(complete.hint_verified).toBe(false);
  expect(complete.completed_at).toBe((await s.store.detail(rootid)).meta.received_at);
});
test('small unique response inside a large literalrun still gets uploadpriority', () => {
  const e: any = env(
    Array.from({ length: 200 }, (_, i) => ({
      role: 'user',
      content: 'shared-' + i + 'x'.repeat(300),
    })),
    'UNIQUE_ANSWER_ONLY',
  );
  e.report.response.body.future_a = 'x'.repeat(600);
  e.report.response.body.future_b = 'y'.repeat(600);
  const t = transfer(e);
  const answer = t.objects.findIndex((o) => o.data.includes('UNIQUE_ANSWER_ONLY'));
  expect(
    answer >= 0 ||
      t.manifest.recipe.some((p: any) => p[0] === 'l' && p[1].includes('UNIQUE_ANSWER_ONLY')),
  ).toBe(true);
  if (answer >= 0) expect(t.manifest.priority).toContain(answer);
});

test('wire 3 accepts converted reports with client category while keeping hints generic', async () => {
  const { wire, store } = setup();
  const ctx = {
    format: 'claude',
    path: '/v1/responses',
    model: 'test',
    config: { source: 'synthetic' },
  };
  const t = pluginTransfer(ctx, env([{ role: 'user', content: 'history'.repeat(2000) }]).report);
  expect(t.manifest.hint.context).toEqual({ format: 'claude', model: 'test' });
  expect(t.serialized).not.toContain(ctx.path);
  const { state, calls } = await finish(wire, t);
  expect(calls).toBeGreaterThan(1);
  expect(state.state).toBe('complete');
  expect(await store.restore(state.record_id)).toEqual(encode(t.serialized));
  expect(
    await store.db.query('SELECT protocol FROM requests WHERE id=?').get(state.record_id),
  ).toEqual({
    protocol: 'openai_responses',
  });
});

function chat(messages: unknown[], answer: string) {
  return {
    source: 'synthetic',
    version: 2,
    upload_id: crypto.randomUUID(),
    context: { model: 'synthetic', format: 'openai' },
    report: {
      user: { id: 10, username: 'Demo' },
      token: { id: 15, name: 'example' },
      requestId: crypto.randomUUID(),
      request: { body: { messages } },
      response: {
        status: 200,
        body: {
          choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        },
      },
    },
  };
}

test('wire projections tolerate lone surrogates and NUL while preserving original bytes', async () => {
  const { store, wire } = setup();
  const t = transfer(chat([{ role: 'user', content: 'input 😀\ud83d\0' }], 'output \udc00😀'));
  t.manifest.hint.request_id = 'hint\0\ud83d😀';
  t.manifestBody = JSON.stringify(t.manifest);
  const { state } = await finish(wire, t);
  expect(await store.restore(state.record_id)).toEqual(encode(t.serialized));
  expect(
    await store.db.query("SELECT hint::json->>'request_id' AS hint FROM uploads").get(),
  ).toEqual({ hint: 'hint��😀' });
  const row = await store.db
    .query<{ cid: number }>('SELECT conversation_id AS cid FROM requests')
    .get();
  const page = await interactions(store, row!.cid, new URLSearchParams());
  expect(JSON.stringify(page)).toContain('input 😀��');
  expect(JSON.stringify(page)).toContain('output �😀');
  for (const query of ['input', 'output'])
    expect((await bodySearch(store, { query })).rows).toHaveLength(1);
  expect((await store.integrity()).mismatches).toBe(0);
});

test('an assembled upload larger than the archive budget fails once and leaves old roots intact', async () => {
  const { store, wire } = setup(2_000_000);
  const seed = encode(chat([{ role: 'user', content: 'retained' }], 'old answer'));
  const { id } = await store.ingest(seed);
  // Reproduce a near-full archive without relying on exact compression ratios.
  for (let i = 0; i < 310 && (await store.metrics()).allocated < 1_710_000; i++)
    await store.ingest(
      encode(chat([{ role: 'user', content: 'question ' + '1'.repeat(500) }], 'success')),
    );
  const before = await store.metrics();
  expect(before.allocated).toBeGreaterThanOrEqual(1_710_000);
  const t = transfer(
    chat(
      Array.from({ length: 2900 }, () => ({ role: 'user', content: 'x'.repeat(490) })),
      'oversized',
    ),
  );
  const partial = await wire.receive(encode(t.manifestBody));
  expect(partial.state).toBe('partial');
  expect(await store.metrics()).toEqual(before);
  await expect(wire.receive(encode(objectBody(t, partial.missing)))).rejects.toThrow(
    'record_exceeds_storage_budget',
  );
  expect((await wire.list()).uploads[0]).toMatchObject({
    state: 'failed',
    reason: 'record_exceeds_storage_budget',
  });
  expect(await store.db.query('SELECT count(*) n FROM pending_pins').get()).toEqual({ n: 0 });
  await wire.maintain();
  expect(await store.metrics()).toEqual(before);
  expect(await store.restore(id)).toEqual(seed);
  expect((await store.integrity()).mismatches).toBe(0);
});

test('upload indicator counts only pending uploads and fetches only their details', async () => {
  const { wire } = setup();
  const first = transfer(env([{ content: 'pending'.repeat(300) }]));
  const second = transfer(env([{ content: 'complete'.repeat(300) }]));
  await finish(wire, second);
  expect(await wire.partialCount()).toBe(0);
  expect((await wire.receive(encode(first.manifestBody))).state).toBe('partial');
  expect(await wire.partialCount()).toBe(1);
  expect((await wire.list(true)).uploads.map((row) => row.upload_id)).toEqual([
    first.manifest.upload_id,
  ]);
  expect((await wire.list()).uploads).toHaveLength(2);
  await finish(wire, first);
  expect(await wire.partialCount()).toBe(0);
  expect((await wire.list(true)).uploads).toEqual([]);
});
