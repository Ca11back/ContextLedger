import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { Envelope } from '../src/contracts';
import { downloadImage, fileLimit, parseHosts } from '../src/server/attachment-download';
import { outputAttachments } from '../src/server/attachment-sources';
import { attachmentContentType, listAttachments, serveAttachment } from '../src/server/attachments';
import { hash } from '../src/server/codec';
import { ingestHttp } from '../src/server/http';
import { Ledger } from './support/postgres';
import { pluginTransfer } from './transfer-helpers';

const code = readFileSync('plugins/ca11back_contextledger/plugin.js', 'utf8').replaceAll(
  'export ',
  '',
);
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXYQAAAAASUVORK5CYII=',
  'base64',
);
const input = {
  kind: 'image',
  mime: 'image/png',
  ref: '[media:0]',
  path: '/input/0',
  size: png.length,
};
const config = {
  source: 'synthetic',
  url: 'http://localhost/api/ingest',
  token: 'synthetic-ingest-token-12345678',
  captureImages: true,
};
const identity = { user: { id: 42 }, token: { id: 8 } };
const ctx = {
  ...identity,
  config,
  instance: { id: 'suite' },
  attempt: 1,
  format: 'openai',
  path: '/v1/chat/completions',
};
function store() {
  return new Ledger({
    database: 'isolated',
    maxStorageBytes: 128 * 1024 * 1024,
    maxBodyBytes: 1048576,
    reserveBytes: 1024,
    adminUser: 'admin',
    adminPassword: 'synthetic-password',
    ingestToken: config.token,
    source: config.source,
    maintenanceMs: 30000,
    maxAgeDays: 1,
  });
}
function capture(files: object[], extra = {}, form = false, fail = false) {
  const calls: { items: { data?: string; index: number; reason?: string }[] }[] = [];
  const context = { ...ctx, config: { ...config, ...extra } };
  const stage = form ? 'ingress' : 'egress';
  const req = { form, body: { input: 'unchanged' } };
  const result = runInNewContext(code + '\n' + stage + '(ctx,req)', {
    ctx: context,
    req,
    utils: {
      uuid: () => crypto.randomUUID(),
      sha256: hash,
      attachments: () => files,
      fetch: (r: { body: string }) => {
        calls.push(JSON.parse(r.body));
        if (fail) throw new Error();
        return { status: 202 };
      },
    },
  });
  expect(req.body.input).toBe('unchanged');
  expect(result.action).toBe('continue');
  expect(result.effects).toBeUndefined();
  expect(calls.length).toBeLessThanOrEqual(1);
  const env: Envelope = JSON.parse(
    pluginTransfer(context, {
      ...identity,
      request: { body: { messages: [] } },
      response: { status: 200, body: { choices: [] } },
      requestPlugins: [{ plugin: 'ca11back_contextledger', stage, findings: result.findings }],
    }).serialized,
  );
  return { batch: calls[0]!, env };
}
function post(s: Ledger, batch: unknown, token = config.token) {
  return ingestHttp(
    new Request(config.url, {
      method: 'POST',
      headers: { 'Content-Type': attachmentContentType, Authorization: 'Bearer ' + token },
      body: JSON.stringify(batch),
    }),
    s,
  );
}
async function save(s: Ledger, env: Envelope, receivedAt = Date.now()) {
  const { id } = await s.ingest(Buffer.from(JSON.stringify(env)), { receivedAt });
  await s.attachments.idle();
  return (await listAttachments(s.db, id)).items;
}
test('disabled or excluded collection sends nothing, keeps scoped reports and fails open', () => {
  expect(capture([input], { captureImages: false }).batch).toBeUndefined();
  expect(
    capture([input], { reportFilterMode: 'allowlist', reportUserIds: ['7'] }).batch,
  ).toBeUndefined();
  const failed = capture([input], {}, false, true);
  expect(failed.env.capture?.attachments).toMatchObject({ batch: 'failed' });
  const items = capture(
    Array.from({ length: 10 }, (_, i) => ({
      ...input,
      ref: '[media:' + i + ']',
      size: 8 * 1024 * 1024,
    })),
  ).batch.items;
  expect(items.filter((v) => v.data).map((v) => v.index)).toEqual([8, 9]);
  expect(items[0]!.reason).toBe('budget');
});
test('matches a report exactly, preserves compressed and original hashes, shares and releases blobs', async () => {
  const s = store();
  for (let i = 0; i < 2; i++) {
    const { batch, env } = capture([input]);
    expect(batch.items[0]!.data).toBe(input.ref);
    batch.items[0]!.data = 'data:image/png;base64,' + png.toString('base64');
    expect((await post(s, batch, 'invalid')).status).toBe(401);
    expect((await post(s, batch)).status).toBe(202);
    expect((await post(s, batch)).status).toBe(409);
    const [item] = await save(s, env, Date.now() - i * 3600000);
    expect(item?.originalHash).toBe(hash(png));
    expect(item?.preview).toBe('image/webp');
    const res = await serveAttachment(s.db, i + 1, 0, true);
    expect(res.headers.get('Content-Type')).toBe('image/webp');
    expect(hash(await res.bytes())).toBe(item!.storedHash!);
  }
  expect(await s.db.query('SELECT count(*) FROM attachment_blobs').values()).toEqual([[1]]);
  await s.maintain(Date.now() + 86400000 - 1800000);
  expect(await s.db.query('SELECT count(*) FROM attachment_blobs').values()).toEqual([[1]]);
  await s.maintain(Date.now() + 2 * 86400000);
  expect(await s.db.query('SELECT count(*) FROM attachment_blobs').values()).toEqual([[0]]);
  expect((await s.storageSummary()).allocated).toBe(0);
});
test('multipart over the regular report limit is download-only and reports limits', async () => {
  const s = store();
  const bytes = Buffer.alloc(1100000, 7);
  const file = {
    kind: 'document',
    size: bytes.length,
    mime: 'application/pdf',
    filename: '报价.pdf',
    ref: '[media:0]',
  };
  const { batch, env } = capture(
    [file, { ...file, size: 10_000_000 }, { kind: 'image', url: 'https://example.org/ref' }],
    { captureFiles: true },
    true,
  );
  batch.items[0]!.data = 'data:application/pdf;base64,' + bytes.toString('base64');
  expect((await post(s, batch)).status).toBe(202);
  const items = await save(s, env);
  expect(items.map((x) => x.reason)).toEqual([undefined, 'size', 'reference']);
  expect(items[0]?.origin).toBe('ingress');
  expect(items[0]!.storedBytes!).toBeLessThan(bytes.length);
  expect(items[0]!.storedHash).toBe(hash(bytes));
  const res = await serveAttachment(s.db, 1, 0, false);
  expect(res.headers.get('Content-Disposition')).toContain('attachment;');
  expect(hash(await res.bytes())).toBe(hash(bytes));
  await expect(serveAttachment(s.db, 1, 0, true)).rejects.toMatchObject({ status: 404 });
});
test('token, attempt and instance mismatches never claim an upload, orphans expire', async () => {
  const s = store();
  for (const change of [{ token: 9 }, { attempt: 0 }, { instance: 'another' }]) {
    const { batch, env } = capture([input]);
    batch.items[0]!.data = 'data:image/png;base64,' + png.toString('base64');
    expect((await post(s, { ...batch, ...change })).status).toBe(202);
    expect((await save(s, env))[0]?.reason).toBe('unmatched');
  }
  expect(await s.db.query('SELECT count(*) FROM attachment_inbox').values()).toEqual([[3]]);
  await s.maintain(Date.now() + 3600001);
  expect(await s.db.query('SELECT count(*) FROM attachment_inbox').values()).toEqual([[0]]);
});
test('structural output fields only, no task downloads and no compression when disabled', async () => {
  const s = store();
  const { env } = capture([], { compressImages: false });
  env.context.entry = 'openai_image';
  const body = {
    data: [{ b64_json: png.toString('base64') }, { url: 'https://image.example.com/x?sig=hidden' }],
  };
  env.report.response = { status: 200, body };
  const items = await save(s, env);
  expect(items[0]?.storedHash).toBe(hash(png));
  expect(items[1]?.reason).toBe('untrusted');
  expect(JSON.stringify(items)).not.toContain('sig=hidden');
  env.context.entry = 'openai_responses';
  env.report.request = { body: { input: [] } };
  env.report.response = {
    status: 200,
    body: {
      output: [
        {
          type: 'message',
          content: [
            {
              text: 'https://image.example.com/x',
              annotations: [
                {
                  type: 'container_file_citation',
                  filename: 'report.pdf',
                  container_id: 'c',
                  file_id: 'f',
                },
              ],
            },
          ],
        },
        { type: 'image_generation_call', status: 'completed', result: png.toString('base64') },
      ],
    },
  };
  expect(outputAttachments(env).map((c) => c.origin)).toEqual(['reference', 'inline']);
  env.report.task = { result: { urls: ['https://image.example.com/x'] } };
  expect(outputAttachments(env).map((c) => c.origin)).toEqual(['reference']);
});
test('download allowlist validates HTTPS and pins public DNS, refuses mixed, private and redirected responses', async () => {
  const signal = AbortSignal.timeout(2000);
  const hosts = parseHosts('Images.Example.com');
  const target = 'https://images.example.com/path?q=1';
  const resolve = async () => ['1.1.1.1'];
  const never = async (): Promise<never> => {
    throw new Error('unexpected network');
  };
  for (const raw of [
    target.replace('https', 'http'),
    target.replace('images', 'imagesx'),
    target.replace('images', 'x@images'),
    target.replace('com/', 'com:8888/'),
  ])
    expect(await downloadImage(raw, hosts, signal, never, never)).toBeUndefined();
  for (const addr of [
    'localhost',
    '::1',
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '::ffff:192.168.0.2',
  ])
    expect(
      await downloadImage(target, hosts, signal, async () => ['1.1.1.1', addr], never),
    ).toBeUndefined();
  const image = await downloadImage(target, hosts, signal, resolve, async (url, init) => {
    expect(url.hostname).toBe('1.1.1.1');
    expect(init.tls?.serverName).toBe(hosts[0]);
    expect(init.redirect).toBe('error');
    expect(init.proxy).toBe(false);
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    return new Response(png);
  });
  expect(image).toEqual(png);
  const stalled = () => new Promise<string[]>(() => {});
  await expect(
    downloadImage(target, hosts, AbortSignal.timeout(10), stalled, never),
  ).rejects.toThrow();
  await expect(
    downloadImage(target, hosts, signal, resolve, async () => new Response(png), { remaining: 1 }),
  ).rejects.toThrow();
  await expect(
    downloadImage(target, hosts, signal, resolve, async () => Response.redirect(target)),
  ).rejects.toThrow();
  await expect(
    downloadImage(
      target,
      hosts,
      signal,
      resolve,
      async () => new Response('x', { headers: { 'Content-Length': String(fileLimit + 1) } }),
    ),
  ).rejects.toThrow();
});

test('attachment staging is independent of archive writer locks and fails fast under inbox contention', async () => {
  const s = store();
  await s.db.ready();
  const { batch } = capture([input]);
  batch.items[0]!.data = 'data:image/png;base64,' + png.toString('base64');
  for (const inbox of [false, true]) {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const wait = () => {
      held.resolve();
      return release.promise;
    };
    const lock = inbox ? s.db.stageAttachments(wait) : s.db.transaction(wait);
    await held.promise;
    try {
      const start = performance.now();
      const result = await Promise.race([post(s, batch), Bun.sleep(2000).then(() => undefined)]);
      expect(result?.status).toBe(inbox ? 503 : 202);
      expect(performance.now() - start).toBeLessThan(2000);
    } finally {
      release.resolve();
      await lock;
    }
  }
});

test('file compression is transparent, bounded and distinguishes originals from corrupt frames', async () => {
  const { packFile, unpackFile } = await import('../src/server/attachment-codec');
  for (const size of [128, 4000, 100000, fileLimit]) {
    const original = Buffer.alloc(size, 42);
    const packed = Buffer.from(await packFile(original));
    expect(packed.length).toBeLessThan(size);
    expect(hash(await unpackFile(packed, hash(original)))).toBe(hash(original));
    expect(await unpackFile(packed, hash(packed))).toBe(packed);
    const wrongSize = Buffer.from(packed);
    wrongSize.writeUInt32LE(size + 1, 4);
    for (const bad of [wrongSize, packed.subarray(0, -1), packed.subarray(1), Buffer.alloc(32)]) {
      await expect(unpackFile(bad, hash(original))).rejects.toMatchObject({
        code: 'attachment_integrity_error',
      });
    }
  }
  const zst = Bun.zstdCompressSync(Buffer.alloc(128));
  expect(await packFile(zst)).toBe(zst);
  expect(await unpackFile(zst, hash(zst))).toBe(zst);
});

test('a repeated file reuses the physical length of an existing uncompressed blob, SVG stays raw', async () => {
  const s = store();
  const bytes = Buffer.alloc(2048, 65);
  const upload = async (mime: string) => {
    const { batch, env } = capture(
      [{ kind: 'document', mime, size: bytes.length, ref: '[media:0]' }],
      { captureFiles: true },
    );
    batch.items[0]!.data = 'data:' + mime + ';base64,' + bytes.toString('base64');
    expect((await post(s, batch)).status).toBe(202);
    return (await save(s, env))[0]!;
  };
  expect((await upload('image/svg+xml')).storedBytes).toBe(bytes.length);
  const item = await upload('text/plain');
  expect(item.storedBytes).toBe(bytes.length);
  expect(item.storedHash).toBe(item.originalHash);
  expect(await s.db.query('SELECT count(*) FROM attachment_blobs').values()).toEqual([[1]]);
});
